import { describe, expect, it, vi } from 'vitest';
import type { ChatOpenAI } from '@langchain/openai';
import { UIChatController } from './ui-chat.controller.js';
import { UIFlowService } from './ui-flow.service.js';
import { UIResponseService } from './ui-response.service.js';
import { aiUIResponseSchema } from './ui-schemas.js';
import type { AIUIResponse } from './ui-types.js';

/** 构造一次「选择类型 → 填写详情」的前置状态，供确认类用例复用。 */
function reachConfirmingStage(service: UIFlowService, sessionId: string) {
  service.handleAction(sessionId, {
    type: 'selection',
    componentId: 'requirement-type',
    values: ['feature'],
  });

  return service.handleAction(sessionId, {
    type: 'form',
    componentId: 'requirement-details',
    values: {
      title: '支持手机号登录',
      priority: 'P1',
      expectedDate: '2024-04-01',
      description: '用户注册后可用手机号登录',
      estimatedUsers: 10000,
    },
  });
}

describe('UIResponseService', () => {
  it('用 aiUIResponseSchema 约束模型，并把已解析结果透传出来', async () => {
    const response: AIUIResponse = {
      message: '请选择需求类型',
      components: [
        {
          type: 'selection',
          id: 'requirement-type',
          title: '请选择需求类型',
          multiple: false,
          options: [{ value: 'feature', label: '新功能需求' }],
        },
      ],
    };
    const invoke = vi.fn().mockResolvedValue(response);
    const withStructuredOutput = vi.fn().mockReturnValue({ invoke });
    const service = new UIResponseService({
      withStructuredOutput,
    } as unknown as ChatOpenAI);

    await expect(
      service.generateUIResponse('我要提一个新需求'),
    ).resolves.toEqual(response);

    // 关键断言：约束用的就是统一 schema，且显式指定 functionCalling
    //（DeepSeek 不支持 json_schema，默认启发式会误判并返回 400）。
    expect(withStructuredOutput).toHaveBeenCalledWith(aiUIResponseSchema, {
      method: 'functionCalling',
    });
    expect(invoke).toHaveBeenCalledTimes(1);
  });
});

describe('UIFlowService', () => {
  it('选择需求类型后返回表单与进度条', () => {
    const service = new UIFlowService();

    const result = service.handleAction('s1', {
      type: 'selection',
      componentId: 'requirement-type',
      values: ['feature'],
    });

    expect(result.components.map((item) => item.type)).toEqual([
      'steps',
      'form',
    ]);
  });

  it('提交需求详情后返回 confirmation + steps（对应验收：提交需求分析）', () => {
    const service = new UIFlowService();

    const result = reachConfirmingStage(service, 's1');

    expect(result.components.map((item) => item.type)).toEqual([
      'confirmation',
      'steps',
    ]);
  });

  it('确认提交后流程推进到「需求分析」步骤', () => {
    const service = new UIFlowService();
    reachConfirmingStage(service, 's1');

    const result = service.handleAction('s1', {
      type: 'confirmation',
      componentId: 'submit-analysis',
      confirmed: true,
    });

    const steps = result.components.find((item) => item.type === 'steps');
    expect(steps).toMatchObject({
      type: 'steps',
      current: 1,
    });
  });

  it('取消提交后回到收集详情阶段', () => {
    const service = new UIFlowService();
    reachConfirmingStage(service, 's1');

    const result = service.handleAction('s1', {
      type: 'confirmation',
      componentId: 'submit-analysis',
      confirmed: false,
    });

    expect(result.components.map((item) => item.type)).toEqual([
      'steps',
      'form',
    ]);
  });
});

describe('UIChatController', () => {
  it('chat 路由把输入与会话上下文交给 UIResponseService', async () => {
    const response: AIUIResponse = {
      message: '请选择需求类型',
      components: [],
    };
    const generateUIResponse = vi.fn().mockResolvedValue(response);
    const controller = new UIChatController(
      { generateUIResponse } as unknown as UIResponseService,
      {} as UIFlowService,
    );

    await expect(
      controller.chat({ sessionId: 's1', input: '我要提一个新需求' }),
    ).resolves.toEqual(response);
    expect(generateUIResponse).toHaveBeenCalledWith('我要提一个新需求', [], {
      sessionId: 's1',
    });
  });

  it('action 路由校验入参后委托 UIFlowService', () => {
    const response: AIUIResponse = { message: '已提交', components: [] };
    const handleAction = vi.fn().mockReturnValue(response);
    const controller = new UIChatController(
      {} as UIResponseService,
      {
        handleAction,
      } as unknown as UIFlowService,
    );

    const action = {
      type: 'confirmation' as const,
      componentId: 'submit-analysis',
      confirmed: true,
    };

    expect(controller.action({ sessionId: 's1', action })).toEqual(response);
    expect(handleAction).toHaveBeenCalledWith('s1', action);
  });

  it('action 路由拒绝非法的操作结构', () => {
    const controller = new UIChatController(
      {} as UIResponseService,
      { handleAction: vi.fn() } as unknown as UIFlowService,
    );

    expect(() =>
      controller.action({ sessionId: 's1', action: { type: 'unknown' } }),
    ).toThrow();
  });
});
