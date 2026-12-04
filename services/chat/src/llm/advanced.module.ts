import { Module } from '@nestjs/common';
import type { ChatOpenAI } from '@langchain/openai';
import { McpModule } from '../mcp/mcp.module.js';
import { LlmModule } from './llm.module.js';
import { CHAT_MODEL } from './llm.service.js';
import { createSubAgents, SUB_AGENTS } from './agents/sub-agents.js';
import { DeepAnalysisService } from './agents/deep-analysis.service.js';
import { ExpertAnalysisService } from './agents/expert-analysis.service.js';
import { OrchestratorService } from './agents/orchestrator.service.js';
import { RunnableMemoryService } from './memory/runnable-memory.service.js';
import { FilesystemService } from './filesystem/filesystem.service.js';
import { EmbeddingService } from './embedding/embedding.service.js';
import { VectorStoreService } from './embedding/vector-store.service.js';
import {
  AgentsController,
  EmbeddingController,
  FilesystemController,
  MemoryController,
} from './advanced.controller.js';

/**
 * 第四章「高级能力」模块：把记忆、工具读写、向量检索、多 Agent 编排收拢为一个模块。
 *
 * 为什么要单独拆一个模块，而不是继续堆在 LlmModule 里？
 * 模块是 NestJS 的「依赖作用域」单位：
 *   - 基础篇（模型创建、配置加载、简单链路）变更频率低，适合独立出去保持稳定；
 *   - 高级能力（记忆、RAG、多 Agent）变更频繁且依赖较重（本地嵌入模型、LangGraph），
 *     单独成模块后，可以整体导出给别的模块复用，也便于将来按需拆分成独立服务。
 *
 * ⚠️ 关键点：这里的服务**不是**重新 new 一份，而是各自只有一份实例。
 * 这一点对本模块尤其重要——RunnableMemoryService 内部持有 MemorySaver（进程内会话历史），
 * 若 LlmModule 与 AdvancedModule 各注册一次，就会产生两个互不相干的 checkpointer，
 * 导致「同一段对话」在不同入口读到的历史彼此不一致。所以这些服务**只在本模块注册**
 * （基础能力则通过 imports: [LlmModule] 复用）。
 *
 * 注意：统一分析入口 AdvancedAnalysisService 不在本模块注册，而是由 ConversationModule 提供。
 * 原因它同时依赖本模块的 OrchestratorService 与 DocumentModule 的 SearchService，
 * 而 DocumentModule 已经 import 了本模块（为了复用 EmbeddingService）；
 * 若本模块再反向 import DocumentModule 就会形成循环依赖。把「组装点」放在会话侧，
 * 既能避免环形依赖，也符合「会话聊天是这套 RAG + 多 Agent 能力的业务入口」这一事实。
 */
@Module({
  // 模型（CHAT_MODEL）与配置（LANGCHAIN_CONFIG）属于基础能力，由 LlmModule 提供并导出，
  // 本模块通过 import 复用同一批单例，而不是自己再建一份。
  // McpModule 负责「启动 MCP Server 子进程 → 桥接为 LangChain 工具」，
  // 并导出 MCP_TOOLS 供 OrchestratorService 注入后挂到分析子图上。
  imports: [LlmModule, McpModule],
  controllers: [
    MemoryController,
    FilesystemController,
    EmbeddingController,
    AgentsController,
  ],
  providers: [
    // 五个子 Agent 一次构建完成，只依赖同一个模型实例；
    // 编排层通过 SUB_AGENTS 令牌取用，不关心每个链内部如何拼装。
    {
      provide: SUB_AGENTS,
      inject: [CHAT_MODEL],
      useFactory: (model: ChatOpenAI) => createSubAgents(model),
    },
    RunnableMemoryService,
    FilesystemService,
    // VectorStoreService 依赖 EmbeddingService：Nest 会按构造函数参数类型自动解析，
    // 因此这里两个都要在 providers 里，且顺序无关（容器会处理依赖排序）。
    EmbeddingService,
    VectorStoreService,
    // Deep Agent 执行器：构造时编译一次图，OrchestratorService 通过构造函数注入，
    // 只在 config.features.deepAnalysis=true 时把 analysisStep 交给它。
    DeepAnalysisService,
    // 多专家执行器：构造时编译一次 Supervisor 子图，仅在
    // config.features.deepAnalysis=false 且 expertAnalysis=true 时接管 analysisStep。
    ExpertAnalysisService,
    OrchestratorService,
  ],
  exports: [
    RunnableMemoryService,
    FilesystemService,
    EmbeddingService,
    VectorStoreService,
    OrchestratorService,
  ],
})
export class AdvancedModule {}
