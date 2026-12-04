import { AIMessage, AIMessageChunk } from '@langchain/core/messages';
import { ConflictException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import type { LangChainConfig } from '../config/load-langchain-config.js';
import type { RequirementChain } from './requirement.chain.js';
import { LlmService, type ChatModel } from './llm.service.js';

const enabledConfig: LangChainConfig = {
  llm: {
    model: 'deepseek-chat',
    temperature: 0.7,
    maxTokens: 2048,
  },
  retrieval: {
    enabled: false,
    topK: 4,
  },
  tools: {
    enabled: false,
  },
  features: {
    stream: true,
    batch: true,
  },
};

const requirementChain = {} as RequirementChain;

describe('LlmService', () => {
  it('预览需求模板时仅返回渲染后的消息', async () => {
    const model: ChatModel = {
      invoke: vi.fn(),
      batch: vi.fn(),
      stream: vi.fn(),
      bindTools: vi.fn(),
    };
    const service = new LlmService(model, enabledConfig, requirementChain);

    const messages = await service.previewRequirementPrompt(
      '用户注册时必须绑定手机号，密码至少8位',
    );

    expect(messages).toEqual([
      { role: 'system', content: '你是一名需求结构化抽取助手' },
      {
        role: 'human',
        content:
          '请从下面文本中抽取 action、constraints、entities：\n用户注册时必须绑定手机号，密码至少8位',
      },
    ]);
    expect(model.invoke).not.toHaveBeenCalled();
  });

  it('使用渲染后的需求模板调用模型', async () => {
    const model: ChatModel = {
      invoke: vi.fn().mockResolvedValue(new AIMessage('结构化结果')),
      batch: vi.fn(),
      stream: vi.fn(),
      bindTools: vi.fn(),
    };
    const service = new LlmService(model, enabledConfig, requirementChain);

    await expect(
      service.invokeRequirementPrompt('用户注册时必须绑定手机号，密码至少8位'),
    ).resolves.toBe('结构化结果');
    expect(model.invoke).toHaveBeenCalledWith([
      expect.objectContaining({ content: '你是一名需求结构化抽取助手' }),
      expect.objectContaining({
        content:
          '请从下面文本中抽取 action、constraints、entities：\n用户注册时必须绑定手机号，密码至少8位',
      }),
    ]);
  });

  it('使用固定的系统消息和需求文本调用模型', async () => {
    const model: ChatModel = {
      invoke: vi.fn().mockResolvedValue(new AIMessage('结构化结果')),
      batch: vi.fn(),
      stream: vi.fn(),
      bindTools: vi.fn(),
    };
    const service = new LlmService(model, enabledConfig, requirementChain);

    await expect(service.invoke()).resolves.toBe('结构化结果');
    expect(model.invoke).toHaveBeenCalledWith([
      expect.objectContaining({ content: '需求结构化抽取助手' }),
      expect.objectContaining({
        content: '用户注册时必须绑定手机号，密码至少8位',
      }),
    ]);
  });

  it('批量调用返回每个模型结果的文本', async () => {
    const model: ChatModel = {
      invoke: vi.fn(),
      batch: vi
        .fn()
        .mockResolvedValue([new AIMessage('第一项'), new AIMessage('第二项')]),
      stream: vi.fn(),
      bindTools: vi.fn(),
    };
    const service = new LlmService(model, enabledConfig, requirementChain);

    await expect(service.batch()).resolves.toEqual(['第一项', '第二项']);
    expect(model.batch).toHaveBeenCalledTimes(1);
  });

  it('批处理功能关闭时拒绝调用模型', async () => {
    const model: ChatModel = {
      invoke: vi.fn(),
      batch: vi.fn(),
      stream: vi.fn(),
      bindTools: vi.fn(),
    };
    const service = new LlmService(
      model,
      {
        ...enabledConfig,
        features: {
          ...enabledConfig.features,
          batch: false,
        },
      },
      requirementChain,
    );

    await expect(service.batch()).rejects.toThrow(ConflictException);
    expect(model.batch).not.toHaveBeenCalled();
  });

  it('流式调用逐块产出非空文本', async () => {
    const model: ChatModel = {
      invoke: vi.fn(),
      batch: vi.fn(),
      stream: vi.fn().mockResolvedValue(
        (async function* () {
          yield new AIMessageChunk('手机号');
          yield new AIMessageChunk('');
          yield new AIMessageChunk('必填');
        })(),
      ),
      bindTools: vi.fn(),
    };
    const service = new LlmService(model, enabledConfig, requirementChain);

    await expect(Array.fromAsync(service.stream())).resolves.toEqual([
      '手机号',
      '必填',
    ]);
  });

  it('流式功能关闭时拒绝调用模型', async () => {
    const model: ChatModel = {
      invoke: vi.fn(),
      batch: vi.fn(),
      stream: vi.fn(),
      bindTools: vi.fn(),
    };
    const service = new LlmService(
      model,
      {
        ...enabledConfig,
        features: {
          ...enabledConfig.features,
          stream: false,
        },
      },
      requirementChain,
    );

    await expect(Array.fromAsync(service.stream())).rejects.toThrow(
      ConflictException,
    );
    expect(model.stream).not.toHaveBeenCalled();
  });
});
