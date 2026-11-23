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
   * 依据一轮多 Agent 结果同步交互状态：
   *   - 需要澄清 → 置为初始状态（idle，等用户选择需求类型），供后续组件操作推进；
   *   - 其它结果（普通回复/报告）→ 清空可能残留的流程状态，避免「悬挂流程」：
   *     否则用户中途直接发消息拿到报告后，旧状态会一直挂在会话上，旧组件又被前端禁用，
   *     导致该会话的交互永远无法收敛。
   */
  async syncInteractionState(
    conversationId: string,
    result: AdvancedAnalysisResult,
  ): Promise<void> {
    if (result.status === 'need_clarification') {
      await this.conversationService.setInteractionState(
        conversationId,
        this.uiFlow.initialState(),
      );
      return;
    }

    await this.conversationService.setInteractionState(conversationId, null);
  }

  /**
   * 处理一次组件操作：读取状态 → 推进 → 落库 → 写出消息。
   *
   * 流程完成（用户确认提交）时把收集到的信息交回多 Agent 出报告，并用分析结果
   * 再次同步状态（若分析仍需要澄清，会重新初始化为 idle，保证新渲染的卡片可点）。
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

    const { state: nextState, response } = this.advanceOrReject(state, action);

    // 先把用户的操作回显成一条消息，保持「用户 → 助手」的因果顺序。
    await this.messageService.addMessage(
      conversationId,
      MessageRole.USER,
      describeAction(action),
    );
    await this.messageService.addMessage(
      conversationId,
      MessageRole.ASSISTANT,
      response.message,
      response.components.length > 0
        ? ({
            components: response.components,
          } as unknown as Prisma.InputJsonValue)
        : undefined,
    );

    if (isConfirmed(action) && nextState.stage === 'completed') {
      // 流程走完：把收集到的结构化信息拼成输入交回多 Agent 出报告。
      const analysis = await this.advancedAnalysis.analyze(
        userId,
        conversationId,
        buildCollectedInput(nextState),
      );
      await this.syncInteractionState(conversationId, analysis);
    } else {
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
