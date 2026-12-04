import { afterEach, describe, expect, it, vi } from 'vitest';
import { RerankerService } from './reranker.service.js';
import type { RetrievalCandidate } from './retrieval.types.js';

const config = {
  retrieval: { mode: 'hybrid_rerank', rerankTimeoutMs: 1000 },
};

function candidate(chunkId: string): RetrievalCandidate {
  return {
    chunkId,
    documentId: `doc-${chunkId}`,
    filename: 'test.txt',
    chunkIndex: 0,
    content: `content-${chunkId}`,
    sources: ['vector'],
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('RerankerService', () => {
  it('按模型返回的 index/score 重排，并使用数据库正文', async () => {
    vi.stubEnv('RERANKER_BASE_URL', 'http://reranker:8000');
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        results: [
          { index: 0, score: 0.1 },
          { index: 1, score: 0.9 },
        ],
      }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const service = new RerankerService(config as never);
    const ranked = await service.rerank('登录需求', [
      candidate('a'),
      candidate('b'),
    ]);

    expect(ranked.map((item) => item.chunkId)).toEqual(['b', 'a']);
    expect(ranked[0]?.rerankScore).toBe(0.9);
    // 只发送 query + 正文，不泄露 userId/文件路径等元数据。
    expect(fetchMock).toHaveBeenCalledWith(
      'http://reranker:8000/rerank',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          query: '登录需求',
          documents: ['content-a', 'content-b'],
        }),
      }),
    );
  });

  it('响应未覆盖全部候选时抛错，由上层回退 RRF', async () => {
    vi.stubEnv('RERANKER_BASE_URL', 'http://reranker:8000');
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ results: [{ index: 0, score: 0.5 }] }),
      }),
    );

    const service = new RerankerService(config as never);

    await expect(
      service.rerank('q', [candidate('a'), candidate('b')]),
    ).rejects.toThrow('未覆盖全部候选');
  });

  it('模型服务非 2xx 时抛错', async () => {
    vi.stubEnv('RERANKER_BASE_URL', 'http://reranker:8000');
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 503,
        json: async () => ({}),
      }),
    );

    const service = new RerankerService(config as never);

    await expect(service.rerank('q', [candidate('a')])).rejects.toThrow(
      'reranker 返回 503',
    );
  });

  it('未配置服务地址时抛错，触发降级', async () => {
    const service = new RerankerService(config as never);

    await expect(service.rerank('q', [candidate('a')])).rejects.toThrow(
      'RERANKER_BASE_URL 未配置',
    );
  });
});
