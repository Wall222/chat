import {
  HumanMessage,
  SystemMessage,
  type BaseMessage,
} from '@langchain/core/messages';
import { Inject, Injectable } from '@nestjs/common';
import type { ChatOpenAI } from '@langchain/openai';
import { CHAT_MODEL } from '../llm.service.js';
import { aiUIResponseSchema } from './ui-schemas.js';
import type { AIUIResponse, UIGenerationContext } from './ui-types.js';

/**
 * UIResponseService —— 用 Structured Output 让模型「生成 UI 组件」而不是纯文本。
 *
 * 和 RequirementService.extract 的关系：
 *   两者的套路完全一样（拼消息 → withStructuredOutput 绑定 schema → invoke），
 *   区别只在「约束成什么形状」：那边是需求抽取对象，这边是 UI 响应协议。
 *   所以阅读本类时，可以把它当成「把结构化输出的方法论换一个业务场景」。
 *
 * 整体数据流：
 *   用户输入 + 历史 + 上下文
 *        ↓ 组装为 [SystemMessage(组件场景指南), ...历史, HumanMessage(输入)]
 *   模型（被 aiUIResponseSchema 约束）
 *        ↓ 返回已解析、已校验的
 *   AIUIResponse { message, components[] }  →  前端按 components[].type 渲染
 */

/**
 * System Prompt —— 本服务的核心「场景指南」。
 *
 * 为什么这段提示词要和 schema 写在一起？
 * Schema 只规定了「格式」，但没规定「什么场景该用哪个组件」——
 * 模型完全可能在你想要选择卡片时返回一段 text。因此必须用提示词补上这层「决策逻辑」，
 * 两者配合才能得到可预期的结果：schema 管「怎么填」，提示词管「填哪个」。
 */
const UI_RESPONSE_SYSTEM_PROMPT = `你是一个「需求分析系统」的界面编排助手。
你的输出不是普通文本，而是一份 UI 响应协议（JSON），用于驱动前端渲染交互组件。

## 你的职责
理解用户意图，判断当前处于需求分析流程的哪个阶段，并返回最合适的 UI 组件组合。

## 组件选择指南（务必按场景选择）
- text：仅需说明、解释、播报结果，不需要用户做任何操作时使用。
- selection：需要用户在少量候选项中做选择时使用（单选或多选）。
  典型场景：用户说「我要提一个新需求」→ 返回 selection 让用户选择「需求类型」。
  每个选项必须同时给出 value（英文/编号，用于回传）与 label（中文展示）。
- form：需要用户一次性填写多个字段时使用。
  典型场景：已确定需求类型后，收集需求标题、优先级、期望上线日期、需求描述等。
  字段 type 只能取 input / select / textarea / date / number。
- confirmation：在「即将提交或执行有副作用的操作」前使用，展示操作摘要与确认/取消按钮。
  典型场景：用户说「提交需求分析」→ 返回 confirmation（+ steps，见下）。
- card：只读地展示单条业务对象的详情。
  典型场景：用户说「查看需求 REQ-20240315-001」→ 返回 card，字段包含需求编号、标题、类型、优先级、状态、提出人、期望上线时间、描述。
- steps：展示流程当前进度。
  需求分析流程固定为四步：提交需求 → 需求分析 → 需求评审 → 排期开发。
  凡是用户推进了流程（提交、确认），都应附带一个 steps 组件让用户看到进度。
- table：批量展示结构化数据（如多条需求列表、分析结果明细）。
- action_buttons：给用户一组可点击的下一步动作按钮（如「查看需求列表」「重新填写」）。

## 组合规则
- 一次回复可以包含多个组件：例如「提交需求分析」应同时返回 confirmation 和 steps。
- 组件数组至少包含一个元素。
- 交互类组件（selection / form / confirmation / action_buttons）的 id 要简短且语义化
  （如 "requirement-type"、"requirement-details"、"submit-analysis"），方便前端把用户操作回传时对应。
- 信息不足时不要编造关键事实：对于未知字段，用「待补充」之类的占位文案，而不是凭空捏造编号。

## 语言
- message 与所有面向用户的文案一律使用中文。`;

@Injectable()
export class UIResponseService {
  /**
   * @param model DI 注入的 ChatOpenAI 单例。这里用完整类型（而非 LlmService 的精简 Pick），
   *              因为 withStructuredOutput 定义在 BaseChatModel 上，不在精简子集里。
   */
  constructor(@Inject(CHAT_MODEL) private readonly model: ChatOpenAI) {}

  /**
   * 根据用户输入生成结构化 UI 回复。
   *
   * @param input   用户本轮输入（如「我要提一个新需求」）。
   * @param history 可选的对话历史（LangChain 消息数组）。传入后模型能结合上文判断，
   *                例如上一轮刚选完需求类型，本轮「确认」就能被理解。
   * @param context 可选的流程上下文（阶段、已收集数据）。它让「模型看不到的会话状态」
   *                得以显式参与决策，保证生成结果与状态机当前阶段一致。
   */
  async generateUIResponse(
    input: string,
    history: BaseMessage[] = [],
    context?: UIGenerationContext,
  ): Promise<AIUIResponse> {
    // withStructuredOutput 不会修改 model，而是返回一个「绑定了 schema 的新 Runnable」：
    //   - 把 aiUIResponseSchema 转成 JSON Schema，作为函数签名交给模型；
    //   - 模型回包后再用同一份 schema 解析校验，产出的是对象而非纯文本。
    //
    // 必须显式指定 method: 'functionCalling'。原因见 RequirementService 的说明：
    // LangChain 默认按「模型名不以 gpt- 开头即支持 json_schema」的启发式判断，
    // 会误以为 deepseek 支持 response_format: { type: 'json_schema' } 而返回 400。
    const structured = this.model.withStructuredOutput(aiUIResponseSchema, {
      method: 'functionCalling',
    });

    // 消息顺序即上下文顺序：先是固定的人设与场景指南，再是历史，最后是本轮输入。
    // 历史放在 system 之后、human 之前，是对话类接口的通用约定——
    // 模型会把前面的 user/assistant 往返当成「已经发生过的事」。
    const messages: BaseMessage[] = [
      new SystemMessage(UI_RESPONSE_SYSTEM_PROMPT),
      ...history,
      new HumanMessage(this.buildUserMessage(input, context)),
    ];

    return structured.invoke(messages);
  }

  /**
   * 把本轮输入与流程上下文拼成一条人类消息。
   *
   * 为什么要额外附上 context？
   * 会话的阶段状态保存在服务端（ui-flow.service.ts），模型本身看不到。
   * 若不显式告知，模型在「已确认等待提交」时可能又给出一个选择组件，造成流程错乱。
   * 这里以一段结构化附录的形式注入，并注明「供你判断阶段用」，避免模型把它当成用户的原话。
   */
  private buildUserMessage(
    input: string,
    context?: UIGenerationContext,
  ): string {
    if (!context) {
      return input;
    }

    const contextLines = [
      context.stage ? `当前流程阶段：${context.stage}` : undefined,
      context.collected
        ? `已收集信息：${JSON.stringify(context.collected)}`
        : undefined,
    ].filter((line): line is string => Boolean(line));

    if (contextLines.length === 0) {
      return input;
    }

    // 明确标注这是「系统提供的上下文」，与用户输入分开，防止模型混淆出处。
    return [
      input,
      '',
      '【系统上下文（供你判断当前阶段，不属于用户输入）】',
      ...contextLines,
    ].join('\n');
  }
}
