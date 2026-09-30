import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { load } from 'js-yaml';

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
    enabled: boolean;
    topK: number;
  };
  tools: {
    enabled: boolean;
  };
  features: {
    stream: boolean;
    batch: boolean;
  };
}

export interface ApiKeys {
  openaiApiKey: string;
  openaiBaseUrl: string;
  embeddingApiKey?: string;
  vectorDbUrl?: string;
  vectorDbApiKey?: string;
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
    },
    tools: {
      enabled: requiredBoolean(config.tools, 'tools.enabled'),
    },
    features: {
      stream: requiredBoolean(config.features, 'features.stream'),
      batch: requiredBoolean(config.features, 'features.batch'),
    },
  };
}

export function getApiKeys(
  env: NodeJS.ProcessEnv = process.env,
  config: LangChainConfig = loadLangChainConfig(),
): ApiKeys {
  const keys: ApiKeys = {
    openaiApiKey: requiredEnvironmentValue(env, 'OPENAI_API_KEY'),
    openaiBaseUrl: requiredUrl(env, 'OPENAI_BASE_URL'),
  };

  if (config.retrieval.enabled) {
    keys.embeddingApiKey = requiredEnvironmentValue(
      env,
      'EMBEDDING_API_KEY',
      ' when retrieval is enabled',
    );
    keys.vectorDbUrl = requiredUrl(
      env,
      'VECTOR_DB_URL',
      ' when retrieval is enabled',
    );
    keys.vectorDbApiKey = requiredEnvironmentValue(
      env,
      'VECTOR_DB_API_KEY',
      ' when retrieval is enabled',
    );
  }

  return keys;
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
