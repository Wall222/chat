import {
  type AIMessage,
  type BaseMessage,
  type ToolMessage,
} from '@langchain/core/messages';

/**
 * 第十章 10.5：消息裁剪（trim）。
 *
 * ── 为什么要裁剪？──────────────────────────────────────────────────
 * LangGraph 的 MessagesAnnotation 默认用 append reducer，messages 只增不减。
 * 在 Multi-Agent 架构里，每个 Agent 节点都把自己的推理/工具结果追加回同一个
 * messages 通道，于是「输入 Token」会随对话轮次线性膨胀——这是 Multi-Agent
 * 系统里最大的一笔输入成本来源（见第九章 experts.ts / aggregator 直接全量读
 * state.messages 的写法）。
 *
 * 本节只提供一个**纯函数式**的裁剪工具：不调任何模型、不改动第九章已有图节点，
 * 由后续章节决定在哪个节点、以什么参数接入。
 *
 * ── 裁剪与压缩的分工 ──────────────────────────────────────────────
 *   - 裁剪（本文件）：按**条数**做「滑动窗口」，丢掉最老的消息。零成本、无损于
 *     保留区，但会直接丢失早期上下文。
 *   - 压缩（conversation-compressor.ts）：把早期消息**总结**成一条摘要，用少量
 *     Token 保住语义。有模型调用成本。
 *   文档要求「先裁剪、再压缩」组合使用，因此本文件刻意不引入任何模型依赖，
 *   两种策略的调用顺序完全交给使用方控制。
 */

/**
 * 裁剪参数。
 *
 * 注意：这里没有 `maxTokens`。Token 计数需要 tokenizer，会把纯函数变成有依赖的
 * 组件；本节先用「条数」这一与模型无关的近似指标，保持零依赖、可确定性测试。
 */
export interface TrimOptions {
  /** 保留的「非系统消息」最大条数，默认 20。 */
  maxMessages?: number;
  /**
   * 是否把 SystemMessage 一律保留（不参与窗口裁剪），默认 true。
   * 系统提示词定义了 Agent 的角色与输出契约，裁掉会导致行为漂移，故默认永远保留。
   */
  preserveSystemMessages?: boolean;
}

/** 默认保留的非系统消息条数。 */
const DEFAULT_MAX_MESSAGES = 20;

/** 默认永远保留全部 SystemMessage。 */
const DEFAULT_PRESERVE_SYSTEM_MESSAGES = true;

/**
 * 把一段消息裁剪到「SystemMessage 全保留 + 最近 maxMessages 条非系统消息」，
 * 并在窗口内清理孤立的工具调用消息。
 *
 * 结果顺序固定为 `[原系统的 system 消息..., 清理后的窗口消息...]`，
 * 这样 system prompt 永远在最前，符合所有主流模型的消息协议。
 */
export function trimMessagesForContext(
  messages: BaseMessage[],
  options: TrimOptions = {},
): BaseMessage[] {
  const maxMessages = options.maxMessages ?? DEFAULT_MAX_MESSAGES;
  const preserveSystemMessages =
    options.preserveSystemMessages ?? DEFAULT_PRESERVE_SYSTEM_MESSAGES;

  // 第一步：抽出全部 SystemMessage 单独保存。
  // 它们不参与「最近 N 条」的竞争，否则长对话里 system 会最先被挤掉。
  const systemMessages = preserveSystemMessages
    ? messages.filter((message) => message.getType() === 'system')
    : [];

  // 待裁剪的「剩余消息」（preserve=false 时含 system，一视同仁地参与窗口）。
  const remainingMessages = preserveSystemMessages
    ? messages.filter((message) => message.getType() !== 'system')
    : messages;

  // 第二步：取滑动窗口——只保留最新的 maxMessages 条。
  // 用 slice(-maxMessages)：正数时等价于「从末尾往前数 N 条」，不足 N 条则整体保留。
  // 特判 maxMessages <= 0：Math 里 -0 === 0，slice(-0) 会退化成 slice(0) 返回全部，
  // 与「最多保留 0 条」的语义相反，故显式返回空窗口。
  const windowMessages =
    maxMessages > 0 ? remainingMessages.slice(-maxMessages) : [];

  // 第三步：清理窗口内「工具调用响应缺失」的孤立消息（见下方函数注释）。
  const cleanedWindow = removeOrphanToolMessages(windowMessages);

  // 第四步：把 system 拼回最前面。
  return [...systemMessages, ...cleanedWindow];
}

/**
 * 清理「孤儿」工具消息：按 tool_call_id 与 AIMessage.tool_calls **精确配对**。
 *
 * ── 为什么必须精确配对，而不能用「前面有没有出现带 tool_calls 的 AI 消息」近似？
 * OpenAI / Anthropic 的消息协议要求：
 *   1) 每条 `role: "tool"` 的消息都必须通过 tool_call_id 指向某个**已存在的**
 *      AI 消息里的工具调用；
 *   2) 一个 AI 消息里的**每一个** tool_call，都必须紧跟对应的 tool 响应。
 * 只要有一边落单（滑动窗口把另一半切走了），服务端就会直接返回 400 拒绝请求。
 * 用近似判断会放过「id 对不上」或「部分缺失」的情况，导致线上随机报错。
 *
 * ── 三遍扫描（全有或全无策略）──────────────────────────────────────
 *   1) 收集窗口内所有 ToolMessage 的 tool_call_id（= 有响应的调用 id 集合）；
 *   2) 检查每条带 tool_calls 的 AIMessage：**仅当它的每个 tool_call.id 都有响应时**
 *      整条保留，并把这些 id 记为「幸存 id」；只要有任一 id 缺失，整条 AI 消息作废
 *      （它引用的工具响应也一并作废，避免半截配对）；
 *   3) 组装结果：普通消息直接保留；带 tool_calls 的 AI 消息只留幸存的；
 *      ToolMessage 只留 tool_call_id 属于「幸存 id 集合」的。
 *
 * 代价是可能丢弃「部分可用」的工具轮次，但换来的是「发给模型的消息一定不会被拒」。
 */
function removeOrphanToolMessages(messages: BaseMessage[]): BaseMessage[] {
  // 第一遍：窗口内所有工具响应的 id。
  const respondedToolCallIds = new Set<string>();
  for (const message of messages) {
    if (message.getType() === 'tool') {
      respondedToolCallIds.add((message as ToolMessage).tool_call_id);
    }
  }

  // 第二遍：判定哪些「AI 工具调用」有完整响应（全有或全无）。
  const survivingToolCallIds = new Set<string>();
  for (const message of messages) {
    const toolCalls = getToolCalls(message);
    if (toolCalls === undefined || toolCalls.length === 0) {
      continue;
    }

    // 每一个 tool_call 都要有对应响应，且必须有 id（无 id 无法配对，视为残缺）。
    const allAnswered = toolCalls.every(
      (call) =>
        typeof call.id === 'string' && respondedToolCallIds.has(call.id),
    );
    if (!allAnswered) {
      continue;
    }

    for (const call of toolCalls) {
      // 上面已保证 allAnswered=true，此处的 id 必然是 string。
      survivingToolCallIds.add(call.id as string);
    }
  }

  // 第三遍：按「幸存集合」过滤组装。
  const result: BaseMessage[] = [];
  for (const message of messages) {
    const type = message.getType();

    if (type === 'tool') {
      // 只保留指向幸存工具调用的响应；孤儿响应（AI 已被裁走 / 从未出现）丢弃。
      const toolCallId = (message as ToolMessage).tool_call_id;
      if (survivingToolCallIds.has(toolCallId)) {
        result.push(message);
      }
      continue;
    }

    if (type === 'ai') {
      const toolCalls = getToolCalls(message);
      if (toolCalls !== undefined && toolCalls.length > 0) {
        // 带工具调用的 AI 消息：只要有一个 id 不在幸存集合，整条移除。
        const allSurvived = toolCalls.every(
          (call) =>
            typeof call.id === 'string' && survivingToolCallIds.has(call.id),
        );
        if (!allSurvived) {
          continue;
        }
      }
      result.push(message);
      continue;
    }

    // human / system 等普通消息直接保留。
    result.push(message);
  }

  return result;
}

/**
 * 读取一条消息的 tool_calls（仅 AI 消息、且字段为数组时返回，否则 undefined）。
 * 抽成小工具，避免在三遍扫描里重复写类型断言。
 */
function getToolCalls(message: BaseMessage): AIMessage['tool_calls'] {
  if (message.getType() !== 'ai') {
    return undefined;
  }

  const toolCalls = (message as AIMessage).tool_calls;
  return Array.isArray(toolCalls) ? toolCalls : undefined;
}
