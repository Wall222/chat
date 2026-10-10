import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Post,
  UseGuards,
} from '@nestjs/common';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { JwtAuthGuard } from '../auth/jwt-auth.guard.js';
import { AdvancedAnalysisService } from '../llm/advanced-analysis.service.js';
import { ConversationService } from './conversation.service.js';
import { MessageService } from '../message/message.service.js';

/**
 * 会话路由：以「会话」为中心组织多轮对话。
 *
 * 与 /api/memory 的区别：
 *   - /api/memory 把历史放在进程内存（LangGraph MemorySaver），重启即丢，
 *     接口只认一个裸 sessionId，没有归属概念；
 *   - 本控制器把历史落进 PostgreSQL 的 conversations / messages 表，
 *     所有接口都经过 JwtAuthGuard，会话归属于当前登录用户，
 *     并且带有创建/列表/删除等完整的资源管理能力。
 *
 * 控制器上直接挂 @UseGuards(JwtAuthGuard)：Nest 的 Guard 作用域是「就近覆盖」，
 * 写在类上即对该类所有 handler 生效，无需逐个方法重复声明——
 * 新增接口时也不会因为忘记加守卫而漏掉认证。
 */
@Controller('api/conversations')
@UseGuards(JwtAuthGuard)
export class ConversationController {
  constructor(
    private readonly conversationService: ConversationService,
    private readonly messageService: MessageService,
    // 统一分析入口：本控制器不再直接调模型，而是把「读历史 + 检索 + 多 Agent 编排 + 写消息」
    // 整条链路委托给它。这样 Controller 只负责「解析 HTTP 输入、组装 HTTP 输出」。
    private readonly advancedAnalysis: AdvancedAnalysisService,
  ) {}

  /**
   * POST /api/conversations
   * 创建会话。body 可选：{ title }，不传则用默认标题。
   */
  @Post()
  async create(
    @CurrentUser() userId: string,
    @Body() body: { title?: string },
  ) {
    return this.conversationService.create(userId, body?.title);
  }

  /**
   * GET /api/conversations
   * 当前登录用户的会话列表（最近活跃在前）。
   *
   * 注意 userId 来自 Token 而不是查询参数：客户端无法通过改参数去读别人的会话列表，
   * 这是「资源边界由服务端决定」的基本原则。
   */
  @Get()
  async list(@CurrentUser() userId: string) {
    return this.conversationService.findByUser(userId);
  }

  /**
   * GET /api/conversations/:id/messages
   * 读取指定会话的消息历史（按时间正序）。
   *
   * 先调 findById 完成归属校验：控制器的职责是「编排 + 校验」，
   * 真正的越权判断收在服务层，保证所有入口行为一致。
   */
  @Get(':id/messages')
  async messages(
    @CurrentUser() userId: string,
    @Param('id') conversationId: string,
  ) {
    await this.conversationService.findById(conversationId, userId);

    return this.messageService.getHistory(conversationId);
  }

  /**
   * POST /api/conversations/:id/chat
   * 在指定会话中发送一轮消息，返回本次分析结果（非流式 JSON）。
   *
   * 本接口现在是「统一分析入口」的 HTTP 门面，完整链路委托给
   * AdvancedAnalysisService.analyze()：
   *   1. 校验会话归属（controller 负责的 HTTP 边界校验）；
   *   2. 读取该会话的持久化历史（DbChatMessageHistory → messages 表）；
   *   3. 在当前用户的文档内做语义检索（SearchService，topK=3）；
   *   4. 多 Agent 固定编排产出需求分析报告；
   *   5. 用户输入与最终结论写回 messages 表；
   *   6. 返回 report / usedAgents / retrievedDocuments 等。
   *
   * 为什么把归属校验留在 controller，而把其余步骤下沉到 service？
   * 「这个会话是不是你的」属于请求级鉴权，必须在进入业务逻辑前拦下；
   * 而检索、编排、写库是纯粹的业务流程，收在 service 才能被复用与单测。
   *
   * 注意：当前返回的是「一轮分析跑完」的完整 JSON；流式输出留待后续章节改造。
   */
  @Post(':id/chat')
  async chat(
    @CurrentUser() userId: string,
    @Param('id') conversationId: string,
    @Body() body: { input?: string },
  ) {
    await this.conversationService.findById(conversationId, userId);

    const input = body?.input?.trim();

    if (!input) {
      // 空输入既无法产生有意义的分析，也会往历史里塞一条空消息污染上下文，
      // 因此在入口处直接拒绝（HTTP 边界上的必要校验）。
      throw new BadRequestException('input 不能为空');
    }

    return this.advancedAnalysis.analyze(userId, conversationId, input);
  }

  /**
   * DELETE /api/conversations/:id
   * 删除会话（级联删除其下所有消息，由外键 ON DELETE CASCADE 保证）。
   */
  @Delete(':id')
  async remove(
    @CurrentUser() userId: string,
    @Param('id') conversationId: string,
  ) {
    await this.conversationService.delete(conversationId, userId);

    return { conversationId, deleted: true };
  }
}
