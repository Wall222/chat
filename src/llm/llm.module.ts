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
import { UIChatController } from './ui-protocol/ui-chat.controller.js';
import { UIFlowService } from './ui-protocol/ui-flow.service.js';
import { UIResponseService } from './ui-protocol/ui-response.service.js';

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
  controllers: [LlmController, UIChatController],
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
    // UI 响应协议：UIResponseService 是「模型驱动」的组件生成，
    // UIFlowService 是「状态机驱动」的流程推进，二者配合支撑 /api/ui-chat 的两个方向。
    // 它们都依赖本模块的 CHAT_MODEL 单例，因此在此注册即可复用，无需重新创建模型。
    UIResponseService,
    UIFlowService,
  ],
  exports: [
    // 基础模型与配置：高级能力模块的构造函数需要它们（注入 CHAT_MODEL）。
    CHAT_MODEL,
    LANGCHAIN_CONFIG,
    LlmService,
    RequirementService,
  ],
})
export class LlmModule {}
