import { BadRequestException, Inject, Injectable, Logger } from '@nestjs/common';
import { LANGCHAIN_CONFIG } from '../llm/llm.service.js';
import type { LangChainConfig } from '../config/load-langchain-config.js';
import { extractExactTokens } from './lexical-tokenizer.js';
import { LexicalRetrieverService } from './lexical-retriever.service.js';
import { RerankerService } from './reranker.service.js';
import { fuseRankedLists, type RankedList } from './rrf.js';
import type {
  HybridSearchResult,
  RetrievalCandidate,
  RetrievalDiagnostics,
  RetrievalFailureStage,
  RetrievalSource,
  SearchResult,
} from './retrieval.types.js';
import { VectorRetrieverService } from './vector-retriever.service.js';

// 兼容旧调用方：SearchResult 仍从本模块导出。
export type { SearchResult } from './retrieval.types.js';

/** 未指定 topK 时的默认返回条数。 */
const DEFAULT_TOP_K = 5;

/**
 * topK 上限。
 * topK 来自请求体，属于不可信输入：不限制会让数据库排序并返回海量行，
 * 既是资源放大的攻击面，也会拖垮响应。上限是一种廉价的自我保护。
 */
const MAX_TOP_K = 50;

/** 编号精确匹配预留的入围名额上限。 */
const MAX_RESERVED_EXACT = 3;

/**
 * 文档检索编排：保留旧 similaritySearch 作为向量基线，新增 search() 支持混合检索。
 *
 * search() 的执行顺序（与设计稿一致）：
 *   query + userId
 *     → 向量 Top20 / 词法 Top20 / 编号 Top10（独立执行、独立失败）
 *     → chunkId 去重 + RRF 融合（候选上限 30）
 *     → 可选本地重排（整次成功才采用，失败完整回退 RRF）
 *     → 补算兼容余弦分数 → finalTopK
 *
 * 关键原则：
 *   - 所有路线在 SQL 阶段就按 userId 与 status='done' 过滤；
 *   - 单路失败只标记 degraded，全部失败才明确报错；
 *   - 重排与 RRF 分数不混用；
 *   - 普通接口不返回完整诊断，日志/评测才用 diagnostics。
 */
@Injectable()
export class SearchService {
  private readonly logger = new Logger(SearchService.name);

  constructor(
    private readonly vectorRetriever: VectorRetrieverService,
    private readonly lexicalRetriever: LexicalRetrieverService,
    private readonly reranker: RerankerService,
    @Inject(LANGCHAIN_CONFIG) private readonly config: LangChainConfig,
  ) {}

  /**
   * 兼容基线：纯向量检索，返回 content + 余弦相似度。
   * 保留原方法名与字段语义，老调用方无需改动。
   */
  async similaritySearch(
    query: string,
    userId: string,
    topK?: number,
  ): Promise<SearchResult[]> {
    const normalizedQuery = normalizeQuery(query);
    const limit = normalizeTopK(topK);
    const vectorLiteral = await this.vectorRetriever.embedQuery(normalizedQuery);
    const candidates = await this.vectorRetriever.retrieve(
      vectorLiteral,
      userId,
      limit,
    );

    return candidates.map((candidate) => toSearchResult(candidate));
  }

  /**
   * 混合检索入口：按配置模式选择向量基线 / RRF 融合 / RRF + 重排。
   *
   * @throws BadRequestException 查询为空。
   * @throws Error 所有启用的召回路线都失败（不返回伪装的空知识库结果）。
   */
  async search(
    query: string,
    userId: string,
    finalTopK?: number,
  ): Promise<HybridSearchResult> {
    const normalizedQuery = normalizeQuery(query);
    const topK = normalizeTopK(finalTopK ?? this.config.retrieval.topK);
    const mode = this.config.retrieval.mode;
    const startedAt = Date.now();
    const failureStages: RetrievalFailureStage[] = [];
    const timings: RetrievalDiagnostics['timings'] = { totalMs: 0 };

    // 查询向量只嵌入一次，供向量召回与最终的兼容分数补算复用。
    const vectorLiteral = await this.vectorRetriever.embedQuery(normalizedQuery);

    // 基线模式：不跑词法/编号，行为与旧版完全一致。
    if (mode === 'vector') {
      const vectorStart = Date.now();
      const candidates = await this.vectorRetriever.retrieve(
        vectorLiteral,
        userId,
        topK,
      );
      timings.vectorMs = Date.now() - vectorStart;
      timings.totalMs = Date.now() - startedAt;

      return {
        documents: candidates.map((candidate) => toSearchResult(candidate)),
        diagnostics: {
          mode,
          degraded: false,
          failureStages: [],
          candidateCount: candidates.length,
          returnedCount: candidates.length,
          timings,
        },
      };
    }

    const exactTokens = extractExactTokens(normalizedQuery);
    const tasks: Array<{
      source: RetrievalSource;
      run: () => Promise<RetrievalCandidate[]>;
    }> = [
      {
        source: 'vector',
        run: () =>
          this.vectorRetriever.retrieve(
            vectorLiteral,
            userId,
            this.config.retrieval.vectorTopK,
          ),
      },
      {
        source: 'lexical',
        run: () =>
          this.lexicalRetriever.retrieveLexical(
            normalizedQuery,
            userId,
            this.config.retrieval.lexicalTopK,
          ),
      },
    ];

    // 没有可识别编号时完全不发起第三路查询，避免无意义扫描。
    if (exactTokens.length > 0) {
      tasks.push({
        source: 'exact',
        run: () =>
          this.lexicalRetriever.retrieveExact(
            exactTokens,
            userId,
            this.config.retrieval.exactTopK,
          ),
      });
    }

    // allSettled：单路失败保留其余路线，符合「局部降级、整体可用」。
    const settled = await Promise.allSettled(
      tasks.map(async (task) => {
        const routeStartedAt = Date.now();
        const candidates = await task.run();
        return {
          source: task.source,
          candidates,
          ms: Date.now() - routeStartedAt,
        };
      }),
    );

    const lists: RankedList[] = [];

    settled.forEach((result, index) => {
      const task = tasks[index];

      if (result.status === 'fulfilled') {
        lists.push({
          source: result.value.source,
          candidates: result.value.candidates,
        });
        assignTiming(timings, result.value.source, result.value.ms);
        return;
      }

      failureStages.push(task.source);
      this.logger.warn(
        `${task.source} 召回失败：${toErrorMessage(result.reason)}`,
      );
    });

    if (lists.length === 0) {
      // 所有路线都失败：明确失败，让上层决定是否降级为空上下文，
      // 而不是返回一个看起来像「知识库没有答案」的空数组。
      throw new Error('所有文档召回路线均失败');
    }

    const fused = fuseRankedLists(lists, {
      k: this.config.retrieval.rrfK,
      limit: this.config.retrieval.candidateLimit,
      reservedExact:
        exactTokens.length > 0
          ? Math.min(MAX_RESERVED_EXACT, this.config.retrieval.candidateLimit)
          : 0,
    });

    let ranked = fused;

    if (mode === 'hybrid_rerank' && fused.length > 0) {
      const rerankStartedAt = Date.now();
      try {
        ranked = await this.reranker.rerank(normalizedQuery, fused);
      } catch (error) {
        // 整次重排结果丢弃，回退完整 RRF；不允许部分重排 + 部分 RRF 混排。
        failureStages.push('rerank');
        this.logger.warn(`重排失败，回退 RRF：${toErrorMessage(error)}`);
      }
      timings.rerankMs = Date.now() - rerankStartedAt;
    }

    const finalCandidates = ranked.slice(0, topK);

    try {
      await this.vectorRetriever.attachVectorScores(vectorLiteral, finalCandidates);
    } catch (error) {
      // 补算只影响展示字段，不改变已选结果；score 保持 null。
      failureStages.push('score');
      this.logger.warn(`补算余弦分数失败：${toErrorMessage(error)}`);
    }

    timings.totalMs = Date.now() - startedAt;

    const diagnostics: RetrievalDiagnostics = {
      mode,
      degraded: failureStages.length > 0,
      failureStages,
      candidateCount: fused.length,
      returnedCount: finalCandidates.length,
      timings,
    };

    return {
      documents: finalCandidates.map((candidate) => toSearchResult(candidate)),
      diagnostics,
    };
  }
}

/** 查询文本校验：空查询没有语义价值，在入口直接拒绝。 */
function normalizeQuery(query: string): string {
  const normalized = query.trim();

  if (!normalized) {
    throw new BadRequestException('query 不能为空');
  }

  return normalized;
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

/**
 * 候选 → 对外结果。
 * score 优先使用真实余弦相似度；没有时保持 null，不用 RRF/重排分数伪装。
 */
function toSearchResult(candidate: RetrievalCandidate): SearchResult {
  return {
    content: candidate.content,
    score: candidate.vectorScore ?? null,
    chunkId: candidate.chunkId,
    documentId: candidate.documentId,
    filename: candidate.filename,
    chunkIndex: candidate.chunkIndex,
    sources: candidate.sources,
    vectorScore: candidate.vectorScore ?? null,
    lexicalScore: candidate.lexicalScore,
    rrfScore: candidate.rrfScore,
    rerankScore: candidate.rerankScore,
  };
}

function assignTiming(
  timings: RetrievalDiagnostics['timings'],
  source: RetrievalSource,
  ms: number,
): void {
  switch (source) {
    case 'vector':
      timings.vectorMs = ms;
      break;
    case 'lexical':
      timings.lexicalMs = ms;
      break;
    case 'exact':
      timings.exactMs = ms;
      break;
  }
}

function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
