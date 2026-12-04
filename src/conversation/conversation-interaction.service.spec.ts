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
      // 分析结束后的收尾回复；具体内容由 UIFlowService 单测覆盖，这里只关心被调用。
      afterAnalysisResponse: vi.fn().mockReturnValue({
        message: '分析已完成',
        components: [{ type: 'action_buttons', id: 'a', buttons: [] }],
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

  it('确认完成且分析成功后保留完成态并交回 analyze', async () => {
    const { service, deps } = create({
      uiFlow: {
        initialState: vi.fn(),
        advance: vi.fn().mockReturnValue({
          state: {
            stage: 'completed',
            requirementTypeLabel: '新功能需求',
            details: { title: 'X' },
          },
          response: { message: '已提交', components: [] },
        }),
        afterAnalysisResponse: vi.fn().mockReturnValue({
          message: '需求分析已完成',
          components: [{ type: 'action_buttons', id: 'a', buttons: [] }],
        }),
      },
      advancedAnalysis: {
        analyze: vi.fn().mockResolvedValue({ status: 'completed' }),
      },
    });

    await service.handleAction('u1', 'c1', {
      type: 'confirmation',
      componentId: 'submit-analysis',
      confirmed: true,
    });

    // 完成态必须保留：清空会让报告后的「查看列表 / 评审通过」变成 400。
    expect(deps.conversationService.setInteractionState).toHaveBeenCalledWith(
      'c1',
      expect.objectContaining({
        stage: 'completed',
        completedPhase: 'review',
      }),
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

  it('完成回填分析若再次需要澄清，切到纯文本补充而不是重新填表', async () => {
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
      expect.objectContaining({ stage: 'awaiting_supplement' }),
    );
  });

  it('纯文本补充模式下再次澄清：保持补充态，不重置为 idle', async () => {
    const { service, deps } = create();

    const previous = {
      stage: 'awaiting_supplement' as const,
      details: { title: 'X' },
    };
    await service.syncInteractionState(
      'c1',
      { status: 'need_clarification' } as never,
      previous,
    );

    expect(deps.conversationService.setInteractionState).toHaveBeenCalledWith(
      'c1',
      previous,
    );
  });

  it('纯文本补充模式下分析成功：推进到评审并追加后续动作消息', async () => {
    const { service, deps } = create();

    const previous = {
      stage: 'awaiting_supplement' as const,
      details: { title: 'X' },
    };
    await service.syncInteractionState(
      'c1',
      { status: 'completed' } as never,
      previous,
    );

    expect(deps.conversationService.setInteractionState).toHaveBeenCalledWith(
      'c1',
      expect.objectContaining({
        stage: 'completed',
        completedPhase: 'review',
      }),
    );
    // 报告之后追加一条带组件的完成消息，前端才会把按钮设为可交互。
    expect(deps.messageService.addMessage).toHaveBeenCalledWith(
      'c1',
      'ASSISTANT',
      '分析已完成',
      expect.anything(),
    );
  });
});
