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
import { UIFlowService } from './ui-protocol/ui-flow.service.js';

/**
 * 基础能力模块：只负责「怎么创建模型」「怎么调模型」以及最基础的需求抽取链路。
 *
 * 第四章的记忆、文件工具、向量检索、多 Agent 编排等高级能力已迁到 AdvancedModule，
 * 本模块不再持有它们——避免同一服务在两个模块里各注册一份而产生重复实例
 * （详见 advanced.module.ts 顶部的说明）。
 *
 * CHAT_MODEL / LANGCHAIN_CONFIG 通过 exports 共享给 AdvancedModule：
 * 全项目只应存在一个模型实例与一份配置，谁需要就 import 本模块复用。
 */
@Module({
  controllers: [LlmController],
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
    // UI 交互流程的状态机。它不依赖模型，是无状态的纯函数；
    // 原先独立的 /api/ui-chat 入口已并入会话，这里仅保留服务供会话侧复用。
    UIFlowService,
  ],
  exports: [
    // 基础模型与配置：高级能力模块的构造函数需要它们（注入 CHAT_MODEL）。
    CHAT_MODEL,
    LANGCHAIN_CONFIG,
    LlmService,
    RequirementService,
    // 会话内交互流程复用该状态机，导出后供 ConversationModule 注入。
    UIFlowService,
  ],
})
export class LlmModule {}
