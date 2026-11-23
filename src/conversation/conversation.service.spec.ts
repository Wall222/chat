import { describe, expect, it, vi } from 'vitest';
import { ConversationService } from './conversation.service.js';

describe('ConversationService 交互状态', () => {
  it('读取未设置的状态返回 null', async () => {
    const prisma = {
      conversation: {
        findUnique: vi.fn().mockResolvedValue({ interactionState: null }),
      },
    };
    const service = new ConversationService(prisma as never);

    await expect(service.getInteractionState('c1')).resolves.toBeNull();
  });

  it('会话不存在时读取状态也返回 null', async () => {
    const prisma = {
      conversation: { findUnique: vi.fn().mockResolvedValue(null) },
    };
    const service = new ConversationService(prisma as never);

    await expect(service.getInteractionState('missing')).resolves.toBeNull();
  });

  it('读取已有状态返回其对象', async () => {
    const state = { stage: 'collecting_details', requirementType: 'feature' };
    const prisma = {
      conversation: {
        findUnique: vi.fn().mockResolvedValue({ interactionState: state }),
      },
    };
    const service = new ConversationService(prisma as never);

    await expect(service.getInteractionState('c1')).resolves.toEqual(state);
  });

  it('设置 null 时写入数据库 NULL（Prisma.DbNull 而非 JSON null）', async () => {
    const update = vi.fn().mockResolvedValue({});
    const service = new ConversationService({
      conversation: { update },
    } as never);

    await service.setInteractionState('c1', null);

    expect(update).toHaveBeenCalledTimes(1);
    const arg = update.mock.calls[0][0];
    expect(arg.where).toEqual({ id: 'c1' });
    // DbNull 是一个哨兵对象，因此断言「不是普通 null」即可区分两种写法。
    expect(arg.data.interactionState).not.toBeNull();
  });

  it('设置对象时原样写入', async () => {
    const update = vi.fn().mockResolvedValue({});
    const service = new ConversationService({
      conversation: { update },
    } as never);

    const state = { stage: 'confirming' as const };
    await service.setInteractionState('c1', state);

    const arg = update.mock.calls[0][0];
    expect(arg.data.interactionState).toEqual(state);
  });
});
