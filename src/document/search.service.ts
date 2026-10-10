import { BadRequestException, Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import { DocumentEmbeddingService } from './embedding.service.js';
import { toVectorLiteral } from './vector.util.js';

/**
 * 单条检索结果：分片正文 + 相似度分数。
 * score 越大越相似（见下方对 `<=>` 的换算说明）。
 */
export interface SearchResult {
  content: string;
  score: number;
}

/** 未指定 topK 时的默认返回条数。 */
const DEFAULT_TOP_K = 5;

/**
 * topK 上限。
 * 为什么要夹一个上限？topK 来自请求体，属于不可信输入：
 * 不限制的话，一个 topK=1000000 的请求会强行让数据库排序并返回海量行，
 * 既是资源放大的攻击面，也会拖垮响应。上限是一种廉价的自我保护。
 */
const MAX_TOP_K = 50;

/**
 * SearchService —— 基于 pgvector 的语义检索。
 *
 * 与第四章基于 MemoryVectorStore 的向量检索的区别：
 *   - MemoryVectorStore 把向量放在进程内存里，重启即丢、无法按用户隔离；
 *   - 本服务把向量持久化在 PostgreSQL 的 document_chunks.embedding（pgvector 类型）中，
 *     并通过 JOIN documents 在 SQL 层完成「用户隔离」，天然支持多用户与重启存活。
 *
 * 检索链路：
 *   query 文本 → embedTexts 得到 384 维查询向量 → pgvector `<=>` 计算余弦距离
 *   → 按距离升序取 topK → 换算成相似度分数返回。
 */
@Injectable()
export class SearchService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly embeddings: DocumentEmbeddingService,
  ) {}

  /**
   * 语义检索：返回与 query 最相近的 topK 个分片。
   *
   * @param query  用户查询文本。
   * @param userId 当前登录用户 id：**从 JWT 取得**，用于在 SQL 层过滤文档归属，
   *               客户端无法通过参数读别人的内容。
   * @param topK   返回条数（默认 5，自动收敛到 1..50）。
   */
  async similaritySearch(
    query: string,
    userId: string,
    topK?: number,
  ): Promise<SearchResult[]> {
    const normalizedQuery = query.trim();

    if (!normalizedQuery) {
      // 空查询会退化成「随机取几条」，没有语义价值，直接在入口拒绝。
      throw new BadRequestException('query 不能为空');
    }

    const limit = normalizeTopK(topK);

    // 1) 把查询文本转成与入库分片同空间的 384 维向量（同一模型、同样的归一化）。
    const [vector] = await this.embeddings.embedTexts([normalizedQuery]);
    const literal = toVectorLiteral(vector);

    // 2) 用原生 SQL 走 pgvector：
    //    - `<=>` 是「余弦距离」运算符（0 表示方向完全一致，越小越相似），
    //      因此 ORDER BY 用升序、最相似的排最前；
    //    - 返回给前端的 score 用 `1 - 距离` 换算成「余弦相似度」（越大越相似），
    //      与第四章 VectorStoreService 的 score 语义保持一致，便于前端统一理解；
    //    - INNER JOIN documents 并按 d."userId" 过滤，把「用户隔离」下沉到数据库，
    //      避免把过滤逻辑留在应用层而漏掉某个入口。
    return this.prisma.$queryRaw<SearchResult[]>`
      SELECT dc."content" AS content,
             1 - (dc."embedding" <=> ${literal}::vector) AS score
      FROM "document_chunks" AS dc
      INNER JOIN "documents" AS d ON d."id" = dc."documentId"
      WHERE d."userId" = ${userId}
      ORDER BY dc."embedding" <=> ${literal}::vector
      LIMIT ${limit}
    `;
  }
}

/** 把外部传入的 topK 收敛成合法整数：非数字→默认值，过小→1，过大→上限。 */
function normalizeTopK(topK: number | undefined): number {
  if (typeof topK !== 'number' || !Number.isFinite(topK)) {
    return DEFAULT_TOP_K;
  }

  const floored = Math.floor(topK);

  if (floored < 1) {
    return 1;
  }

  return Math.min(floored, MAX_TOP_K);
}
