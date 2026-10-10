import { Injectable } from '@nestjs/common';
import {
  AIMessage,
  HumanMessage,
  type BaseMessage,
} from '@langchain/core/messages';
import {
  MessageRole,
  Prisma,
  type Message,
} from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';

/**
 * MessageService —— 消息表（messages）的唯一读写入口。
 *
 * 为什么要有这一层，而不是让业务代码直接调 prisma.message？
 *   1. 收敛数据访问：以后要给消息加密、加审计、加缓存，只改这里；
 *   2. 承担「LangChain 消息 ↔ 数据库行」的转换职责，让上层既能看到
 *      ORM 视角的记录，也能拿到 LangChain 能直接吃的 BaseMessage 数组；
 *   3. 保证写入消息时同步刷新会话的 updatedAt，避免「会话列表排序不更新」这类
 *      分散在多个调用点、极易漏改的问题。
 */
@Injectable()
export class MessageService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * 追加一条消息，并同步刷新所属会话的 updatedAt。
   *
   * 为什么要放在一个事务里？
   * 「插入消息」与「刷新会话时间」在业务上是一次不可分割的变更：
   * 若只成功一半，会话列表的排序（按 updatedAt 倒序）就会与实际消息不同步。
   * 用 $transaction 把两条写操作捆绑，要么都成功要么都回滚。
   *
   * 注意事务里用的是「批量数组」写法（prisma.$transaction([...])）：
   * 它不是交互式事务，而是一次性提交一组操作，性能更好、也更不容易忘记 commit。
   *
   * @param metadata 结构化附加信息（如 token 用量、模型名）。undefined 表示不写入该列。
   */
  async addMessage(
    conversationId: string,
    role: MessageRole,
    content: string,
    metadata?: Prisma.InputJsonValue,
  ): Promise<Message> {
    const [message] = await this.prisma.$transaction([
      this.prisma.message.create({
        data: { conversationId, role, content, metadata },
      }),
      // Conversation.updatedAt 上的 @updatedAt 只在「会话行本身被更新」时自动生效，
      // 插入子表消息并不会触发它。所以这里显式 touch 一次会话行，
      // 让「最近有新消息的会话」自然排到列表最前。
      this.prisma.conversation.update({
        where: { id: conversationId },
        data: { updatedAt: new Date() },
      }),
    ]);

    return message;
  }

  /**
   * 按时间顺序读取某会话的消息。
   *
   * @param limit 只取最近 N 条（用于给模型喂上下文时控制预算）。不传则返回全部。
   *
   * 为什么 limit 场景要「先倒序查、再反转」？
   * 我们要的是**最近** N 条，但返回时必须按**正序**（对话的时间流向不能乱）。
   * 直接正序 + take 会拿到最旧的 N 条，语义完全相反；
   * 所以先用 desc + take 锁定最近的 N 条，再在内存里 reverse 回正序。
   */
  async getHistory(conversationId: string, limit?: number): Promise<Message[]> {
    const where: Prisma.MessageWhereInput = { conversationId };

    if (!limit || limit <= 0) {
      return this.prisma.message.findMany({
        where,
        orderBy: { createdAt: 'asc' },
      });
    }

    const recent = await this.prisma.message.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: limit,
    });

    return recent.reverse();
  }

  /**
   * 把会话历史转换成 LangChain 的 BaseMessage 数组，可直接拼进模型调用。
   *
   * 映射规则：USER → HumanMessage，ASSISTANT → AIMessage。
   * 这里不做裁剪——「存什么」与「发多少给模型」是两件事，
   * 裁剪属于调用方的上下文预算策略（例如用 trimMessages 处理返回值），
   * 放在这里会让存储层承担它不该知道的模型细节。
   */
  async getHistoryAsLangChainMessages(
    conversationId: string,
  ): Promise<BaseMessage[]> {
    const history = await this.getHistory(conversationId);

    return history.map((message) =>
      message.role === MessageRole.USER
        ? new HumanMessage(message.content)
        : new AIMessage(message.content),
    );
  }

  /**
   * 清空某会话的全部消息（保留会话本身）。
   *
   * 这是 BaseListChatMessageHistory 抽象方法 clear() 的落地实现：
   * 继承该基类就必须提供清空能力，否则调用 clear() 会抛 "Not implemented"。
   */
  async clearHistory(conversationId: string): Promise<void> {
    await this.prisma.message.deleteMany({ where: { conversationId } });
  }
}
