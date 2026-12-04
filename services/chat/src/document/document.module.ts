import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { AdvancedModule } from '../llm/advanced.module.js';
import { LlmModule } from '../llm/llm.module.js';
import { SseModule } from '../sse/sse.module.js';
import { ChunkService } from './chunk.service.js';
import { DocumentController } from './document.controller.js';
import { DocumentService } from './document.service.js';
import { DocumentEmbeddingService } from './embedding.service.js';
import { LexicalRetrieverService } from './lexical-retriever.service.js';
import { RerankerService } from './reranker.service.js';
import { SearchController } from './search.controller.js';
import { SearchService } from './search.service.js';
import { VectorRetrieverService } from './vector-retriever.service.js';

/**
 * 文档模块：把「上传存储 + 后台解析/分块/向量化 + 语义检索 + 认证」组装成一条完整链路。
 *
 * imports 的职责：
 *   - AuthModule    ：提供 JwtAuthGuard（@UseGuards 需要它可被解析）；
 *   - AdvancedModule：导出第四章的 EmbeddingService（@xenova/transformers 本地模型），
 *     DocumentEmbeddingService 把它包装成文档域的 embedTexts 接口。
 *     这里刻意复用高级模块里那一个全局唯一的嵌入实例（它内部会懒加载本地模型），
 *     而不是在本模块再注册一份——重复注册会导致同一进程里加载两份模型，白白吃内存；
 *   - SseModule     ：导出 SseService。ChunkService 在摄取开始/完成/失败时
 *     通过它发送任务事件（先落 task_events，再实时推给在线页面）。
 * PrismaService 无需声明：PrismaModule 是 @Global() 的。
 *
 * provider 之间的依赖由 Nest 自动解析：
 *   DocumentEmbeddingService → EmbeddingService(第四章)
 *   ChunkService            → DocumentEmbeddingService + PrismaService + SseService
 *   SearchService           → DocumentEmbeddingService + PrismaService
 *   DocumentService         → ChunkService + PrismaService
 */
@Module({
  // LlmModule 直接引入：RerankerService / SearchService 需要注入 LANGCHAIN_CONFIG，
  // 而 AdvancedModule 不转发该 provider。
  imports: [AuthModule, AdvancedModule, LlmModule, SseModule],
  controllers: [DocumentController, SearchController],
  providers: [
    DocumentService,
    ChunkService,
    DocumentEmbeddingService,
    // 混合检索三件套：向量召回 / 词法+编号召回 / 本地重排客户端。
    // 它们都由 SearchService 编排，自身不直接暴露给控制器。
    VectorRetrieverService,
    LexicalRetrieverService,
    RerankerService,
    SearchService,
  ],
  exports: [
    DocumentService,
    ChunkService,
    DocumentEmbeddingService,
    SearchService,
  ],
})
export class DocumentModule {}
