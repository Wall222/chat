import { Body, Controller, Delete, Get, Param, Post } from '@nestjs/common';
import {
  RunnableMemoryService,
  type MemoryMode,
} from './runnable-memory.service.js';

/**
 * 记忆（多轮对话）路由。
 *
 * 与 LlmController 的无状态接口区别：这里的每个请求都携带 sessionId，
 * 服务端据此把消息写入/读取对应的会话历史，因此同样的输入在不同轮次会得到
 * 「结合上下文」的回答，而不是彼此独立的回答。
 */
@Controller('api/memory')
export class MemoryController {
  constructor(private readonly memoryService: RunnableMemoryService) {}

  /**
   * POST /api/memory/chat
   * 发送一轮对话：{ sessionId, input }，返回本轮助手回复。
   *
   * mode 可选：'trimmed'（默认，发送前按 token 裁剪历史）或 'full'（发送完整历史）。
   */
  @Post('chat')
  async chat(
    @Body() body: { sessionId: string; input: string; mode?: MemoryMode },
  ) {
    const reply = await this.memoryService.chat(
      body.sessionId,
      body.input,
      body.mode,
    );

    return { sessionId: body.sessionId, reply };
  }

  /**
   * GET /api/memory/history/:sessionId
   * 查看某个会话当前记住的全部消息（按时间顺序）。
   */
  @Get('history/:sessionId')
  async history(@Param('sessionId') sessionId: string) {
    const messages = await this.memoryService.getHistory(sessionId);

    return { sessionId, messages };
  }

  /**
   * DELETE /api/memory/history/:sessionId
   * 清除某个会话的记忆，相当于「开始一段新对话」。
   */
  @Delete('history/:sessionId')
  async clear(@Param('sessionId') sessionId: string) {
    await this.memoryService.clearSession(sessionId);

    return { sessionId, cleared: true };
  }
}
