import {
  Controller,
  Get,
  NotFoundException,
  Param,
  Patch,
  Query,
  UseGuards,
} from '@nestjs/common';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { JwtAuthGuard } from '../auth/jwt-auth.guard.js';
import { PrismaService } from '../prisma/prisma.service.js';

/** 未指定 pageSize 时的默认每页条数。 */
const DEFAULT_PAGE_SIZE = 20;

/**
 * pageSize 上限。与 SearchService 的 topK 同理：pageSize 来自查询串（不可信输入），
 * 不限上限的话 `?pageSize=100000` 会让数据库一次性吐出全表，既是资源放大攻击面，
 * 也会拖慢响应。这里用「廉价的上限」做自我保护。
 */
const MAX_PAGE_SIZE = 100;

/**
 * TaskEventController —— 任务历史的读取与已读标记（SSE 的「补充通道」）。
 *
 * 与 SseService 的分工：
 *   - SSE 负责「在线时的实时性」；
 *   - 本控制器负责「离线后的可回溯性」——页面刷新/重开后，靠它把错过的事件补齐。
 *   二者共用同一张 task_events 表，因此永远一致。
 *
 * 这里的 :taskId 语义是**业务任务 id**（例如 documentId），而不是事件行 id：
 * 一个任务会经历 processing → done/error 多条事件，接口以「任务」为单位聚合它们。
 */
@Controller('api/tasks')
@UseGuards(JwtAuthGuard)
export class TaskEventController {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * GET /api/tasks/history —— 分页查询当前用户的任务历史（最近在前）。
   *
   * 路由注意：本方法必须声明在 `@Get(':taskId')` **之前**。
   * Nest 按声明顺序匹配路由，若反过来的话，请求 /history 会先命中
   * `:taskId` 而把 "history" 当成一个任务 id，导致 404。
   */
  @Get('history')
  async history(
    @CurrentUser() userId: string,
    @Query('page') page?: string,
    @Query('pageSize') pageSize?: string,
  ) {
    const normalizedPage = normalizePositiveInt(page, 1);
    const normalizedSize = Math.min(
      normalizePositiveInt(pageSize, DEFAULT_PAGE_SIZE),
      MAX_PAGE_SIZE,
    );

    const where = { userId };

    // 用事务把「取当前页」和「统计总数」绑成一次往返：
    // 否则两条查询之间若有新事件写入，total 与 items 可能对不上。
    const [items, total] = await this.prisma.$transaction([
      this.prisma.taskEvent.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        // 页码从 1 开始，换算成 SQL 的 OFFSET 需要减 1 再乘每页条数。
        skip: (normalizedPage - 1) * normalizedSize,
        take: normalizedSize,
      }),
      this.prisma.taskEvent.count({ where }),
    ]);

    return {
      items,
      total,
      page: normalizedPage,
      pageSize: normalizedSize,
    };
  }

  /**
   * GET /api/tasks/:taskId —— 某个任务的完整事件序列（按时间正序）。
   *
   * 正序（processing → done）而不是倒序：调用方通常想「回放」这个任务是怎么一步步走完的。
   * userId 参与过滤，保证只能看到自己的任务；查不到时返回 404 而不是空数组，
   * 便于前端区分「任务不存在」与「任务存在但暂时没有事件」。
   */
  @Get(':taskId')
  async detail(@CurrentUser() userId: string, @Param('taskId') taskId: string) {
    const events = await this.prisma.taskEvent.findMany({
      where: { userId, taskId },
      orderBy: { createdAt: 'asc' },
    });

    if (events.length === 0) {
      throw new NotFoundException(`任务 ${taskId} 不存在`);
    }

    return events;
  }

  /**
   * PATCH /api/tasks/:taskId/read —— 把该任务下所有未读事件标记为已读。
   *
   * 为什么按任务批量标记而不按单条事件？
   * 前端展示的未读角标通常以「任务」为粒度（一个任务处理完了 = 一条待处理提醒），
   * 用户点开该任务即视为全部读完，批量 updateMany 一次搞定，无需记每条事件 id。
   *
   * 用 updateMany + `readAt: null` 过滤，天然幂等：重复调用不会反复刷新已读时间。
   */
  @Patch(':taskId/read')
  async markRead(
    @CurrentUser() userId: string,
    @Param('taskId') taskId: string,
  ) {
    // 先确认任务存在且属于当前用户：
    // 否则对一个不存在的 taskId 也会返回 { updated: 0 }，调用方无法区分
    // 「本就没有未读」和「这个任务根本不存在」，容易埋下联调困扰。
    const exists = await this.prisma.taskEvent.findFirst({
      where: { userId, taskId },
      select: { id: true },
    });

    if (!exists) {
      throw new NotFoundException(`任务 ${taskId} 不存在`);
    }

    const { count } = await this.prisma.taskEvent.updateMany({
      where: { userId, taskId, readAt: null },
      data: { readAt: new Date() },
    });

    return { taskId, updated: count };
  }
}

/**
 * 把查询串里的字符串收敛成合法正整数：非数字 / 小于 1（如 0、负数）→ 一律回退到默认值。
 *
 * 为什么不用 Nest 的 ParseIntPipe？因为它对非法输入会直接抛 400，
 * 而分页参数更常见的产品预期是「给了个乱七八糟的值就当没给、用默认值」，
 * 所以这里选择「宽松兜底」而不是「严格报错」。
 */
function normalizePositiveInt(
  value: string | undefined,
  fallback: number,
): number {
  if (value === undefined) {
    return fallback;
  }

  const parsed = Number.parseInt(value, 10);

  if (!Number.isFinite(parsed) || parsed < 1) {
    return fallback;
  }

  return parsed;
}
