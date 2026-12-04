import { describe, expect, it } from 'vitest';
import { fuseRankedLists } from './rrf.js';
import type { RetrievalCandidate } from './retrieval.types.js';

function candidate(
  chunkId: string,
  sources: RetrievalCandidate['sources'],
  extra: Partial<RetrievalCandidate> = {},
): RetrievalCandidate {
  return {
    chunkId,
    documentId: `doc-${chunkId}`,
    filename: 'test.txt',
    chunkIndex: 0,
    content: `content-${chunkId}`,
    sources,
    ...extra,
  };
}

describe('fuseRankedLists', () => {
  it('按 RRF 公式融合，并在多路出现时累加贡献', () => {
    const fused = fuseRankedLists(
      [
        {
          source: 'vector',
          candidates: [candidate('a', ['vector']), candidate('b', ['vector'])],
        },
        {
          source: 'lexical',
          candidates: [candidate('b', ['lexical']), candidate('c', ['lexical'])],
        },
      ],
      { k: 60, limit: 10 },
    );

    // b 在两路都出现：1/61 + 1/62，高于只在单路第一名的 a（1/61）。
    expect(fused.map((item) => item.chunkId)).toEqual(['b', 'a', 'c']);
    expect(fused[0]?.sources.sort()).toEqual(['lexical', 'vector']);
    expect(fused[0]?.rrfScore).toBeCloseTo(1 / 62 + 1 / 61, 6);
  });

  it('同一路内按 chunkId 去重，不重复计分', () => {
    const fused = fuseRankedLists(
      [
        {
          source: 'vector',
          candidates: [candidate('a', ['vector']), candidate('a', ['vector'])],
        },
      ],
      { k: 60, limit: 10 },
    );

    expect(fused).toHaveLength(1);
    expect(fused[0]?.rrfScore).toBeCloseTo(1 / 61, 6);
  });

  it('为编号精确匹配预留入围名额', () => {
    const fused = fuseRankedLists(
      [
        {
          source: 'vector',
          candidates: [candidate('v1', ['vector']), candidate('v2', ['vector'])],
        },
        {
          source: 'exact',
          candidates: [candidate('e1', ['exact'])],
        },
      ],
      { k: 60, limit: 10, reservedExact: 1 },
    );

    expect(fused[0]?.chunkId).toBe('e1');
    expect(fused.map((item) => item.chunkId)).toEqual(['e1', 'v1', 'v2']);
  });

  it('同分时按 chunkId 稳定排序', () => {
    const fused = fuseRankedLists(
      [
        {
          source: 'vector',
          candidates: [candidate('b', ['vector'])],
        },
        {
          source: 'lexical',
          candidates: [candidate('a', ['lexical'])],
        },
      ],
      { k: 60, limit: 10 },
    );

    expect(fused.map((item) => item.chunkId)).toEqual(['a', 'b']);
  });
});
