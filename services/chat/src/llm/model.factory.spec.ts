import { ChatOpenAI } from '@langchain/openai';
import { describe, expect, it, vi } from 'vitest';
import type {
  ApiKeys,
  LangChainConfig,
} from '../config/load-langchain-config.js';
import { createChatModel } from './model.factory.js';

vi.mock('@langchain/openai', () => ({
  ChatOpenAI: vi.fn(),
}));

describe('createChatModel', () => {
  it('使用 YAML 模型参数和 OpenAI 兼容环境凭证创建聊天模型', () => {
    const config: LangChainConfig = {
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
    const keys: ApiKeys = {
      openaiApiKey: 'test-key',
      openaiBaseUrl: 'https://api.deepseek.com/v1',
    };

    createChatModel(config, keys);

    expect(ChatOpenAI).toHaveBeenCalledWith(
      expect.objectContaining({
        model: 'deepseek-chat',
        temperature: 0.7,
        maxTokens: 2048,
        apiKey: 'test-key',
        configuration: {
          baseURL: 'https://api.deepseek.com/v1',
        },
      }),
    );
  });
});
