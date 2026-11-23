/**
 * 混合检索的公共类型。
 *
 * 为什么单独抽一个文件？
 *   向量召回、词法召回、RRF 融合、重排、编排层都要传递同一组候选结构；
 *   把结构定义收在一处，避免「这个服务返回 content/score、那个服务返回 chunkId」
 *   的字段漂移，也让 SearchResult 的兼容字段（score）有唯一解释。
 */

/** 一条候选来自哪条召回路线；同一条分片可能同时来自多条路线。 */
export type RetrievalSource = 'vector' | 'lexical' | 'exact';

/** 检索模式：纯向量基线 / 多路召回融合 / 融合后再本地重排。 */
export type RetrievalMode = 'vector' | 'hybrid' | 'hybrid_rerank';

/** 降级发生在哪个阶段；用于日志与评测，不向普通客户端暴露完整诊断。 */
export type RetrievalFailureStage =
  | 'vector'
  | 'lexical'
  | 'exact'
  | 'rerank'
  | 'score';

/** 召回阶段的统一候选结构。 */
export interface RetrievalCandidate {
  chunkId: string;
  documentId: string;
  filename: string;
  chunkIndex: number;
  content: string;
  sources: RetrievalSource[];
  /** 余弦相似度；混合检索时对最终入选但不在向量 TopK 的片段做补算。 */
  vectorScore?: number | null;
  /** PostgreSQL 全文检索的 ts_rank_cd 分数，不是 BM25，也不与余弦分数相加。 */
  lexicalScore?: number;
  /** RRF 融合分数；仅用于排序，不代表概率。 */
  rrfScore?: number;
  /** 本地 cross-encoder 重排分数；与 RRF 分数不混用。 */
  rerankScore?: number;
}

/** 单次检索的诊断信息；仅供内部评测/日志，普通接口不返回完整内容。 */
export interface RetrievalDiagnostics {
  mode: RetrievalMode;
  degraded: boolean;
  failureStages: RetrievalFailureStage[];
  candidateCount: number;
  returnedCount: number;
  timings: {
    totalMs: number;
    vectorMs?: number;
    lexicalMs?: number;
    exactMs?: number;
    rerankMs?: number;
  };
}

/**
 * 对外检索结果：保留旧的 content/score 语义作为兼容基线，
 * 同时补充可溯源的 chunkId/documentId/filename/chunkIndex 与来源标记。
 *
 * score 允许为 null：混合检索最终入选的片段可能不在向量 TopK，
 * 且补算余弦分数失败时，不能用 0 或重排分数伪装成相似度。
 */
export interface SearchResult {
  content: string;
  score: number | null;
  chunkId?: string;
  documentId?: string;
  filename?: string;
  chunkIndex?: number;
  sources?: RetrievalSource[];
  vectorScore?: number | null;
  lexicalScore?: number;
  rrfScore?: number;
  rerankScore?: number;
}

/** search() 的返回：结果 + 诊断。 */
export interface HybridSearchResult {
  documents: SearchResult[];
  diagnostics: RetrievalDiagnostics;
}
