import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import { buildTsQuery } from './lexical-tokenizer.js';
import type { RetrievalCandidate } from './retrieval.types.js';

interface LexicalRow {
  chunkId: string;
  documentId: string;
  filename: string;
  chunkIndex: number;
  content: string;
  lexicalScore: number;
}

interface ExactRow extends Omit<LexicalRow, 'lexicalScore'> {
  matchedCount: number;
}

/**
 * 词法召回：PostgreSQL 全文检索（中文 bigram 后建 GIN 索引）+ 编号精确匹配。
 *
 * 明确边界：这里用的是 `to_tsvector('simple', ...)` + `ts_rank_cd`，
 * 属于 PostgreSQL 全文检索，**不是 BM25**，因此不把分数与余弦相似度相加，
 * 只用于各自路线内部排序，再交给 RRF 按名次融合。
 *
 * 两路查询都强制按 userId 与 documents.status='done' 过滤：
 * 处理中/失败的文档即使还有旧分片，也不应被检索到。
 */
@Injectable()
export class LexicalRetrieverService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * 全文召回：用统一分词生成受控 OR 查询。
   * 没有有效 token 时返回空数组，不扫描全库。
   */
  async retrieveLexical(
    query: string,
    userId: string,
    limit: number,
  ): Promise<RetrievalCandidate[]> {
    const tsQuery = buildTsQuery(query);

    if (!tsQuery) {
      return [];
    }

    const rows = await this.prisma.$queryRaw<LexicalRow[]>`
      SELECT dc."id" AS "chunkId",
             dc."documentId" AS "documentId",
             d."filename" AS "filename",
             dc."chunkIndex" AS "chunkIndex",
             dc."content" AS "content",
             ts_rank_cd(
               to_tsvector('simple', COALESCE(dc."lexicalText", '')),
               to_tsquery('simple', ${tsQuery})
             ) AS "lexicalScore"
      FROM "document_chunks" AS dc
      INNER JOIN "documents" AS d ON d."id" = dc."documentId"
      WHERE d."userId" = ${userId}
        AND d."status" = 'done'
        AND to_tsvector('simple', COALESCE(dc."lexicalText", ''))
            @@ to_tsquery('simple', ${tsQuery})
      ORDER BY "lexicalScore" DESC, dc."id" ASC
      LIMIT ${limit}
    `;

    return rows.map((row) => ({
      chunkId: row.chunkId,
      documentId: row.documentId,
      filename: row.filename,
      chunkIndex: row.chunkIndex,
      content: row.content,
      sources: ['lexical'],
      lexicalScore: row.lexicalScore,
    }));
  }

  /**
   * 编号精确召回：只按完整 token 做数组重叠匹配，避免短编号命中长编号子串。
   * 查询里没有可识别编号时由调用方跳过，本方法也会直接返回空。
   */
  async retrieveExact(
    exactTokens: string[],
    userId: string,
    limit: number,
  ): Promise<RetrievalCandidate[]> {
    if (exactTokens.length === 0) {
      return [];
    }

    const rows = await this.prisma.$queryRaw<ExactRow[]>`
      SELECT dc."id" AS "chunkId",
             dc."documentId" AS "documentId",
             d."filename" AS "filename",
             dc."chunkIndex" AS "chunkIndex",
             dc."content" AS "content",
             (
               SELECT COUNT(*)
               FROM unnest(dc."exactTokens") AS token
               WHERE token = ANY(${exactTokens}::text[])
             ) AS "matchedCount"
      FROM "document_chunks" AS dc
      INNER JOIN "documents" AS d ON d."id" = dc."documentId"
      WHERE d."userId" = ${userId}
        AND d."status" = 'done'
        AND dc."exactTokens" && ${exactTokens}::text[]
      ORDER BY "matchedCount" DESC, dc."id" ASC
      LIMIT ${limit}
    `;

    return rows.map((row) => ({
      chunkId: row.chunkId,
      documentId: row.documentId,
      filename: row.filename,
      chunkIndex: row.chunkIndex,
      content: row.content,
      sources: ['exact'],
    }));
  }
}
