import { BadRequestException, Injectable } from '@nestjs/common';
import {
  MessageRole,
  Prisma,
  type Message,
} from '../generated/prisma/client.js';
import {
  AdvancedAnalysisService,
  type AdvancedAnalysisResult,
} from '../llm/advanced-analysis.service.js';
import {
  UIFlowService,
  type UIFlowState,
  type UIFlowStep,
} from '../llm/ui-protocol/ui-flow.service.js';
import type { UIAction } from '../llm/ui-protocol/ui-types.js';
import { MessageService } from '../message/message.service.js';
import { ConversationService } from './conversation.service.js';

/**
 * ConversationInteractionService —— 会话内交互流程的编排者。
 *
 * 它把三件事串起来：
 *   1. 一轮多 Agent 结束后，依据结果同步交互状态：需要澄清则初始化为 idle，
 *      否则清空（见 syncInteractionState）；
 *   2. 用户操作组件时，用无状态的 UIFlowService 推进状态机，把新状态落库，
 *      并把「用户操作 + 助手回复（含组件）」写成会话消息；
 *   3. 流程走完（用户确认提交）时，把收集到的信息交回多 Agent 出报告。
 *
 * 为什么状态放数据库而不是内存？
 *   会话本身就是持久化资源；把流程状态挂在会话上（Conversation.interactionState），
 *   刷新页面、重启服务、多实例部署都能接着走完，不会出现「进行到一半状态丢了」。
 */
@Injectable()
export class ConversationInteractionService {
  constructor(
    private readonly conversationService: ConversationService,
    private readonly messageService: MessageService,
    private readonly uiFlow: UIFlowService,
    private readonly advancedAnalysis: AdvancedAnalysisService,
  ) {}

  /**
   * 依据一轮多 Agent 结果同步交互状态。
   *
   * 三种情况：
   *   1. 之前处于「纯文本补充」阶段（awaiting_supplement）：
   *      - 仍需要澄清 → 保持该状态，用户继续在输入框补充，不再重新选类型/填表；
   *      - 分析成功 → 保留已填信息并推进到需求评审，同时补一条带后续动作的消息；
   *      - 分析失败 → 也保持补充态，允许用户换种说法重试。
   *   2. 普通聊天且需要澄清 → 置为初始状态（idle，等用户选择需求类型）。
   *   3. 其它结果 → 清空可能残留的流程状态，避免「悬挂流程」。
   *
   * @param previousState 本轮聊天开始前的交互状态；用于识别「纯文本补充」场景。
   */
  async syncInteractionState(
    conversationId: string,
    result: AdvancedAnalysisResult,
    previousState: UIFlowState | null = null,
  ): Promise<void> {
    if (previousState?.stage === 'awaiting_supplement') {
      if (result.status === 'completed') {
        const completedState: UIFlowState = {
          ...previousState,
          stage: 'completed',
          completedPhase: 'review',
        };
        await this.conversationService.setInteractionState(
          conversationId,
          completedState,
        );

        // 报告已由 analyze 写入；这里追加一条进度条 + 后续动作，
        // 保证它是最后一条 assistant 消息，前端才会允许点击。
        const completion = this.uiFlow.afterAnalysisResponse(
          completedState,
          'completed',
        );
        await this.messageService.addMessage(
          conversationId,
          MessageRole.ASSISTANT,
          completion.message,
          { components: completion.components } as unknown as Prisma.InputJsonValue,
        );
        return;
      }

      // 仍然澄清不足或分析失败：留在补充态，用户可以继续在输入框补充。
      await this.conversationService.setInteractionState(
        conversationId,
        previousState,
      );
      return;
    }

    if (result.status === 'need_clarification') {
      await this.conversationService.setInteractionState(
        conversationId,
        this.uiFlow.initialState(),
      );
      return;
    }

    await this.conversationService.setInteractionState(conversationId, null);
  }

  /** 当前是否处于「纯文本补充」阶段（表单已填过，只需补话）。 */
  isAwaitingSupplement(state: UIFlowState | null): boolean {
    return state?.stage === 'awaiting_supplement';
  }

  /**
   * 把「已填写的表单信息 + 本轮补充文本」拼成分析输入。
   *
   * 为什么要带上前面的表单信息？
   *   多 Agent 的输入是文本，结构化详情只存在于 interactionState；
   *   不拼进去，模型会以为用户只说了这一句补充，丢失标题/优先级/描述等上下文。
   */
  buildSupplementInput(state: UIFlowState, supplement: string): string {
    return [buildCollectedInput(state), '', '补充说明：', supplement].join(
      '\n',
    );
  }

  /**
   * 处理一次组件操作：读取状态 → 推进 → 落库 → 写出消息。
   *
   * 流程完成（用户确认提交）时把收集到的信息交回多 Agent 出报告，并用分析结果
   * 同步状态（若分析仍需要澄清，会切到 awaiting_supplement，用户只需在输入框补充）。
   * 返回该会话最新的完整消息列表，前端直接替换即可（组件随 metadata 一并更新）。
   */
  async handleAction(
    userId: string,
    conversationId: string,
    action: UIAction,
  ): Promise<Message[]> {
    const state =
      await this.conversationService.getInteractionState(conversationId);

    if (!state) {
      // 没有进行中的流程：拒绝而不是当作 idle 重新开始，避免一次孤立的点击
      // 意外触发一整套流程，也避免旧组件在流程结束后仍能回传生效。
      throw new BadRequestException(
        '当前会话没有进行中的交互流程，请先发送消息',
      );
    }

    const step = this.advanceOrReject(state, action);
    const nextState = step.state;

    // 先把用户的操作回显成一条消息，保持「用户 → 助手」的因果顺序。
    await this.messageService.addMessage(
      conversationId,
      MessageRole.USER,
      describeAction(action),
    );

    if (isConfirmed(action) && nextState.stage === 'completed') {
      // 流程走完：把收集到的结构化信息拼成输入交回多 Agent 出报告。
      // analyze 自己会把「拼装后的用户输入」与「报告 / 澄清问题」写进消息表，
      // 因此这里不再提前写一条「正在分析」的 assistant 消息。
      const analysis = await this.advancedAnalysis.analyze(
        userId,
        conversationId,
        buildCollectedInput(nextState),
        // 表单已经收过一次：如果仍被闸门打回，不再下发选择卡，
        // 而是引导用户直接在输入框补充（见下方 awaiting_supplement 状态）。
        { suppressClarificationComponents: true },
      );

      if (analysis.status === 'need_clarification') {
        // 澄清闸门打回：保留已收集的类型与详情，只把阶段切到「纯文本补充」。
        // 这样用户第二次只需要在输入框补话，不会又被要求选类型、填优先级/日期等。
        await this.conversationService.setInteractionState(conversationId, {
          ...nextState,
          stage: 'awaiting_supplement',
        });
      } else {
        // 分析成功 → 自动推进到需求评审；失败 → 停在需求分析，等待人工复核。
        // 关键点：完成态要**保留在会话上**，否则报告后的「查看列表 / 评审通过」
        // 会被状态机判定为过期操作而返回 400。
        const completedState: UIFlowState =
          analysis.status === 'completed'
            ? { ...nextState, stage: 'completed', completedPhase: 'review' }
            : { ...nextState, stage: 'completed' };

        await this.conversationService.setInteractionState(
          conversationId,
          completedState,
        );

        // 报告是 analyze 写入的；这里再追加一条「进度条 + 后续动作」，
        // 保证它是最后一条 assistant 消息，前端才会把按钮设为可交互。
        const completion = this.uiFlow.afterAnalysisResponse(
          completedState,
          analysis.status === 'completed' ? 'completed' : 'failed',
        );
        await this.messageService.addMessage(
          conversationId,
          MessageRole.ASSISTANT,
          completion.message,
          { components: completion.components } as unknown as Prisma.InputJsonValue,
        );
      }
    } else {
      await this.messageService.addMessage(
        conversationId,
        MessageRole.ASSISTANT,
        step.response.message,
        step.response.components.length > 0
          ? ({
              components: step.response.components,
            } as unknown as Prisma.InputJsonValue)
          : undefined,
      );
      await this.conversationService.setInteractionState(
        conversationId,
        nextState,
      );
    }

    return this.messageService.getHistory(conversationId);
  }

  /**
   * 推进状态机；把「阶段与操作不匹配」这类非法推进转成 400。
   *
   * UIFlowService.advance 是纯函数，遇到不匹配会抛普通 Error；这里在服务边界
   * 把它翻译成 BadRequestException，避免以 500 暴露给客户端。
   */
  private advanceOrReject(state: UIFlowState, action: UIAction): UIFlowStep {
    try {
      return this.uiFlow.advance(state, action);
    } catch (error) {
      throw new BadRequestException(
        error instanceof Error ? error.message : '无法处理该操作',
      );
    }
  }
}

/** 用户确认提交的判断：confirmation 操作且 confirmed 为 true。 */
function isConfirmed(action: UIAction): boolean {
  return action.type === 'confirmation' && action.confirmed;
}

/**
 * 把收集到的结构化信息拼成一段自然语言输入，交回多 Agent 分析。
 *
 * 为什么拼成文本而不是直接把对象传下去？
 * 多 Agent 编排层只吃「一段需求文本」；结构化对象在这里转成人类可读的中文，
 * 既能让模型理解，也会作为一条用户消息留痕，便于回溯「这次分析依据了什么」。
 */
function buildCollectedInput(state: UIFlowState): string {
  const details = state.details ?? {};
  const lines = [
    '请基于以下已确认的需求信息进行分析：',
    `需求类型：${state.requirementTypeLabel ?? state.requirementType ?? '未指定'}`,
    ...Object.entries(details).map(
      ([key, value]) => `${key}：${String(value)}`,
    ),
  ];
  return lines.join('\n');
}

/** 把一次 UI 操作翻译成用户可读的消息文本（用于会话记录）。 */
function describeAction(action: UIAction): string {
  switch (action.type) {
    case 'selection':
      return `已选择：${action.values.join('、')}`;
    case 'form':
      return `已提交需求详情（${Object.keys(action.values).length} 个字段）`;
    case 'confirmation':
      return action.confirmed ? '已确认提交' : '已取消提交';
    case 'action_buttons':
      return `点击了：${action.value}`;
    case 'text':
      return action.message;
  }
}
