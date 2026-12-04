import { describe, expect, it } from 'vitest';
import { UIFlowService, type UIFlowState } from './ui-flow.service.js';

/** 依次「选择类型 → 填写详情」，返回推进后的状态，供确认类用例复用。 */
function reachConfirmingStage(service: UIFlowService, from: UIFlowState) {
  const afterType = service.advance(from, {
    type: 'selection',
    componentId: 'requirement-type',
    values: ['feature'],
  });
  return service.advance(afterType.state, {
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

describe('UIFlowService（无状态）', () => {
  it('initialState 为 idle，startResponse 返回进度条 + 选择卡', () => {
    const service = new UIFlowService();

    expect(service.initialState()).toEqual({ stage: 'idle' });
    expect(service.startResponse().components.map((c) => c.type)).toEqual([
      'steps',
      'selection',
    ]);
  });

  it('选择需求类型后返回表单与进度条，并记录类型', () => {
    const service = new UIFlowService();

    const { state, response } = service.advance(service.initialState(), {
      type: 'selection',
      componentId: 'requirement-type',
      values: ['feature'],
    });

    expect(response.components.map((c) => c.type)).toEqual(['steps', 'form']);
    expect(state.stage).toBe('collecting_details');
    expect(state.requirementType).toBe('feature');
  });

  it('提交需求详情后返回 confirmation + steps（对应验收：提交需求分析）', () => {
    const service = new UIFlowService();

    const { response } = reachConfirmingStage(service, service.initialState());

    expect(response.components.map((c) => c.type)).toEqual([
      'confirmation',
      'steps',
    ]);
  });

  it('确认提交后阶段变为 completed 且 current=1', () => {
    const service = new UIFlowService();
    const confirming = reachConfirmingStage(service, service.initialState());

    const { state, response } = service.advance(confirming.state, {
      type: 'confirmation',
      componentId: 'submit-analysis',
      confirmed: true,
    });

    expect(state.stage).toBe('completed');
    expect(response.components.find((c) => c.type === 'steps')).toMatchObject({
      type: 'steps',
      current: 1,
    });
  });

  it('取消提交后回到收集详情阶段', () => {
    const service = new UIFlowService();
    const confirming = reachConfirmingStage(service, service.initialState());

    const { state } = service.advance(confirming.state, {
      type: 'confirmation',
      componentId: 'submit-analysis',
      confirmed: false,
    });

    expect(state.stage).toBe('collecting_details');
  });

  it('阶段与操作类型不匹配时抛错（防止旧组件/乱序操作跳步）', () => {
    const service = new UIFlowService();

    // idle 阶段收到 confirmation：应被拒绝，而不是直接把流程推到 completed。
    expect(() =>
      service.advance(service.initialState(), {
        type: 'confirmation',
        componentId: 'submit-analysis',
        confirmed: true,
      }),
    ).toThrow();
  });

  it('自由文本在任何阶段都允许（不改变阶段）', () => {
    const service = new UIFlowService();

    const { state } = service.advance(service.initialState(), {
      type: 'text',
      message: '随便说点什么',
    });

    expect(state.stage).toBe('idle');
  });

  it('分析成功后自动进入需求评审，并保留可点击的后续动作', () => {
    const service = new UIFlowService();
    const confirming = reachConfirmingStage(service, service.initialState());
    const { state } = service.advance(confirming.state, {
      type: 'confirmation',
      componentId: 'submit-analysis',
      confirmed: true,
    });

    const response = service.afterAnalysisResponse(state, 'completed');
    const steps = response.components.find((c) => c.type === 'steps');
    const actions = response.components.find((c) => c.type === 'action_buttons');

    expect(steps).toMatchObject({ type: 'steps', current: 2 });
    expect(actions?.buttons.map((b) => b.value)).toContain('pass_review');
  });

  it('评审通过后进入排期开发（current=3）', () => {
    const service = new UIFlowService();
    const confirming = reachConfirmingStage(service, service.initialState());
    const submitted = service.advance(confirming.state, {
      type: 'confirmation',
      componentId: 'submit-analysis',
      confirmed: true,
    });

    const { state, response } = service.advance(
      { ...submitted.state, completedPhase: 'review' },
      {
        type: 'action_buttons',
        componentId: 'requirement-next-actions',
        value: 'pass_review',
      },
    );

    expect(state.completedPhase).toBe('schedule');
    expect(response.components.find((c) => c.type === 'steps')).toMatchObject({
      current: 3,
    });
  });

  it('查看需求列表后仍带进度条与后续按钮，避免按钮被后续消息挤掉', () => {
    const service = new UIFlowService();
    const confirming = reachConfirmingStage(service, service.initialState());
    const submitted = service.advance(confirming.state, {
      type: 'confirmation',
      componentId: 'submit-analysis',
      confirmed: true,
    });

    const { response } = service.advance(
      { ...submitted.state, completedPhase: 'review' },
      {
        type: 'action_buttons',
        componentId: 'requirement-next-actions',
        value: 'view_list',
      },
    );

    expect(response.components.map((c) => c.type)).toEqual([
      'table',
      'steps',
      'action_buttons',
    ]);
  });
});
