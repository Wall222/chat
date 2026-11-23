import { ChatOpenAI } from '@langchain/openai';
import {
  getApiKeys,
  loadLangChainConfig,
  type ApiKeys,
  type LangChainConfig,
} from '../config/load-langchain-config.js';
import { LlmUsageCallbackHandler } from './observability/llm-usage.callback.js';

export function createChatModel(
  config: LangChainConfig = loadLangChainConfig(),
  keys: ApiKeys = getApiKeys(process.env, config),
): ChatOpenAI {
  return new ChatOpenAI({
    model: config.llm.model,
    temperature: config.llm.temperature,
    maxTokens: config.llm.maxTokens,
    apiKey: keys.openaiApiKey,
    configuration: {
      baseURL: keys.openaiBaseUrl,
    },
    // 模型只创建一次，回调在这里挂一次就能覆盖全部调用点：
    // 每次调用记录耗时与 token 用量，不记录 prompt 内容。
    callbacks: [new LlmUsageCallbackHandler()],
  });
}
