import {
  SystemMessage,
  type BaseMessage,
} from '@langchain/core/messages';

/**
 * 第十章 10.5：对话压缩（summarize）。
 *
 * ── 与「裁剪」的区别 ──────────────────────────────────────────────
 * 裁剪（message-trimmer.ts）丢的是最老的消息，属于「直接遗忘」；
 * 压缩则把早期消息交给模型总结成一段摘要，用极少的 Token 保住语义。
 * 两者互补：先裁剪压掉条数，再对剩余部分做摘要，能把长对话的输入成本压到常数级。
 *
 * ── 为什么用接口注入模型，而不是直接 import ChatOpenAI？──────────────
 *   1) 保持「零外部依赖 / 可离线单测」：本文件不 import 任何真实模型类，
 *      单元测试传一个实现了 invoke 的 mock 即可，不发真实请求；
 *   2) 符合项目「模型只创建一次、通过注入传递」的约定；
 *   3) 只声明「压缩所需的最小能力」（invoke），接口窄、替换成本低。
 * 注意：本节**不**在内部调用 trimMessagesForContext，两种策略的先后顺序由
 * 使用方控制（文档要求「先裁剪、再压缩」）。
 */

/**
 * 压缩所用的「最小模型接口」。
 *
 * 只需要一个 invoke：接收 OpenAI 风格的 `{ role, content }[]`，返回带 content 的对象。
 * 真实 ChatOpenAI 天然满足该结构；测试里用一个 mock 对象即可。
 */
export interface SummaryModel {
  invoke(messages: { role: string; content: string }[]): Promise<{ content: string }>;
}

/** 压缩参数。 */
export interface CompressOptions {
  /** 原样保留的最近消息条数（不含 SystemMessage），默认 10。 */
  keepRecent?: number;
  /** 摘要的目标最大长度（Token 数），写进提示词约束模型，默认 500。 */
  summaryMaxTokens?: number;
}

/** 默认保留的最近消息条数。 */
const DEFAULT_KEEP_RECENT = 10;

/** 默认摘要最大 Token 数。 */
const DEFAULT_SUMMARY_MAX_TOKENS = 500;

/** 摘要消息的统一前缀，便于下游识别「这条不是用户原话，而是压缩产物」。 */
const SUMMARY_PREFIX = '[对话摘要]';

/**
 * 压缩对话：把「早期消息」总结成一条带 `[对话摘要]` 前缀的 SystemMessage，
 * 与「全部原始 SystemMessage + 最近 keepRecent 条消息」一起返回。
 *
 * 返回结构：`[原 system..., 摘要 system, 最近 keepRecent 条]`。
 *
 * 短路策略：非系统消息数不超过 keepRecent 时**原样返回入参**（同一引用），
 * 不做任何模型调用——压缩有成本，能省则省。
 */
export async function compressConversation(
  messages: BaseMessage[],
  summaryModel: SummaryModel,
  options: CompressOptions = {},
): Promise<BaseMessage[]> {
  const keepRecent = options.keepRecent ?? DEFAULT_KEEP_RECENT;
  const summaryMaxTokens = options.summaryMaxTokens ?? DEFAULT_SUMMARY_MAX_TOKENS;

  // 第一步：抽出全部 SystemMessage 单独保留。它们承载角色与契约，永不参与压缩。
  const systemMessages = messages.filter(
    (message) => message.getType() === 'system',
  );
  const nonSystemMessages = messages.filter(
    (message) => message.getType() !== 'system',
  );

  // 第二步：短对话直接短路。返回同一引用，语义上「无需改动」。
  if (nonSystemMessages.length <= keepRecent) {
    return messages;
  }

  // 第三步：切分为「早期（待压缩）」与「最近（原样保留）」两段。
  // 同样特判 keepRecent <= 0：slice(-0) === slice(0) 会错误地返回全部，需显式处理。
  const recentMessages =
    keepRecent > 0 ? nonSystemMessages.slice(-keepRecent) : [];
  const olderMessages =
    keepRecent > 0
      ? nonSystemMessages.slice(0, nonSystemMessages.length - keepRecent)
      : nonSystemMessages;

  // 第四步：调用模型把早期消息压成一段摘要。
  // 第一条是「压缩指令」，告诉模型必须保留哪些信息、长度上限是多少。
  const response = await summaryModel.invoke([
    { role: 'system', content: buildSummarySystemPrompt(summaryMaxTokens) },
    ...olderMessages.map(toRoleContent),
  ]);

  // 第五步：把摘要包成 SystemMessage，并强制加上 `[对话摘要]` 前缀。
  // 前缀由我们统一加，而不是信任模型输出——保证下游一定能识别出摘要边界。
  const summaryMessage = new SystemMessage(
    `${SUMMARY_PREFIX}\n${response.content}`,
  );

  return [...systemMessages, summaryMessage, ...recentMessages];
}

/**
 * 构造压缩指令（system prompt）。
 *
 * 明确列出「必须保留」的四类信息（需求编号 / 功能描述 / 用户意图 / 已完成操作）
 * 与长度上限，避免模型把关键上下文一并删掉，导致后续 Agent 失忆。
 */
function buildSummarySystemPrompt(summaryMaxTokens: number): string {
  return (
    '你是一名对话压缩助手，负责把一段多轮对话压缩成供后续 Agent 继续工作的摘要。\n' +
    '\n' +
    '必须尽量保留以下信息（原文中若存在）：\n' +
    '1. 需求编号（如 REQ-20240315-001）；\n' +
    '2. 功能描述与业务背景；\n' +
    '3. 用户的意图与关键约束；\n' +
    '4. 已经完成的操作及其结论。\n' +
    '\n' +
    '要求：\n' +
    `- 只保留对后续任务有用的信息，删除寒暄、重复与冗余；\n` +
    `- 用条目化的中文输出，信息密集；\n` +
    `- 总长度不超过 ${summaryMaxTokens} tokens。`
  );
}

/**
 * 把 LangChain 消息转换成模型可读的 `{ role, content }`。
 *
 * 角色映射到 OpenAI 风格：human→user、ai→assistant、tool→tool；
 * content 兼容字符串与多模态数组两种形态，统一序列化成字符串。
 */
function toRoleContent(message: BaseMessage): { role: string; content: string } {
  const content =
    typeof message.content === 'string'
      ? message.content
      : JSON.stringify(message.content);

  switch (message.getType()) {
    case 'human':
      return { role: 'user', content };
    case 'ai':
      return { role: 'assistant', content };
    case 'tool':
      return { role: 'tool', content };
    case 'system':
      return { role: 'system', content };
    default:
      return { role: 'user', content };
  }
}
