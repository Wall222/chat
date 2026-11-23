import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { getApiKeys, loadLangChainConfig } from './load-langchain-config.js';

const temporaryDirectories: string[] = [];

function createConfigFile(contents: string): string {
  const directory = mkdtempSync(join(tmpdir(), 'chat-langchain-config-'));
  temporaryDirectories.push(directory);
  const configPath = join(directory, 'langchain.yaml');
  writeFileSync(configPath, contents, 'utf8');
  return configPath;
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { force: true, recursive: true });
  }
});

describe('LangChain 配置加载', () => {
  it('从 YAML 读取运行参数，并从环境变量读取 OpenAI 兼容服务凭证', () => {
    const configPath = createConfigFile(`
llm:
  model: deepseek-chat
  temperature: 0.7
  maxTokens: 2048
retrieval:
  enabled: false
  topK: 4
tools:
  enabled: false
features:
  stream: true
  batch: true
  deepAnalysis: true
  expertAnalysis: false
`);

    const config = loadLangChainConfig({ configPath });

    expect(config).toEqual({
      llm: {
        model: 'deepseek-chat',
        temperature: 0.7,
        maxTokens: 2048,
      },
      retrieval: {
        enabled: false,
        topK: 4,
        mode: 'vector',
        vectorTopK: 20,
        lexicalTopK: 20,
        exactTopK: 10,
        candidateLimit: 30,
        rrfK: 60,
        rerankTimeoutMs: 3000,
      },
      tools: {
        enabled: false,
      },
      features: {
        stream: true,
        batch: true,
        deepAnalysis: true,
        expertAnalysis: false,
      },
    });

    expect(
      getApiKeys(
        {
          OPENAI_API_KEY: 'test-key',
          OPENAI_BASE_URL: 'https://api.deepseek.com/v1',
        },
        config,
      ),
    ).toEqual({
      openaiApiKey: 'test-key',
      openaiBaseUrl: 'https://api.deepseek.com/v1',
    });
  });

  it('拒绝缺少 OpenAI API 密钥的环境变量', () => {
    const configPath = createConfigFile(`
llm:
  model: deepseek-chat
  temperature: 0.7
  maxTokens: 2048
retrieval:
  enabled: false
  topK: 4
tools:
  enabled: false
features:
  stream: true
  batch: true
  deepAnalysis: true
`);
    const config = loadLangChainConfig({ configPath });

    expect(() => getApiKeys({}, config)).toThrow('OPENAI_API_KEY is required');
  });

  it('启用检索不再要求云端嵌入/向量库凭证（本地模型 + pgvector）', () => {
    const configPath = createConfigFile(`
llm:
  model: deepseek-chat
  temperature: 0.7
  maxTokens: 2048
retrieval:
  enabled: true
  topK: 4
tools:
  enabled: false
features:
  stream: true
  batch: true
  deepAnalysis: true
`);
    const config = loadLangChainConfig({ configPath });

    expect(
      getApiKeys(
        {
          OPENAI_API_KEY: 'test-key',
          OPENAI_BASE_URL: 'https://api.deepseek.com/v1',
        },
        config,
      ),
    ).toEqual({
      openaiApiKey: 'test-key',
      openaiBaseUrl: 'https://api.deepseek.com/v1',
    });
  });

  it('expertAnalysis 缺省为 false，出现时必须是布尔值', () => {
    const missingConfigPath = createConfigFile(`
llm:
  model: deepseek-chat
  temperature: 0.7
  maxTokens: 2048
retrieval:
  enabled: false
  topK: 4
tools:
  enabled: false
features:
  stream: true
  batch: true
  deepAnalysis: true
`);

    expect(
      loadLangChainConfig({ configPath: missingConfigPath }).features
        .expertAnalysis,
    ).toBe(false);

    const invalidConfigPath = createConfigFile(`
llm:
  model: deepseek-chat
  temperature: 0.7
  maxTokens: 2048
retrieval:
  enabled: false
  topK: 4
tools:
  enabled: false
features:
  stream: true
  batch: true
  deepAnalysis: true
  expertAnalysis: enabled
`);

    expect(() => loadLangChainConfig({ configPath: invalidConfigPath })).toThrow(
      'features.expertAnalysis must be a boolean',
    );
  });

  it('拒绝非布尔值的功能开关', () => {
    const configPath = createConfigFile(`
llm:
  model: deepseek-chat
  temperature: 0.7
  maxTokens: 2048
retrieval:
  enabled: false
  topK: 4
tools:
  enabled: false
features:
  stream: enabled
  batch: true
  deepAnalysis: true
`);

    expect(() => loadLangChainConfig({ configPath })).toThrow(
      'features.stream must be a boolean',
    );
  });
});
