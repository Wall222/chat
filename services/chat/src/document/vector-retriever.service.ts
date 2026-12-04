import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import { DocumentEmbeddingService } from './embedding.service.js';
import { toVectorLiteral } from './vector.util.js';
import type { RetrievalCandidate } from './retrieval.types.js';

interface VectorRow {
  chunkId: string;
  documentId: string;
  filename: string;
  chunkIndex: number;
  content: string;
  score: number;
}

/**
 * 向量召回：把原 SearchService 里的 pgvector SQL 抽成独立服务。
 *
 * 为什么单独拆出来？
 *   混合检索需要「向量、词法、编号」三路独立执行、独立失败、独立计时；
 *   如果 SQL 还写在编排层里，任何一路都要复制一遍 userId 过滤与状态过滤，
 *   很容易漏掉某个入口。收在专用服务里，所有查询都强制带
 *   `d."userId" = $user AND d."status" = 'done'`，从源头保证隔离与可用性口径一致。
 */
@Injectable()
export class VectorRetrieverService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly embeddings: DocumentEmbeddingService,
  ) {}

  /** 把查询文本嵌入成 pgvector 字面量；一次查询只嵌入一次，供多路复用。 */
  async embedQuery(query: string): Promise<string> {
    const [vector] = await this.embeddings.embedTexts([query]);

    if (!vector) {
      throw new Error('嵌入模型未返回查询向量');
    }

    return toVectorLiteral(vector);
  }

  /** 纯向量召回：余弦距离升序，返回带溯源字段的候选。 */
  async retrieve(
    vectorLiteral: string,
    userId: string,
    limit: number,
  ): Promise<RetrievalCandidate[]> {
    const rows = await this.prisma.$queryRaw<VectorRow[]>`
      SELECT dc."id" AS "chunkId",
             dc."documentId" AS "documentId",
             d."filename" AS "filename",
             dc."chunkIndex" AS "chunkIndex",
             dc."content" AS "content",
             1 - (dc."embedding" <=> ${vectorLiteral}::vector) AS "score"
      FROM "document_chunks" AS dc
      INNER JOIN "documents" AS d ON d."id" = dc."documentId"
      WHERE d."userId" = ${userId}
        AND d."status" = 'done'
      ORDER BY dc."embedding" <=> ${vectorLiteral}::vector
      LIMIT ${limit}
    `;

    return rows.map((row) => ({
      chunkId: row.chunkId,
      documentId: row.documentId,
      filename: row.filename,
      chunkIndex: row.chunkIndex,
      content: row.content,
      sources: ['vector'],
      vectorScore: row.score,
    }));
  }

  /**
   * 为最终入选片段批量补算余弦分数（兼容旧 score 字段）。
   *
   * 混合检索里有些片段只被词法/编号路线召回，不在向量 TopK 内；
   * 对它们单独按 chunkId 批量查询相似度，既能保留旧字段语义，
   * 又不需要重新跑整条向量 TopK。
   */
  async attachVectorScores(
    vectorLiteral: string,
    candidates: RetrievalCandidate[],
  ): Promise<void> {
    if (candidates.length === 0) {
      return;
    }

    const chunkIds = candidates.map((candidate) => candidate.chunkId);
    const rows = await this.prisma.$queryRaw<
      { chunkId: string; score: number }[]
    >`
      SELECT dc."id" AS "chunkId",
             1 - (dc."embedding" <=> ${vectorLiteral}::vector) AS "score"
      FROM "document_chunks" AS dc
      WHERE dc."id" = ANY(${chunkIds}::text[])
    `;

    const scores = new Map(rows.map((row) => [row.chunkId, row.score]));

    for (const candidate of candidates) {
      // 补算失败/缺失时保持 null，而不是用 0 伪装成「完全不相似」。
      candidate.vectorScore = scores.get(candidate.chunkId) ?? null;
    }
  }
}
