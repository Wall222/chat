import { Inject, Injectable } from '@nestjs/common';
import {
  LANGCHAIN_CONFIG,
} from '../llm/llm.service.js';
import type { LangChainConfig } from '../config/load-langchain-config.js';
import type { RetrievalCandidate } from './retrieval.types.js';

interface RerankResponseItem {
  index: number;
  score: number;
}

interface RerankResponse {
  results: RerankResponseItem[];
  model?: string;
}

/**
 * 本地 reranker 的 HTTP 客户端。
 *
 * 边界约定：
 *   - 只发送 query + 候选正文，模型服务不接触 userId、文件路径等元数据；
 *   - 模型返回的只是「输入索引 + 分数」，正文始终以数据库内容为准；
 *   - 超时/过载/响应非法一律抛错，由编排层**整体丢弃本次重排**并回退 RRF，
 *     不允许把部分重排分数与部分 RRF 分数混在一起排序。
 *
 * 本期不部署 Python 服务，只实现客户端与降级；RERANKER_BASE_URL 未配置时
 * `hybrid_rerank` 会降级为 RRF，并在诊断里标记 rerank 阶段失败。
 */
@Injectable()
export class RerankerService {
  constructor(
    @Inject(LANGCHAIN_CONFIG) private readonly config: LangChainConfig,
  ) {}

  /** 当前配置是否要求重排。 */
  get enabled(): boolean {
    return this.config.retrieval.mode === 'hybrid_rerank';
  }

  /**
   * 对候选做一次完整重排，返回按重排分数降序的新数组。
   *
   * @throws 网络错误、超时、非 2xx、结构非法、索引缺失/重复时抛出。
   */
  async rerank(
    query: string,
    candidates: RetrievalCandidate[],
  ): Promise<RetrievalCandidate[]> {
    if (candidates.length === 0) {
      return [];
    }

    const baseUrl = process.env.RERANKER_BASE_URL?.trim();

    if (!baseUrl) {
      throw new Error('RERANKER_BASE_URL 未配置');
    }

    const timeoutMs = this.config.retrieval.rerankTimeoutMs;
    const response = await fetch(`${baseUrl.replace(/\/$/, '')}/rerank`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        query,
        documents: candidates.map((candidate) => candidate.content),
      }),
      // Node 18+ 的 AbortSignal.timeout：到点直接取消请求，避免线程被慢服务占满。
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!response.ok) {
      throw new Error(`reranker 返回 ${response.status}`);
    }

    const payload: unknown = await response.json();
    const results = validateRerankResponse(payload, candidates.length);
    const byIndex = new Map(results.map((item) => [item.index, item.score]));

    return candidates
      .map((candidate, index) => ({
        ...candidate,
        rerankScore: byIndex.get(index),
      }))
      .sort((left, right) => {
        const diff = (right.rerankScore ?? 0) - (left.rerankScore ?? 0);
        // 同分时按 chunkId 稳定排序，保证评测可复现。
        return diff !== 0 ? diff : left.chunkId.localeCompare(right.chunkId);
      });
  }
}

/**
 * 校验模型服务响应：
 *   1) 必须是 { results: [{ index, score }] }；
 *   2) index 必须是 [0, count) 的整数且不重复；
 *   3) score 必须是有限数值；
 *   4) 必须完整覆盖输入索引（不能只返回前几个候选）。
 * 任何一条不满足都视为非法响应，让调用方回退完整 RRF。
 */
function validateRerankResponse(
  payload: unknown,
  count: number,
): RerankResponseItem[] {
  if (payload === null || typeof payload !== 'object') {
    throw new Error('reranker 响应不是对象');
  }

  const results = (payload as RerankResponse).results;

  if (!Array.isArray(results)) {
    throw new Error('reranker 响应缺少 results 数组');
  }

  const seen = new Set<number>();
  const validated: RerankResponseItem[] = [];

  for (const item of results) {
    if (item === null || typeof item !== 'object') {
      throw new Error('reranker results 含非法项');
    }

    const index = (item as RerankResponseItem).index;
    const score = (item as RerankResponseItem).score;

    if (!Number.isInteger(index) || index < 0 || index >= count) {
      throw new Error(`reranker 返回越界索引：${String(index)}`);
    }
    if (!Number.isFinite(score)) {
      throw new Error(`reranker 返回非数值分数：${String(score)}`);
    }
    if (seen.has(index)) {
      throw new Error(`reranker 返回重复索引：${index}`);
    }

    seen.add(index);
    validated.push({ index, score });
  }

  if (validated.length !== count) {
    throw new Error(
      `reranker 响应未覆盖全部候选：期望 ${count}，实际 ${validated.length}`,
    );
  }

  return validated;
}
