import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import type { Response } from 'express';
import type { Prisma } from '../generated/prisma/client.js';
import type { TaskStatus } from '../generated/prisma/enums.js';
import { PrismaService } from '../prisma/prisma.service.js';

/**
 * 一次任务状态变化的描述。
 *
 * 为什么把「任务」抽象成 taskType + taskId 两个字段，而不是直接绑死文档？
 * 因为任务事件表要能承载多种异步任务（文档摄取、未来的批量分析、报表导出……）。
 * taskType 说明「是哪类任务」，taskId 说明「该类任务的哪一个实例」，
 * 二者组合才能唯一定位一个任务；而 SseService 只依赖这个抽象，
 * 不需要认识任何具体业务，将来新增任务类型时它一行都不用改。
 */
export interface TaskEventInput {
  taskType: string;
  taskId: string;
  status: TaskStatus;
  /** 供人阅读的摘要或错误原因。 */
  message?: string;
  /** 结构化补充数据（如 chunkCount），前端可据此渲染进度/重试。 */
  metadata?: Record<string, unknown>;
}

/** 任务事件的保留天数：超过则由定时任务物理删除。 */
const TASK_EVENT_RETENTION_DAYS = 30;

/** SSE 命名事件名。前端用 addEventListener('task', ...) 接收。 */
const SSE_EVENT_NAME = 'task';

/** 一天的毫秒数，用于换算保留期。 */
const MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * SseService —— 任务事件的「持久化 + 实时推送」中枢。
 *
 * 为什么同时要「落库」和「推送」两件事？
 *   - 落库（task_events）：事件是**事实来源**。用户关掉页面、刷新、换设备后，
 *     仍要能在「任务历史」里看到结果，所以必须先写库；
 *   - 推送（SSE）：只是**实时通道**，让在线页面不用轮询就能立刻收到变化。
 *   两者的关系是「库是正文，推送是快递」——快递可以丢，正文不能丢。
 *
 * 连接模型：Map<userId, Set<Response>>。
 *   - 一个用户可能同时开多个 Tab，每个 Tab 都是一条独立的 SSE 长连接，
 *     所以 value 用 Set 而不是单个 Response；
 *   - key 用 userId（而不是连接 id），因为推送时的语义是「发给这个用户的全部在线页面」，
 *     按 userId 直接定位，无需再遍历过滤。
 */
@Injectable()
export class SseService {
  private readonly logger = new Logger(SseService.name);

  /** userId → 该用户当前全部在线连接（多 Tab 共用）。 */
  private readonly connections = new Map<string, Set<Response>>();

  constructor(private readonly prisma: PrismaService) {}

  /** 注册一条新连接（用户建立 SSE 时调用）。 */
  addConnection(userId: string, res: Response): void {
    let sockets = this.connections.get(userId);

    if (!sockets) {
      // 该用户的第一条连接：先建 Set 再挂进 Map。
      sockets = new Set<Response>();
      this.connections.set(userId, sockets);
    }

    sockets.add(res);
    this.logger.debug(
      `SSE 连接已注册：user=${userId}，当前连接数=${sockets.size}`,
    );
  }

  /**
   * 注销一条连接（连接关闭时调用）。
   *
   * 注意「Set 空了要把 key 一起删」：如果只 delete 里面的 Response 而留下空 Set，
   * Map 会随着「曾经连接过的用户」不断增长——这是一个典型的慢速内存泄漏。
   */
  removeConnection(userId: string, res: Response): void {
    const sockets = this.connections.get(userId);

    if (!sockets) {
      return;
    }

    sockets.delete(res);

    if (sockets.size === 0) {
      this.connections.delete(userId);
    }
  }

  /**
   * 发送一次任务事件：**先持久化，再实时推送**。
   *
   * 这个顺序不能反，理由见类注释：库是事实来源，若先推送再写库，
   * 一旦写库失败，用户会看到一条「历史里查不到」的幽灵通知。
   *
   * 异常策略：本方法**永不抛错**。它是通知通道，不应该因为一次推送失败
   * 就把调用方（例如文档摄取后台任务）带崩——可靠性由调用方的业务状态兜底。
   *   - 写库失败：记 error 并直接返回（不推送），保证「客户端看到的」与「历史里存的」一致；
   *   - 单个连接推送失败：只移除那一条连接，不影响同一用户的其它 Tab。
   */
  async emit(userId: string, event: TaskEventInput): Promise<void> {
    // ① 持久化。metadata 为 undefined 时整个字段都不传，让数据库落 NULL，
    //    而不是传一个 JSON null——二者在后续查询/统计里语义不同。
    let record;
    try {
      record = await this.prisma.taskEvent.create({
        data: {
          userId,
          taskType: event.taskType,
          taskId: event.taskId,
          status: event.status,
          message: event.message ?? null,
          ...(event.metadata === undefined
            ? {}
            : { metadata: event.metadata as Prisma.InputJsonValue }),
        },
      });
    } catch (error) {
      this.logger.error(
        `任务事件持久化失败，已跳过推送：${describeError(error)}`,
      );
      return;
    }

    // ② 实时推送。没有在线连接时「只落库、不发送」是正常情况（用户没开页面）。
    const sockets = this.connections.get(userId);

    if (!sockets || sockets.size === 0) {
      return;
    }

    const frame = formatFrame(record);

    // 直接遍历 Set 即可：JS 的 Set 迭代器允许在遍历中删除「当前这个元素」，
    // 而推送失败时我们删除的正是当前 res，因此不会漏发、也不会重复。
    for (const res of sockets) {
      try {
        res.write(frame);
      } catch (error) {
        this.logger.warn(`SSE 推送失败，移除该连接：${describeError(error)}`);
        this.removeConnection(userId, res);
      }
    }
  }

  /**
   * 定期清理「僵尸连接」。
   *
   * 为什么已经有 req 的 'close' 事件清理了，还要再扫一遍？
   * 'close' 依赖运行时把事件准时送达；进程被 kill -9、TCP 半开、
   * 中间设备悄悄断开等情况都可能让 close 丢失。定时扫描是**兜底**：
   * 只要 socket 已被标记结束（writableEnded）或销毁（destroyed），就回收掉。
   */
  @Cron(CronExpression.EVERY_10_MINUTES)
  pruneDisconnectedConnections(): void {
    // Map / Set 的迭代器都支持「遍历中删除当前元素」，
    // 因此可以边遍历边回收，无需先复制一份快照。
    for (const [userId, sockets] of this.connections) {
      for (const res of sockets) {
        if (res.writableEnded || res.destroyed) {
          this.removeConnection(userId, res);
          this.logger.debug(`已回收僵尸 SSE 连接：user=${userId}`);
        }
      }
    }
  }

  /**
   * 每天凌晨清理 30 天前的历史事件。
   *
   * 为什么必须清理？task_events 是高写入表（每次任务状态变化一行），
   * 不做保留策略的话会无限增长，拖慢 history 分页查询、白占磁盘。
   * 30 天是「足够用户回溯、又不至于膨胀」的折中，属可配置的运营参数。
   */
  @Cron(CronExpression.EVERY_DAY_AT_3AM)
  async purgeExpiredEvents(): Promise<void> {
    const cutoff = new Date(
      Date.now() - TASK_EVENT_RETENTION_DAYS * MS_PER_DAY,
    );

    try {
      const { count } = await this.prisma.taskEvent.deleteMany({
        where: { createdAt: { lt: cutoff } },
      });

      if (count > 0) {
        this.logger.log(
          `已清理 ${count} 条 ${TASK_EVENT_RETENTION_DAYS} 天前的任务事件`,
        );
      }
    } catch (error) {
      // 清理是后台维护动作，失败只记录，不影响服务运行，等下一轮再试。
      this.logger.error(`清理过期任务事件失败：${describeError(error)}`);
    }
  }
}

/**
 * 把一条事件记录编码成 SSE 帧。
 *
 * SSE 的帧格式固定为「若干 `字段: 值` 行 + 一个空行结尾」：
 *   event: task          ← 事件名，前端 addEventListener('task') 据此分发
 *   data: {...}          ← 负载，序列化成 JSON（Date 会被自动转成 ISO 字符串）
 *   （空行）              ← 空行才是「这一帧结束」的信号，缺了它前端不会触发事件
 */
function formatFrame(record: unknown): string {
  return `event: ${SSE_EVENT_NAME}\ndata: ${JSON.stringify(record)}\n\n`;
}

/** 统一把未知异常转成可读字符串，避免日志里出现 [object Object]。 */
function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
