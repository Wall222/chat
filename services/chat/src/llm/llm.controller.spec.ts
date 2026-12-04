import { describe, expect, it, vi } from 'vitest';
import type { Response } from 'express';
import { LlmController } from './llm.controller.js';
import type { LlmService } from './llm.service.js';
import type { RequirementService } from './requirement.service.js';

const input = '用户注册时必须绑定手机号，密码至少8位';
const requirementService = {} as RequirementService;

describe('LlmController', () => {
  it('将 invoke 路由的输入委托给 LlmService 并返回结果', async () => {
    const invokeDemo = vi.fn().mockResolvedValue('结构化结果');
    const service = { invokeDemo } as unknown as LlmService;
    const controller = new LlmController(service, requirementService);

    await expect(controller.invoke({ input })).resolves.toEqual({
      result: '结构化结果',
    });
    expect(invokeDemo).toHaveBeenCalledWith(input);
  });

  it('将 batch 路由的输入委托给 LlmService 并返回结果列表', async () => {
    const batchDemo = vi.fn().mockResolvedValue(['第一项']);
    const service = { batchDemo } as unknown as LlmService;
    const controller = new LlmController(service, requirementService);

    await expect(controller.batch({ inputs: [input] })).resolves.toEqual({
      results: ['第一项'],
    });
    expect(batchDemo).toHaveBeenCalledWith([input]);
  });

  it('将流式内容写入 SSE 响应并结束响应', async () => {
    const streamDemo = vi.fn().mockResolvedValue(
      (async function* () {
        yield { content: '手机号' };
        yield { content: '必填' };
      })(),
    );
    const service = { streamDemo } as unknown as LlmService;
    const setHeader = vi.fn();
    const write = vi.fn();
    const end = vi.fn();
    const res = { setHeader, write, end } as unknown as Response;
    const controller = new LlmController(service, requirementService);

    await controller.stream({ input }, res);

    expect(setHeader).toHaveBeenCalledWith('Content-Type', 'text/event-stream');
    expect(write).toHaveBeenNthCalledWith(1, '手机号');
    expect(write).toHaveBeenNthCalledWith(2, '必填');
    expect(end).toHaveBeenCalledTimes(1);
    expect(streamDemo).toHaveBeenCalledWith(input);
  });

  it('prompt-preview 路由只渲染模板且不调用模型', async () => {
    const previewRequirementPrompt = vi.fn().mockResolvedValue([
      { role: 'system', content: '你是一名需求结构化抽取助手' },
      { role: 'human', content: '渲染后的需求文本' },
    ]);
    const invokeRequirementPrompt = vi.fn();
    const service = {
      previewRequirementPrompt,
      invokeRequirementPrompt,
    } as unknown as LlmService;
    const controller = new LlmController(service, requirementService);

    await expect(controller.promptPreview({ input })).resolves.toEqual({
      messages: [
        { role: 'system', content: '你是一名需求结构化抽取助手' },
        { role: 'human', content: '渲染后的需求文本' },
      ],
    });
    expect(previewRequirementPrompt).toHaveBeenCalledWith(input);
    expect(invokeRequirementPrompt).not.toHaveBeenCalled();
  });

  it('prompt-to-model 路由将模板渲染结果交给模型并返回文本', async () => {
    const invokeRequirementPrompt = vi.fn().mockResolvedValue('结构化结果');
    const service = {
      invokeRequirementPrompt,
    } as unknown as LlmService;
    const controller = new LlmController(service, requirementService);

    await expect(controller.promptToModel({ input })).resolves.toEqual({
      result: '结构化结果',
    });
    expect(invokeRequirementPrompt).toHaveBeenCalledWith(input);
  });
});
