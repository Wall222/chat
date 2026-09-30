import { ChatOpenAI } from '@langchain/openai';
import {
  getApiKeys,
  loadLangChainConfig,
  type ApiKeys,
  type LangChainConfig,
} from '../config/load-langchain-config.js';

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
  });
}
