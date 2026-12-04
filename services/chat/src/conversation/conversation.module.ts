import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { DocumentModule } from '../document/document.module.js';
import { AdvancedAnalysisService } from '../llm/advanced-analysis.service.js';
import { AdvancedModule } from '../llm/advanced.module.js';
import { LlmModule } from '../llm/llm.module.js';
import { AnalysisRunService } from '../llm/observability/analysis-run.service.js';
import { MessageModule } from '../message/message.module.js';
import { ConversationController } from './conversation.controller.js';
import { ConversationInteractionService } from './conversation-interaction.service.js';
import { ConversationService } from './conversation.service.js';

/**
 * 会话模块：把「会话 + 消息 + 认证 + 检索 + 多 Agent 编排」组装成统一分析入口。
 *
 * imports 里每一项都有明确职责，缺一不可：
 *   - AuthModule      ：提供 JwtAuthGuard（控制器上的 @UseGuards 需要它可被解析）；
 *   - MessageModule   ：导出 MessageService，供 DbChatMessageHistory 读写消息表；
 *   - AdvancedModule  ：导出 OrchestratorService（多 Agent 固定编排）；
 *   - DocumentModule  ：导出 SearchService（基于 pgvector、按用户隔离的语义检索）。
 * PrismaService 无需在此声明——PrismaModule 是 @Global() 的。
 *
 * 为什么 AdvancedAnalysisService 注册在这里，而不是它文件所在的 AdvancedModule？
 * 因为它同时依赖 AdvancedModule（编排）与 DocumentModule（检索），
 * 而 DocumentModule 为了复用 EmbeddingService 已经 import 了 AdvancedModule；
 * 若 AdvancedModule 反过来再 import DocumentModule 就会形成环形依赖。
 * 把「组装点」下移到会话模块，既避免循环，也贴合事实：会话聊天正是这套能力的业务入口。
 */
@Module({
  // LlmModule 直接 import：UIFlowService（交互状态机）在 LlmModule 中提供并导出，
  // 而 AdvancedModule 不转发该 provider，因此这里需要显式引入才能注入。
  imports: [
    AuthModule,
    AdvancedModule,
    DocumentModule,
    LlmModule,
    MessageModule,
  ],
  controllers: [ConversationController],
  providers: [
    ConversationService,
    AdvancedAnalysisService,
    ConversationInteractionService,
    // 分析运行记录（审计/回放）：PrismaModule 是全局模块，这里直接注册即可。
    AnalysisRunService,
  ],
  exports: [ConversationService],
})
export class ConversationModule {}
