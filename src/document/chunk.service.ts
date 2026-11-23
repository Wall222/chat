import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { Injectable, Logger } from '@nestjs/common';
import { RecursiveCharacterTextSplitter } from '@langchain/textsplitters';
import type { TaskStatus } from '../generated/prisma/enums.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { SseService } from '../sse/sse.service.js';
import { DocumentEmbeddingService } from './embedding.service.js';
import { analyzeLexical } from './lexical-tokenizer.js';
import { extractText } from './parsers/parser.factory.js';
import { toVectorLiteral } from './vector.util.js';

/**
 * 分块参数（按需求固定为 500 / 50）。
 *
 *   - chunkSize: 500    每个分片的目标字符数。太小 → 单个分片信息不足，
 *                       检索命中后模型缺乏上下文；太大 → 噪声多、向量语义被稀释。
 *   - chunkOverlap: 50  相邻分片重叠的字符数。防止一句关键的话刚好被切在边界上，
 *                       两边向量都「不完整」而双双检索不到。
 */
const CHUNK_SIZE = 500;
const CHUNK_OVERLAP = 50;

/**
 * 本服务发出的事件所属的任务类型。
 * 与 taskId（= documentId）组合后，前端可据此把事件归属到「某一个文档的摄取任务」。
 */
const DOCUMENT_TASK_TYPE = 'document_ingest';

/**
 * ChunkService —— 文档「解析 → 分块 → 向量化 → 落库」的摄取服务。
 *
 * 为什么单独拆出来，而不是塞回 DocumentService？
 * DocumentService 关注「文件的存取与生命周期」（上传落盘、列表、删除）；
 * 本服务关注「把文件内容变成可检索的向量」。两者变更原因不同：
 * 换分块策略、换嵌入模型只影响这里，不需要动上传/删除逻辑。
 *
 * 分工约定：documents.status 的 processing 由调用方（DocumentService.process）
 * 在调度前置好；本服务的 processDocument 负责收尾——成功写 done + chunkCount，
 * 失败写 error。这样 HTTP 可以在触发后立刻返回 202，前端马上能看到「处理中」。
 */
@Injectable()
export class ChunkService {
  private readonly logger = new Logger(ChunkService.name);

  /**
   * 文本分割器实例复用。
   *
   * RecursiveCharacterTextSplitter 是无状态工具（配置在构造时固定），
   * 每处理一个文档都 new 一次没有意义；作为字段持有，构造一次全生命周期复用。
   */
  private readonly splitter = new RecursiveCharacterTextSplitter({
    chunkSize: CHUNK_SIZE,
    chunkOverlap: CHUNK_OVERLAP,
  });

  constructor(
    private readonly prisma: PrismaService,
    // 文档域向量化服务：内部复用第四章的本地模型单例（详见 embedding.service.ts）。
    private readonly embeddings: DocumentEmbeddingService,
    // 任务事件通道：在摄取开始/完成/失败三个节点发送通知。
    // 它内部「先落 task_events，再推 SSE」，且永不抛错，因此不会拖垮摄取流程。
    private readonly sse: SseService,
  ) {}

  /**
   * 发送一个文档摄取任务事件（best-effort），把 taskType/taskId 统一补齐。
   *
   * 为什么单独包一层而不是每处直接调 sse.emit？
   * 「哪个 taskType、taskId 取什么」是本服务的知识，收在一处后，
   * 三个调用点只需关心 status/message；将来 taskType 改名也不会漏改。
   * 注意这里不 try/catch：SseService.emit 自身保证永不抛错。
   */
  private async notify(
    documentId: string,
    userId: string,
    status: TaskStatus,
    message: string,
    metadata?: Record<string, unknown>,
  ): Promise<void> {
    await this.sse.emit(userId, {
      taskType: DOCUMENT_TASK_TYPE,
      taskId: documentId,
      status,
      message,
      metadata,
    });
  }

  /**
   * 摄取一个文档：解析 → 分块 → 向量化 → 落库 → 更新 status/chunkCount。
   *
   * 该方法设计为「后台任务」，因此**对外永不抛错**：
   * 所有异常都被内部捕获并转成 documents.status = 'error'，
   * 调用方可以用 `void chunkService.processDocument(...)` 安全地 fire-and-forget。
   *
   * @param documentId 目标文档 id。
   * @param userId    发起处理的用户 id，用于二次校验归属（纵深防御）。
   */
  async processDocument(documentId: string, userId: string): Promise<void> {
    try {
      const document = await this.prisma.document.findUnique({
        where: { id: documentId },
      });

      if (!document) {
        // 可能已被并发删除：没有可处理的对象，直接结束，不写任何状态。
        this.logger.warn(`文档 ${documentId} 不存在，跳过处理`);
        return;
      }

      if (document.userId !== userId) {
        // 归属不符属于「不该发生」的调用（上游已校验）；这里只记录并返回，
        // 不去改状态，避免把别人的文档误标成 error。
        this.logger.warn(`文档 ${documentId} 不属于当前用户，拒绝处理`);
        return;
      }

      if (!document.filePath) {
        throw new Error('文档缺少物理文件路径');
      }

      // 事件 ①：正式开始处理。
      // 放在所有前置校验之后、重活之前——这样「processing」既不会误报给无权处理的调用，
      // 又能在最耗时的解析/嵌入开始前就让在线页面看到进度。
      await this.notify(documentId, userId, 'processing', '开始处理文档');

      // 1) 解析：按 MIME 路由到对应解析器，得到纯文本。
      //    filePath 是相对路径（相对服务运行目录），这里还原成绝对路径。
      const text = await extractText(
        join(process.cwd(), document.filePath),
        document.mimeType,
      );

      // 2) 分块：递归字符切分（优先在段落/换行/空格等自然边界切开）。
      const chunks = await this.splitIntoChunks(text);

      if (chunks.length === 0) {
        throw new Error('未能从文档中提取到有效文本');
      }

      // 3) 向量化：批量嵌入（mean pooling + L2 归一化，输出 384 维）。
      //    底层模型只加载/推理一次，比逐条调用高效得多。
      const vectors = await this.embeddings.embedTexts(chunks);

      // 4) 落库：分片 + 向量写入 document_chunks，并更新文档状态。
      await this.persistChunks(documentId, chunks, vectors);

      this.logger.log(
        `文档 ${documentId} 处理完成，共 ${chunks.length} 个分片`,
      );

      // 事件 ②：处理成功。metadata.chunkCount 让前端无需再查库就能展示分片数。
      await this.notify(
        documentId,
        userId,
        'done',
        `处理完成，共 ${chunks.length} 个分片`,
        { chunkCount: chunks.length },
      );
    } catch (error) {
      const reason = describeError(error);

      this.logger.error(`文档 ${documentId} 处理失败：${reason}`);

      // 失败也要回写 error（best-effort），否则前端会永远停在 processing。
      await this.prisma.document
        .update({ where: { id: documentId }, data: { status: 'error' } })
        .catch(() => undefined);

      // 事件 ③：处理失败。message 直接带上失败原因，前端可展示给用户。
      await this.notify(documentId, userId, 'error', reason);
    }
  }

  /** 用 RecursiveCharacterTextSplitter 切分，并去掉空白分片。 */
  private async splitIntoChunks(text: string): Promise<string[]> {
    const pieces = await this.splitter.splitText(text);

    // splitText 可能返回只含空白的分片（原文里的连续空行），
    // 它们没有语义，送去嵌入只会浪费算力，因此过滤掉。
    return pieces
      .map((piece) => piece.trim())
      .filter((piece) => piece.length > 0);
  }

  /**
   * 把分片与其向量写入数据库，并同步更新 documents 的 status / chunkCount。
   *
   * 为什么三件事要放进同一个事务？
   * 「删旧分片、写新分片、更新状态」是一个整体：若中途失败，
   * 事务回滚能避免出现「只删没写」「写了分片但状态没更新」这类不一致数据。
   */
  private async persistChunks(
    documentId: string,
    chunks: string[],
    vectors: number[][],
  ): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      // 重新处理前先清空旧分片，保证结果幂等（重复 process 不会累积重复数据）。
      await tx.$executeRaw`DELETE FROM "document_chunks" WHERE "documentId" = ${documentId}`;

      for (let index = 0; index < chunks.length; index += 1) {
        const literal = toVectorLiteral(vectors[index]);
        // 词法与向量在同一事务内写入：新文档从诞生起就具备混合检索所需的全部字段，
        // 不需要等回填任务补齐。分词算法版本一并落库，便于回填任务判断是否过期。
        const lexical = analyzeLexical(chunks[index]);

        // embedding 列是 pgvector 的 vector 类型，Prisma Client 无法直接写入
        //（schema 中是 Unsupported），因此走原生 SQL，并用 ::vector 做类型转换。
        await tx.$executeRaw`
          INSERT INTO "document_chunks"
            ("id", "documentId", "content", "chunkIndex", "embedding", "lexicalText", "lexicalVersion", "exactTokens")
          VALUES (
            ${randomUUID()}, ${documentId}, ${chunks[index]}, ${index}, ${literal}::vector,
            ${lexical.lexicalText}, ${lexical.version}, ${lexical.exactTokens}::text[]
          )
        `;
      }

      await tx.document.update({
        where: { id: documentId },
        data: { status: 'done', chunkCount: chunks.length },
      });
    });
  }
}

/** 统一把未知异常转成可读字符串，避免日志里出现 [object Object]。 */
function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
