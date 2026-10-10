import type { Response } from 'express';
import { describe, expect, it, vi } from 'vitest';
import type { PrismaService } from '../prisma/prisma.service.js';
import { SseService, type TaskEventInput } from './sse.service.js';

/** 一份典型的事件记录（create 的返回值），用于断言推送帧内容。 */
const record = {
  id: 'event-1',
  userId: 'user-1',
  taskType: 'document_ingest',
  taskId: 'doc-1',
  status: 'done',
  message: '处理完成',
  metadata: null,
  createdAt: new Date('2026-01-01T00:00:00.000Z'),
  readAt: null,
};

/** 一次「处理完成」事件的标准入参。 */
const event: TaskEventInput = {
  taskType: 'document_ingest',
  taskId: 'doc-1',
  status: 'done',
  message: '处理完成',
};

/** 假的 SSE socket，只关心 write 调用与两个「是否已结束」的标记。 */
interface MockSocket {
  write: ReturnType<typeof vi.fn>;
  writableEnded: boolean;
  destroyed: boolean;
}

function createSocket(): MockSocket {
  return { write: vi.fn(), writableEnded: false, destroyed: false };
}

/** 用一个连接该 socket：把 MockSocket 冒充成 express Response。 */
function connect(
  service: SseService,
  userId: string,
  socket: MockSocket,
): void {
  service.addConnection(userId, socket as unknown as Response);
}

/** PrismaService 的最小替身：只用到 taskEvent.create / deleteMany。 */
function createService() {
  const create = vi.fn();
  const deleteMany = vi.fn();
  const prisma = {
    taskEvent: { create, deleteMany },
  } as unknown as PrismaService;

  return { service: new SseService(prisma), create, deleteMany };
}

describe('SseService', () => {
  it('先持久化再推送，并广播到同一用户的全部连接', async () => {
    const { service, create } = createService();
    create.mockResolvedValue(record);

    const first = createSocket();
    const second = createSocket();
    connect(service, 'user-1', first);
    connect(service, 'user-1', second);

    await service.emit('user-1', event);

    expect(create).toHaveBeenCalledTimes(1);
    expect(first.write).toHaveBeenCalledTimes(1);
    expect(second.write).toHaveBeenCalledTimes(1);

    // 「先落库、后推送」的顺序：写库的调用序必须早于任何一次 write。
    expect(create.mock.invocationCallOrder[0]).toBeLessThan(
      first.write.mock.invocationCallOrder[0],
    );

    // 帧格式：命名事件 task + 一行 data + 结尾空行。
    expect(first.write).toHaveBeenCalledWith(
      `event: task\ndata: ${JSON.stringify(record)}\n\n`,
    );
  });

  it('不把事件推送给其他用户', async () => {
    const { service, create } = createService();
    create.mockResolvedValue(record);

    const mine = createSocket();
    const others = createSocket();
    connect(service, 'user-1', mine);
    connect(service, 'user-2', others);

    await service.emit('user-1', event);

    expect(mine.write).toHaveBeenCalledTimes(1);
    expect(others.write).not.toHaveBeenCalled();
  });

  it('用户没有在线连接时只落库、不推送', async () => {
    const { service, create } = createService();
    create.mockResolvedValue(record);

    await expect(service.emit('user-1', event)).resolves.toBeUndefined();

    expect(create).toHaveBeenCalledTimes(1);
  });

  it('写库失败时不推送，且不向外抛错', async () => {
    const { service, create } = createService();
    create.mockRejectedValue(new Error('database down'));

    const socket = createSocket();
    connect(service, 'user-1', socket);

    // emit 是通知通道：即便写库失败也不能让调用方（后台摄取任务）崩掉。
    await expect(service.emit('user-1', event)).resolves.toBeUndefined();

    expect(socket.write).not.toHaveBeenCalled();
  });

  it('单个连接写入失败时剔除该连接，不影响其它连接', async () => {
    const { service, create } = createService();
    create.mockResolvedValue(record);

    const broken = createSocket();
    broken.write.mockImplementation(() => {
      throw new Error('socket closed');
    });
    const healthy = createSocket();
    connect(service, 'user-1', broken);
    connect(service, 'user-1', healthy);

    await service.emit('user-1', event);

    // 健康连接正常收到；坏连接已被摘除。
    expect(healthy.write).toHaveBeenCalledTimes(1);

    broken.write.mockClear();
    await service.emit('user-1', event);

    expect(broken.write).not.toHaveBeenCalled();
    expect(healthy.write).toHaveBeenCalledTimes(2);
  });

  it('removeConnection 之后不再收到推送，且重复移除不报错', async () => {
    const { service, create } = createService();
    create.mockResolvedValue(record);

    const socket = createSocket();
    connect(service, 'user-1', socket);
    service.removeConnection('user-1', socket);

    await service.emit('user-1', event);

    expect(socket.write).not.toHaveBeenCalled();
    expect(() => service.removeConnection('user-1', socket)).not.toThrow();
  });

  it('定时清理会回收已结束的僵尸连接', async () => {
    const { service, create } = createService();
    create.mockResolvedValue(record);

    const dead = createSocket();
    dead.writableEnded = true;
    const alive = createSocket();
    connect(service, 'user-1', dead);
    connect(service, 'user-1', alive);

    service.pruneDisconnectedConnections();

    await service.emit('user-1', event);

    expect(dead.write).not.toHaveBeenCalled();
    expect(alive.write).toHaveBeenCalledTimes(1);
  });

  it('清理 30 天前的任务事件，cutoff 取当前时间往前 30 天', async () => {
    const { service, deleteMany } = createService();
    deleteMany.mockResolvedValue({ count: 3 });

    const before = Date.now();
    await service.purgeExpiredEvents();
    const after = Date.now();

    expect(deleteMany).toHaveBeenCalledTimes(1);

    const [args] = deleteMany.mock.calls[0] as [
      { where: { createdAt: { lt: Date } } },
    ];
    const thirtyDaysMs = 30 * 24 * 60 * 60 * 1000;
    const cutoff = args.where.createdAt.lt.getTime();

    // cutoff 应落在「调用前 - 30 天」与「调用后 - 30 天」之间，容忍执行耗时。
    expect(cutoff).toBeGreaterThanOrEqual(before - thirtyDaysMs);
    expect(cutoff).toBeLessThanOrEqual(after - thirtyDaysMs);
  });
});
