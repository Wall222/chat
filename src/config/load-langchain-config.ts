import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { load } from 'js-yaml';
import type { RetrievalMode } from '../document/retrieval.types.js';

interface RawLangChainConfig {
  llm?: Record<string, unknown>;
  retrieval?: Record<string, unknown>;
  tools?: Record<string, unknown>;
  features?: Record<string, unknown>;
}

export interface LangChainConfig {
  llm: {
    model: string;
    temperature: number;
    maxTokens: number;
  };
  retrieval: {
    /** 会话是否自动注入文档检索；显式搜索 API 不受此开关影响。 */
    enabled: boolean;
    /** 会话最终返回条数（替换原先硬编码的 3）。 */
    topK: number;
    /** vector=基线；hybrid=多路召回+RRF；hybrid_rerank=再加本地重排。 */
    mode: RetrievalMode;
    /** 向量召回候选数。 */
    vectorTopK: number;
    /** 中文词法召回候选数。 */
    lexicalTopK: number;
    /** 编号精确召回候选数。 */
    exactTopK: number;
    /** 融合后的候选池上限。 */
    candidateLimit: number;
    /** RRF 常数 k。 */
    rrfK: number;
    /** 单次重排请求的超时预算（毫秒）。 */
    rerankTimeoutMs: number;
  };
  tools: {
    enabled: boolean;
  };
  features: {
    stream: boolean;
    batch: boolean;
    /**
     * 是否用 Deep Agent 执行「需求分析」环节。
     *
     * 打开时：analysisStep 交给 deepagents（可规划、可派生子 Agent、可读写虚拟文件）；
     * 关闭时：回退到内置的 ReAct 子图（analysis-subgraph.ts）。
     * 保留开关是为了能对照两种实现的稳定性与 token 成本。
     */
    deepAnalysis: boolean;
    /**
     * 是否用「Supervisor + 多专家」子图执行「需求分析」环节。
     *
     * 与 deepAnalysis 互斥，且优先级低于 deepAnalysis：
     *   deepAnalysis=true  → Deep Agent
     *   否则 expertAnalysis=true → 多专家子图（experts.ts）
     *   否则 → 内置 ReAct 子图
     * 缺省为 false，保证只写了旧配置的环境行为不变。
     */
    expertAnalysis: boolean;
  };
}

export interface ApiKeys {
  openaiApiKey: string;
  openaiBaseUrl: string;
}

export interface LoadLangChainConfigOptions {
  configPath?: string;
}

export function loadLangChainConfig(
  options: LoadLangChainConfigOptions = {},
): LangChainConfig {
  const configPath = resolve(
    options.configPath ??
      process.env.LANGCHAIN_CONFIG_PATH ??
      'config/langchain.yaml',
  );
  const rawConfig = load(readFileSync(configPath, 'utf8'));

  if (!isRecord(rawConfig)) {
    throw new Error(`${configPath} must contain a YAML object`);
  }

  const config = rawConfig as RawLangChainConfig;

  return {
    llm: {
      model: requiredString(config.llm, 'llm.model'),
      temperature: requiredNumber(config.llm, 'llm.temperature'),
      maxTokens: requiredPositiveInteger(config.llm, 'llm.maxTokens'),
    },
    retrieval: {
      enabled: requiredBoolean(config.retrieval, 'retrieval.enabled'),
      topK: requiredPositiveInteger(config.retrieval, 'retrieval.topK'),
      mode: optionalEnum(
        config.retrieval,
        'retrieval.mode',
        ['vector', 'hybrid', 'hybrid_rerank'] as const,
        'vector',
      ),
      vectorTopK: optionalPositiveInteger(
        config.retrieval,
        'retrieval.vectorTopK',
        20,
      ),
      lexicalTopK: optionalPositiveInteger(
        config.retrieval,
        'retrieval.lexicalTopK',
        20,
      ),
      exactTopK: optionalPositiveInteger(
        config.retrieval,
        'retrieval.exactTopK',
        10,
      ),
      candidateLimit: optionalPositiveInteger(
        config.retrieval,
        'retrieval.candidateLimit',
        30,
      ),
      rrfK: optionalPositiveInteger(config.retrieval, 'retrieval.rrfK', 60),
      rerankTimeoutMs: optionalPositiveInteger(
        config.retrieval,
        'retrieval.rerankTimeoutMs',
        3000,
      ),
    },
    tools: {
      enabled: requiredBoolean(config.tools, 'tools.enabled'),
    },
    features: {
      stream: requiredBoolean(config.features, 'features.stream'),
      batch: requiredBoolean(config.features, 'features.batch'),
      deepAnalysis: requiredBoolean(config.features, 'features.deepAnalysis'),
      expertAnalysis: optionalBoolean(
        config.features,
        'features.expertAnalysis',
        false,
      ),
    },
  };
}

export function getApiKeys(
  env: NodeJS.ProcessEnv = process.env,
  _config: LangChainConfig = loadLangChainConfig(),
): ApiKeys {
  // 本地 embedding（@xenova/transformers）与本地 pgvector 都不需要云端凭证；
  // 这里只校验真正必需的 OpenAI 兼容服务配置，避免旧代码误以为还要 VECTOR_DB_*。
  return {
    openaiApiKey: requiredEnvironmentValue(env, 'OPENAI_API_KEY'),
    openaiBaseUrl: requiredUrl(env, 'OPENAI_BASE_URL'),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requiredString(
  section: Record<string, unknown> | undefined,
  name: string,
): string {
  const value = section?.[name.split('.').at(-1)!];

  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`${name} must be a non-empty string`);
  }

  return value.trim();
}

function requiredNumber(
  section: Record<string, unknown> | undefined,
  name: string,
): number {
  const value = section?.[name.split('.').at(-1)!];

  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`${name} must be a number`);
  }

  return value;
}

function requiredPositiveInteger(
  section: Record<string, unknown> | undefined,
  name: string,
): number {
  const value = requiredNumber(section, name);

  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }

  return value;
}

function requiredBoolean(
  section: Record<string, unknown> | undefined,
  name: string,
): boolean {
  const value = section?.[name.split('.').at(-1)!];

  if (typeof value !== 'boolean') {
    throw new Error(`${name} must be a boolean`);
  }

  return value;
}

/** 可选的布尔开关：缺省时用默认值，但一旦出现就必须是布尔值，避免 "true" 这类字符串被静默放过。 */
function optionalBoolean(
  section: Record<string, unknown> | undefined,
  name: string,
  defaultValue: boolean,
): boolean {
  const value = section?.[name.split('.').at(-1)!];

  if (value === undefined) {
    return defaultValue;
  }

  if (typeof value !== 'boolean') {
    throw new Error(`${name} must be a boolean`);
  }

  return value;
}

/** 可选的正整数配置：缺省用默认值；出现时必须是正整数，否则启动即失败。 */
function optionalPositiveInteger(
  section: Record<string, unknown> | undefined,
  name: string,
  defaultValue: number,
): number {
  const value = section?.[name.split('.').at(-1)!];

  if (value === undefined) {
    return defaultValue;
  }

  if (!Number.isSafeInteger(value) || (value as number) <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }

  return value as number;
}

/** 可选的枚举配置：缺省用默认值；出现时必须落在允许集合内。 */
function optionalEnum<T extends string>(
  section: Record<string, unknown> | undefined,
  name: string,
  allowed: readonly T[],
  defaultValue: T,
): T {
  const value = section?.[name.split('.').at(-1)!];

  if (value === undefined) {
    return defaultValue;
  }

  if (typeof value !== 'string' || !allowed.includes(value as T)) {
    throw new Error(`${name} must be one of ${allowed.join(', ')}`);
  }

  return value as T;
}

function requiredEnvironmentValue(
  env: NodeJS.ProcessEnv,
  name: string,
  suffix = '',
): string {
  const value = env[name]?.trim();

  if (!value) {
    throw new Error(`${name} is required${suffix}`);
  }

  return value;
}

function requiredUrl(
  env: NodeJS.ProcessEnv,
  name: string,
  suffix = '',
): string {
  const value = requiredEnvironmentValue(env, name, suffix);

  try {
    new URL(value);
  } catch {
    throw new Error(`${name} must be a valid URL${suffix}`);
  }

  return value;
}
