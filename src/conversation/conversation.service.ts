import {
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, type Conversation } from '../generated/prisma/client.js';
import type { UIFlowState } from '../llm/ui-protocol/ui-flow.service.js';
import { PrismaService } from '../prisma/prisma.service.js';

/** 未显式指定标题时使用的默认值。 */
const DEFAULT_TITLE = '新对话';

/**
 * ConversationService —— 会话（conversations）的领域服务。
 *
 * userId 来自 JWT（AuthController 签发、JwtAuthGuard 校验），指向 users.id。
 * 虽然现在有了用户表，conversations.userId 依然只是普通字符串而不加外键——
 * 这样会话数据不依赖用户表的生命周期（删用户不会连带清空历史），
 * 也让将来接入外部用户体系（SSO 等）时无需改表结构。
 */
@Injectable()
export class ConversationService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * 创建会话。
   *
   * @param title 可选标题。传空串或只传空白也按「未指定」处理，
   *              否则列表里会出现一个标题为空白、点进去才知道是什么的会话。
   */
  async create(userId: string, title?: string): Promise<Conversation> {
    return this.prisma.conversation.create({
      data: {
        userId,
        title: title?.trim() || DEFAULT_TITLE,
      },
    });
  }

  /**
   * 列出某用户的全部会话，最近有消息的排在最前。
   *
   * 排序依赖 updatedAt，而它由 MessageService.addMessage 在写入消息时同步刷新
   * （见 message.service.ts）——所以「发过消息的会话」会自动上浮，
   * 不需要在这里做额外的聚合查询。
   */
  async findByUser(userId: string): Promise<Conversation[]> {
    return this.prisma.conversation.findMany({
      where: { userId },
      orderBy: { updatedAt: 'desc' },
    });
  }

  /**
   * 读取单个会话，并完成「归属校验」。
   *
   * 这是所有按 id 操作（读消息、发消息、删除）的统一入口，把权限判断收敛在一处，
   * 避免每个 handler 各写一遍 `if (conversation.userId !== userId)` 而漏掉某一个。
   *
   * 两种失败分别对应两种语义：
   *   - 会话不存在（或已被删除）→ 404 NotFound；
   *   - 会话存在但属于别人     → 403 Forbidden。
   * 分开的好处是排查问题时能立刻区分「我记错 id 了」和「这不是我的会话」。
   */
  async findById(
    conversationId: string,
    userId: string,
  ): Promise<Conversation> {
    const conversation = await this.prisma.conversation.findUnique({
      where: { id: conversationId },
    });

    if (!conversation) {
      throw new NotFoundException(`会话 ${conversationId} 不存在`);
    }

    if (conversation.userId !== userId) {
      throw new ForbiddenException('无权访问该会话');
    }

    return conversation;
  }

  /**
   * 删除会话。
   *
   * 不需要手动删消息：messages.conversationId 外键上配置了 onDelete: Cascade，
   * 数据库会在删除会话行时自动清理其下所有消息——这是「数据完整性交给数据库」
   * 的典型做法，比在应用层写两条 delete 更可靠（不会因为漏写而留下孤儿数据）。
   */
  async delete(conversationId: string, userId: string): Promise<void> {
    // 先走 findById 完成归属校验：否则任何登录用户只要猜到 id 就能删别人的会话。
    await this.findById(conversationId, userId);

    await this.prisma.conversation.delete({ where: { id: conversationId } });
  }

  /**
   * 读取会话进行中的交互流程状态。
   *
   * 返回 null 表示「没有进行中的流程」——调用方（action 入口）据此拒绝非法操作，
   * 而不是把一次孤立的点击当成 idle 阶段重新开始流程。
   */
  async getInteractionState(
    conversationId: string,
  ): Promise<UIFlowState | null> {
    const conversation = await this.prisma.conversation.findUnique({
      where: { id: conversationId },
      select: { interactionState: true },
    });

    if (!conversation || conversation.interactionState == null) {
      return null;
    }

    return conversation.interactionState as unknown as UIFlowState;
  }

  /**
   * 写入或清空交互流程状态。
   *
   * 清空时必须用 Prisma.DbNull（数据库 NULL）而不是 JSON 的 null：
   * 二者在 JSONB 列里语义不同，若写成 JSON null，getInteractionState 的存在性判断会误判为「有流程」。
   */
  async setInteractionState(
    conversationId: string,
    state: UIFlowState | null,
  ): Promise<void> {
    await this.prisma.conversation.update({
      where: { id: conversationId },
      data: {
        interactionState:
          state === null
            ? Prisma.DbNull
            : (state as unknown as Prisma.InputJsonValue),
      },
    });
  }
}
