import {
  Controller,
  Get,
  Logger,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { JwtAuthGuard } from '../auth/jwt-auth.guard.js';
import { SseService } from './sse.service.js';

/**
 * 心跳间隔。选 15 秒的原因：
 *   - 太短 → 无意义的空帧过多，浪费带宽与连接处理；
 *   - 太长 → 经过 Nginx / 云负载均衡时，空闲连接常被 60s 左右掐断。
 *   15s 既远小于常见代理超时，又足够廉价。
 */
const HEARTBEAT_INTERVAL_MS = 15_000;

/**
 * SseController —— 面向浏览器的任务事件实时通道。
 *
 * 为什么挂在 JwtAuthGuard 上？
 * SSE 长连接同样是「受保护资源」：不认证就无法确定 userId，
 * 也就无法只把事件推给正确的人。认证后 userId 一律取自 JWT，客户端无法伪造。
 *
 * 认证方式补充：浏览器原生 EventSource **不能自定义请求头**，
 * 因此本接口的 Token 允许通过 `?token=` 传递（见 JwtAuthGuard 的 query 兜底）。
 */
@Controller('api/sse')
@UseGuards(JwtAuthGuard)
export class SseController {
  private readonly logger = new Logger(SseController.name);

  constructor(private readonly sseService: SseService) {}

  /**
   * GET /api/sse/tasks —— 建立任务事件订阅（text/event-stream 长连接）。
   *
   * 这里用 `@Res()` 拿到原始 Express Response 手动接管，而不是让 Nest 序列化返回值：
   * SSE 是一条**永不结束**的流，Nest 默认的「方法返回即结束响应」模型不适用，
   * 所以我们要自己 setHeader、自己 write、自己等连接关闭。
   */
  @Get('tasks')
  subscribe(
    @CurrentUser() userId: string,
    @Req() request: Request,
    @Res() res: Response,
  ): void {
    // ① SSE 必需的响应头。
    res.setHeader('Content-Type', 'text/event-stream');
    // no-cache 禁止浏览器缓存；no-transform 禁止中间代理压缩/改写流内容。
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    // Nginx 默认会缓冲上游响应，导致事件被攒着一起发（实时性尽失），显式关掉。
    res.setHeader('X-Accel-Buffering', 'no');
    // flushHeaders 立刻把响应头发出去，让浏览器此时就进入「已连接」状态，
    // 而不是等第一个数据块；否则前端 onopen 会迟迟不触发。
    res.flushHeaders();

    // ② 先发一条注释行（以 ':' 开头）确认连接已建立。
    //    注释行不会被前端解析成事件，纯粹是心跳/握手信号。
    res.write(': connected\n\n');

    // ③ 注册到连接表，之后 emit 就能按 userId 找到这个 socket。
    this.sseService.addConnection(userId, res);

    // ④ 心跳保活：定期写注释行，防止空闲连接被代理或防火墙判定为死连接而断开。
    const heartbeat = setInterval(() => {
      // 兜底判断：如果连接已经结束，就别再往它写数据（写已关闭的 socket 可能抛错）。
      if (res.writableEnded || res.destroyed) {
        return;
      }

      res.write(': keep-alive\n\n');
    }, HEARTBEAT_INTERVAL_MS);

    // ⑤ 连接关闭时清理：停止心跳 + 从连接表摘除。
    //    这一步至关重要——不做的话 Map 里会永久残留已经断开的 Response，造成内存泄漏。
    request.on('close', () => {
      clearInterval(heartbeat);
      this.sseService.removeConnection(userId, res);
      this.logger.debug(`SSE 连接已关闭：user=${userId}`);
    });
  }
}
