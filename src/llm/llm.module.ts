import { Module } from '@nestjs/common';
import type { ChatOpenAI } from '@langchain/openai';
import {
  getApiKeys,
  loadLangChainConfig,
  type LangChainConfig,
} from '../config/load-langchain-config.js';
import { createChatModel } from './model.factory.js';
import { LlmController } from './llm.controller.js';
import { CHAT_MODEL, LANGCHAIN_CONFIG, LlmService } from './llm.service.js';
import {
  createRequirementChain,
  REQUIREMENT_CHAIN,
} from './requirement.chain.js';
import { RequirementService } from './requirement.service.js';
import { MemoryController } from './memory/memory.controller.js';
import { RunnableMemoryService } from './memory/runnable-memory.service.js';
import { FilesystemController } from './filesystem/filesystem.controller.js';
import { FilesystemService } from './filesystem/filesystem.service.js';
import { EmbeddingController } from './embedding/embedding.controller.js';
import { EmbeddingService } from './embedding/embedding.service.js';
import { VectorStoreService } from './embedding/vector-store.service.js';

@Module({
  controllers: [
    LlmController,
    MemoryController,
    FilesystemController,
    EmbeddingController,
  ],
  providers: [
    {
      provide: LANGCHAIN_CONFIG,
      useFactory: loadLangChainConfig,
    },
    {
      provide: CHAT_MODEL,
      inject: [LANGCHAIN_CONFIG],
      useFactory: (config: LangChainConfig) =>
        createChatModel(config, getApiKeys(process.env, config)),
    },
    {
      provide: REQUIREMENT_CHAIN,
      inject: [CHAT_MODEL],
      useFactory: (model: ChatOpenAI) => createRequirementChain(model),
    },
    LlmService,
    RequirementService,
    RunnableMemoryService,
    FilesystemService,
    EmbeddingService,
    VectorStoreService,
  ],
  exports: [
    LlmService,
    RequirementService,
    RunnableMemoryService,
    FilesystemService,
    EmbeddingService,
    VectorStoreService,
  ],
})
export class LlmModule {}
