import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Logger,
  Param,
  Post,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { JwtAuthGuard } from '../auth/jwt-auth.guard.js';
import { AdvancedAnalysisService } from '../llm/advanced-analysis.service.js';
import { AnalysisRunService } from '../llm/observability/analysis-run.service.js';
import { uiActionSchema } from '../llm/ui-protocol/ui-schemas.js';
import { ConversationInteractionService } from './conversation-interaction.service.js';
import { ConversationService } from './conversation.service.js';
import { MessageService } from '../message/message.service.js';
import { currentRequestId } from '../common/request-context.js';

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
  private readonly logger = new Logger(ConversationController.name);

  constructor(
    private readonly conversationService: ConversationService,
    private readonly messageService: MessageService,
    // 统一分析入口：本控制器不再直接调模型，而是把「读历史 + 检索 + 多 Agent 编排 + 写消息」
    // 整条链路委托给它。这样 Controller 只负责「解析 HTTP 输入、组装 HTTP 输出」。
    private readonly advancedAnalysis: AdvancedAnalysisService,
    // 会话内交互流程的编排者：处理组件操作、读写交互状态、把收集到的信息交回分析。
    private readonly interaction: ConversationInteractionService,
    // 分析运行记录：提供审计/回放查询（写入由 AdvancedAnalysisService 负责）。
    private readonly analysisRun: AnalysisRunService,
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
   * GET /api/conversations/:id/runs
   * 读取该会话最近的分析运行记录（步骤轨迹 / 状态 / 错误码），用于事后回放。
   *
   * 与消息历史一样，先做会话归属校验；查询条件同时带上 userId，
   * 即使会话 id 被猜中，也拿不到别人的运行记录。
   */
  @Get(':id/runs')
  async runs(
    @CurrentUser() userId: string,
    @Param('id') conversationId: string,
  ) {
    await this.conversationService.findById(conversationId, userId);

    return this.analysisRun.listByConversation(conversationId, userId);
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

    // 纯文本补充模式：用户此前已经填过表单、被澄清闸门打回，
    // 此时把「已填详情 + 本轮文本」合并后送去分析，而不是让他再选一次类型。
    const previousState =
      await this.conversationService.getInteractionState(conversationId);
    const supplementing = this.interaction.isAwaitingSupplement(previousState);
    const analysisInput =
      supplementing && previousState
        ? this.interaction.buildSupplementInput(previousState, input)
        : input;

    const result = await this.advancedAnalysis.analyze(
      userId,
      conversationId,
      analysisInput,
      supplementing ? { suppressClarificationComponents: true } : undefined,
    );

    // 依据本轮结果同步交互状态：普通闲聊需要澄清则初始化为 idle；
    // 纯文本补充模式下仍不足则保持 awaiting_supplement（不重新发选择卡），
    // 分析成功则推进到需求评审。
    await this.interaction.syncInteractionState(
      conversationId,
      result,
      previousState,
    );

    return result;
  }

  /**
   * POST /api/conversations/:id/chat/stream
   * 与 /chat 完全同一套业务链路，但用 SSE 把「过程」与「最终回答」边跑边推：
   *
   *   event: step  → { agent, status, durationMs, error? }（每个 Agent 跑完一次）
   *   event: token → { content }（最终回答的增量文本）
   *   event: done  → 完整 AdvancedAnalysisResult（含最终 reply）
   *   event: error → { message }（建连后的异常；建连前的参数/鉴权错误仍走普通 HTTP 错误）
   *
   * 为什么用「POST + fetch 流」而不是浏览器原生 EventSource？
   *   - EventSource 只能 GET，且不能自定义 Authorization 头；
   *   - 本接口需要携带 input 与 Bearer token，用 fetch 读取 ReadableStream 更自然。
   * 服务端仍然是标准 SSE 帧格式，前端解析逻辑与 EventSource 一致。
   *
   * 为什么事件用命名事件（event: xxx）而不是把类型塞进 data？
   * 让前端按 event 直接分流，解析层不需要先探查 data 的判别字段；
   * 同时这也是 SSE 协议的原生能力，换成 EventSource 时无需改服务端。
   */
  @Post(':id/chat/stream')
  async chatStream(
    @CurrentUser() userId: string,
    @Param('id') conversationId: string,
    @Body() body: { input?: string },
    @Req() request: Request,
    @Res() response: Response,
  ): Promise<void> {
    // 建连前的校验保持与 /chat 一致：此刻还没写响应头，抛出的异常仍由 Nest 正常序列化。
    await this.conversationService.findById(conversationId, userId);

    const input = body?.input?.trim();
    if (!input) {
      throw new BadRequestException('input 不能为空');
    }

    // 与 /chat 一样：若处于「纯文本补充」阶段，把已填详情与本轮文本合并，
    // 并抑制澄清后的选择卡（表单只填一次）。
    const previousState =
      await this.conversationService.getInteractionState(conversationId);
    const supplementing = this.interaction.isAwaitingSupplement(previousState);
    const analysisInput =
      supplementing && previousState
        ? this.interaction.buildSupplementInput(previousState, input)
        : input;

    // ① SSE 必需的响应头。参数含义与 SseController 相同：
    //    no-transform / X-Accel-Buffering 都是为了阻止代理缓冲，保证「逐 token」真的逐 token。
    response.setHeader('Content-Type', 'text/event-stream');
    response.setHeader('Cache-Control', 'no-cache, no-transform');
    response.setHeader('Connection', 'keep-alive');
    response.setHeader('X-Accel-Buffering', 'no');
    response.flushHeaders();

    // ② 客户端中途关闭（刷新、切页、断网）时不再写 socket。
    //    注意：这里只停止推送，不取消正在执行的分析——否则消息表会留下「用户说了但没回复」的半轮数据。
    let clientClosed = false;
    request.on('close', () => {
      clientClosed = true;
    });

    const send = (event: string, data: unknown): void => {
      writeSseEvent(response, event, data, () => clientClosed);
    };

    try {
      const result = await this.advancedAnalysis.analyze(
        userId,
        conversationId,
        analysisInput,
        {
          stream: {
            onToken: (chunk) => send('token', { content: chunk }),
          },
          onStep: (step) => send('step', step),
          suppressClarificationComponents: supplementing,
        },
      );

      // 与 /chat 保持同样的收尾顺序：先落交互状态，再通知前端「本轮结束」。
      await this.interaction.syncInteractionState(
        conversationId,
        result,
        previousState,
      );
      send('done', result);
    } catch (error) {
      this.logger.error(
        `流式聊天失败：conversation=${conversationId}，${toErrorMessage(error)}`,
      );
      // 响应头已经发出，不能再抛异常让 Nest 改写状态码；用 error 事件把原因交给前端。
      // 载荷与全局错误体对齐：前端按 code 分支，requestId 用于和服务端日志对齐。
      send('error', {
        code: 'CHAT_STREAM_FAILED',
        message: toErrorMessage(error),
        retryable: true,
        requestId: currentRequestId() ?? null,
      });
    } finally {
      if (!response.writableEnded) {
        response.end();
      }
    }
  }

  /**
   * POST /api/conversations/:id/action
   * 回传用户在会话内 UI 组件上的操作，推进交互流程，返回该会话最新的消息列表。
   *
   * 与 /chat 的分工：/chat 是「用户说话」，/action 是「用户操作组件」。
   * 二者都先做归属校验；action 的 payload 属不可信输入，先过 schema 再进状态机。
   */
  @Post(':id/action')
  async action(
    @CurrentUser() userId: string,
    @Param('id') conversationId: string,
    @Body() body: { action?: unknown },
  ) {
    await this.conversationService.findById(conversationId, userId);

    const parsed = uiActionSchema.safeParse(body?.action);
    if (!parsed.success) {
      // 结构非法（缺字段、type 拼错）直接 400，避免脏数据污染会话状态。
      throw new BadRequestException(`非法的 UI 操作：${parsed.error.message}`);
    }

    return this.interaction.handleAction(userId, conversationId, parsed.data);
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

/**
 * 写一个标准 SSE 帧。
 *
 * 帧格式固定为「event + 单行 data + 空行」：
 *   event: token\n
 *   data: {"content":"..."}\n
 *   \n
 * JSON.stringify 会把换行转义成 \n，因此 data 永远是单行——
 * 前端可以安全地按 \n\n 切帧，不必处理多行 data 的拼接。
 *
 * 三道防线（客户端已断开 / 响应已结束 / socket 已销毁）缺一不可：
 * SSE 是长连接，用户切页后继续 write 可能抛 EPIPE，把整个请求处理打挂。
 */
function writeSseEvent(
  response: Response,
  event: string,
  data: unknown,
  isClosed: () => boolean,
): void {
  if (isClosed() || response.writableEnded || response.destroyed) {
    return;
  }

  response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

/** 把未知异常转成可读文案；Error 之外的值（throw 'x'）也要能安全返回。 */
function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
