import { describe, expect, it, vi } from 'vitest';
import { BadRequestException } from '@nestjs/common';
import { ConversationInteractionService } from './conversation-interaction.service.js';

/** 构造依赖替身；可通过 overrides 覆盖单个依赖以模拟边界场景。 */
function create(overrides?: Record<string, unknown>) {
  const deps = {
    conversationService: {
      getInteractionState: vi.fn().mockResolvedValue({ stage: 'idle' }),
      setInteractionState: vi.fn().mockResolvedValue(undefined),
    },
    messageService: {
      addMessage: vi.fn().mockResolvedValue({ id: 'm-x' }),
      getHistory: vi.fn().mockResolvedValue([]),
    },
    uiFlow: {
      initialState: vi.fn().mockReturnValue({ stage: 'idle' }),
      advance: vi.fn().mockReturnValue({
        state: { stage: 'collecting_details' },
        response: {
          message: 'ok',
          components: [{ type: 'text', content: 'x' }],
        },
      }),
    },
    advancedAnalysis: { analyze: vi.fn().mockResolvedValue({}) },
    ...(overrides ?? {}),
  };

  const service = new ConversationInteractionService(
    deps.conversationService as never,
    deps.messageService as never,
    deps.uiFlow as never,
    deps.advancedAnalysis as never,
  );

  return { service, deps };
}

describe('ConversationInteractionService', () => {
  it('无进行中流程时提交 action 抛 400', async () => {
    const { service } = create({
      conversationService: {
        getInteractionState: vi.fn().mockResolvedValue(null),
        setInteractionState: vi.fn(),
      },
    });

    await expect(
      service.handleAction('u1', 'c1', { type: 'text', message: 'hi' }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('推进未完成时写入用户操作消息 + 带组件的 assistant 消息，并保存新状态', async () => {
    const { service, deps } = create();

    await service.handleAction('u1', 'c1', {
      type: 'selection',
      componentId: 'requirement-type',
      values: ['feature'],
    });

    expect(deps.messageService.addMessage).toHaveBeenCalledTimes(2);
    expect(deps.conversationService.setInteractionState).toHaveBeenCalledWith(
      'c1',
      { stage: 'collecting_details' },
    );
    expect(deps.advancedAnalysis.analyze).not.toHaveBeenCalled();
  });

  it('确认完成时清空状态并交回 analyze', async () => {
    const { service, deps } = create({
      uiFlow: {
        advance: vi.fn().mockReturnValue({
          state: {
            stage: 'completed',
            requirementTypeLabel: '新功能需求',
            details: { title: 'X' },
          },
          response: { message: '已提交', components: [] },
        }),
      },
    });

    await service.handleAction('u1', 'c1', {
      type: 'confirmation',
      componentId: 'submit-analysis',
      confirmed: true,
    });

    expect(deps.conversationService.setInteractionState).toHaveBeenCalledWith(
      'c1',
      null,
    );
    expect(deps.advancedAnalysis.analyze).toHaveBeenCalledTimes(1);
    // 交回分析的是「拼装后的收集信息」，而非原始点击
    const input = deps.advancedAnalysis.analyze.mock.calls[0][2] as string;
    expect(input).toContain('新功能需求');
    expect(input).toContain('X');
  });

  it('取消（confirmed=false）不触发 analyze，状态回到非完成', async () => {
    const { service, deps } = create({
      uiFlow: {
        advance: vi.fn().mockReturnValue({
          state: { stage: 'collecting_details' },
          response: { message: '已取消', components: [] },
        }),
      },
    });

    await service.handleAction('u1', 'c1', {
      type: 'confirmation',
      componentId: 'submit-analysis',
      confirmed: false,
    });

    expect(deps.advancedAnalysis.analyze).not.toHaveBeenCalled();
    expect(deps.conversationService.setInteractionState).toHaveBeenCalledWith(
      'c1',
      { stage: 'collecting_details' },
    );
  });

  it('syncInteractionState：需要澄清时初始化为 idle', async () => {
    const { service, deps } = create();

    await service.syncInteractionState('c1', {
      status: 'need_clarification',
    } as never);

    expect(deps.conversationService.setInteractionState).toHaveBeenCalledWith(
      'c1',
      { stage: 'idle' },
    );
  });

  it('syncInteractionState：非澄清结果清除残留流程状态', async () => {
    const { service, deps } = create();

    await service.syncInteractionState('c1', { status: 'completed' } as never);

    expect(deps.conversationService.setInteractionState).toHaveBeenCalledWith(
      'c1',
      null,
    );
  });

  it('advance 抛错（阶段与操作不匹配）时转成 400', async () => {
    const { service } = create({
      uiFlow: {
        initialState: vi.fn(),
        advance: vi.fn().mockImplementation(() => {
          throw new Error('操作类型 confirmation 与当前阶段 idle 不匹配');
        }),
      },
    });

    await expect(
      service.handleAction('u1', 'c1', {
        type: 'confirmation',
        componentId: 'submit-analysis',
        confirmed: true,
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('完成回填分析若再次需要澄清，重新初始化状态（避免新卡片点不动）', async () => {
    const { service, deps } = create({
      uiFlow: {
        initialState: vi.fn().mockReturnValue({ stage: 'idle' }),
        advance: vi.fn().mockReturnValue({
          state: { stage: 'completed' },
          response: { message: '已提交', components: [] },
        }),
      },
      advancedAnalysis: {
        analyze: vi.fn().mockResolvedValue({ status: 'need_clarification' }),
      },
    });

    await service.handleAction('u1', 'c1', {
      type: 'confirmation',
      componentId: 'submit-analysis',
      confirmed: true,
    });

    expect(deps.conversationService.setInteractionState).toHaveBeenCalledWith(
      'c1',
      { stage: 'idle' },
    );
  });
});
