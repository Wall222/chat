import type {
  RetrievalCandidate,
  RetrievalSource,
} from './retrieval.types.js';

/** 一条召回路线的有序结果（按该路线自身分数从高到低）。 */
export interface RankedList {
  source: RetrievalSource;
  candidates: RetrievalCandidate[];
}

export interface RrfOptions {
  /** RRF 常数，默认 60；越大越弱化「头部名次」的差异。 */
  k?: number;
  /** 候选池上限，默认 30。 */
  limit?: number;
  /**
   * 为编号精确匹配预留的入围名额（最多 3 个）。
   *
   * 编号匹配是强信号，但它的「匹配数量」不适合直接转成排名分数；
   * 预留名额保证这些片段一定进入候选池，最终是否成为答案证据仍由重排/模型判断。
   */
  reservedExact?: number;
}

const DEFAULT_RRF_K = 60;
const DEFAULT_LIMIT = 30;

/**
 * Reciprocal Rank Fusion（RRF）融合多路召回。
 *
 * 公式：score(chunk) = Σ 1 / (k + rank)，rank 从 1 开始。
 * 关键点：
 *   - 同一路先去重（同一条分片在同一路只计一次）；
 *   - 同一条分片在多路出现时累加贡献；
 *   - 只使用名次，不相加余弦相似度与词法原始分数（它们量纲不同）；
 *   - 同分时按稳定 chunkId 排序，保证结果可重复。
 */
export function fuseRankedLists(
  lists: RankedList[],
  options: RrfOptions = {},
): RetrievalCandidate[] {
  const k = options.k ?? DEFAULT_RRF_K;
  const limit = options.limit ?? DEFAULT_LIMIT;
  const reservedExact = options.reservedExact ?? 0;

  const merged = new Map<string, RetrievalCandidate>();
  const exactOrder: string[] = [];

  for (const list of lists) {
    const seen = new Set<string>();
    let rank = 0;

    for (const candidate of list.candidates) {
      if (seen.has(candidate.chunkId)) {
        continue;
      }
      seen.add(candidate.chunkId);
      rank += 1;

      const contribution = 1 / (k + rank);
      const existing = merged.get(candidate.chunkId);

      if (existing) {
        existing.rrfScore = (existing.rrfScore ?? 0) + contribution;
        existing.sources = unionSources(existing.sources, candidate.sources);
        // 保留各路线自己的原始分数，便于评测与排查。
        if (candidate.vectorScore !== undefined) {
          existing.vectorScore = candidate.vectorScore;
        }
        if (candidate.lexicalScore !== undefined) {
          existing.lexicalScore = candidate.lexicalScore;
        }
      } else {
        merged.set(candidate.chunkId, {
          ...candidate,
          sources: [...candidate.sources],
          rrfScore: contribution,
        });
      }

      if (list.source === 'exact' && exactOrder.length < reservedExact) {
        exactOrder.push(candidate.chunkId);
      }
    }
  }

  const reserved = exactOrder
    .map((id) => merged.get(id))
    .filter((candidate): candidate is RetrievalCandidate => candidate !== undefined);

  const reservedIds = new Set(reserved.map((candidate) => candidate.chunkId));
  const remaining = Array.from(merged.values())
    .filter((candidate) => !reservedIds.has(candidate.chunkId))
    .sort(compareCandidates);

  return [...reserved, ...remaining].slice(0, limit);
}

/** 按 RRF 分数降序、chunkId 升序的稳定比较器。 */
export function compareCandidates(
  left: RetrievalCandidate,
  right: RetrievalCandidate,
): number {
  const scoreDiff = (right.rrfScore ?? 0) - (left.rrfScore ?? 0);

  if (scoreDiff !== 0) {
    return scoreDiff;
  }

  return left.chunkId.localeCompare(right.chunkId);
}

function unionSources(
  current: RetrievalSource[],
  incoming: RetrievalSource[],
): RetrievalSource[] {
  const set = new Set<RetrievalSource>([...current, ...incoming]);
  return Array.from(set);
}
