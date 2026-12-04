import { BaseListChatMessageHistory } from '@langchain/core/chat_history';
import { type BaseMessage } from '@langchain/core/messages';
import { MessageRole, Prisma } from '../generated/prisma/client.js';
import type { MessageService } from './message.service.js';

/**
 * DbChatMessageHistory —— 用 PostgreSQL 实现的 LangChain 对话历史。
 *
 * 它替代的是 `InMemoryChatMessageHistory`：
 *   - 内存版的 messages 存在一个数组里，进程重启即丢失，也无法跨实例共享；
 *   - 本类把同一份数据落到 messages 表，于是历史天然持久化，
 *     多个接口/多个实例读到的都是同一份记录。
 *
 * 为什么是「继承 BaseListChatMessageHistory」而不是自己定义一个同名方法的类？
 * LangChain 的所有记忆组件（包括已废弃但仍有大量存量代码在用的
 * RunnableWithMessageHistory）都面向这个抽象基类编程——它们只要求实现
 * `getMessages()` / `addMessage()` / `clear()` 三个方法。因此本类可以**直接**塞给：
 *
 *   const withHistory = new RunnableWithMessageHistory({
 *     runnable: chain,
 *     getMessageHistory: (sessionId) =>
 *       new DbChatMessageHistory(messageService, sessionId),
 *   });
 *
 * ——注意 getMessageHistory 按 sessionId 现场构造实例：历史对象是「一次请求的视图」，
 * 它只持有 conversationId 这个坐标，真实数据永远从数据库读，
 * 因此不存在「对象里的缓存过期」问题，也无需考虑多实例同步。
 *
 * 与 RunnableMemoryService（基于 LangGraph MemorySaver）的区别：
 * 那条链路是「图状态 + checkpointer」，会把整段状态快照存下来；
 * 本类只存消息本身，更贴近「把 messages 表当作消息仓库」的朴素模型。
 */
export class DbChatMessageHistory extends BaseListChatMessageHistory {
  /**
   * LangChain 的序列化命名空间。基类继承自 Serializable，
   * 该字段用于标识对象所属的模块路径（日志、追踪、序列化时能看出它是谁）。
   */
  lc_namespace = ['autix', 'chat', 'message', 'db_chat_history'];

  constructor(
    private readonly messageService: MessageService,
    private readonly conversationId: string,
  ) {
    super();
  }

  /** 读取该会话的全部历史，按时间正序返回。 */
  async getMessages(): Promise<BaseMessage[]> {
    return this.messageService.getHistoryAsLangChainMessages(
      this.conversationId,
    );
  }

  /**
   * 把一条 LangChain 消息写入数据库。
   *
   * 基类提供的 addUserMessage / addAIMessage 只是语法糖：
   * 它们分别 new HumanMessage / new AIMessage 后调用本方法，
   * 所以只需要实现这一处，两种便捷写法和批量 addMessages 就都通了。
   */
  async addMessage(message: BaseMessage): Promise<void> {
    await this.messageService.addMessage(
      this.conversationId,
      toDbRole(message),
      messageText(message),
      toMetadata(message),
    );
  }

  /** 清空该会话的消息（会话本身保留）。 */
  async clear(): Promise<void> {
    await this.messageService.clearHistory(this.conversationId);
  }
}

/**
 * LangChain 消息类型 → 数据库枚举。
 *
 * 数据库只定义了 USER / ASSISTANT 两个取值（见 schema.prisma 的设计取舍：
 * 系统提示词是「每次请求即时拼装的前缀」，不该被持久化成历史记录）。
 * 因此遇到 system / tool 这类消息时直接抛错，而不是硬塞进某个角色——
 * 静默错标会让历史语义失真，且很难在事后排查。
 */
function toDbRole(message: BaseMessage): MessageRole {
  switch (message.type) {
    case 'human':
      return MessageRole.USER;
    case 'ai':
      return MessageRole.ASSISTANT;
    default:
      throw new Error(
        `DbChatMessageHistory 不支持持久化 "${message.type}" 类型的消息` +
          '（messages 表仅有 USER / ASSISTANT 两种角色）',
      );
  }
}

/** 兼容 content 为字符串或多模态数组两种形态，统一成字符串落库。 */
function messageText(message: BaseMessage): string {
  return typeof message.content === 'string'
    ? message.content
    : JSON.stringify(message.content);
}

/**
 * 抽取值得落库的元数据。
 *
 * 为什么只取 response_metadata？
 * 模型响应里的 token 用量、finish_reason、模型名等信息都挂在 BaseMessage 的
 * response_metadata 上，它们是「以后排查成本/效果」的关键线索，
 * 且体积可控。而 lc_kwargs、caller 之类的运行时字段属于框架内部状态，
 * 存进数据库既无意义又会让 JSONB 迅速膨胀。
 *
 * 返回 undefined 表示该列留空（Prisma 会跳过该字段，而不是写入 null）。
 */
function toMetadata(message: BaseMessage): Prisma.InputJsonValue | undefined {
  const metadata = message.response_metadata;

  if (!metadata || Object.keys(metadata).length === 0) {
    return undefined;
  }

  return metadata as Prisma.InputJsonValue;
}
