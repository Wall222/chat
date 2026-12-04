import { Logger } from '@nestjs/common';
import { BaseCallbackHandler } from '@langchain/core/callbacks/base';
import type { LLMResult } from '@langchain/core/outputs';

interface TokenUsage {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  input_tokens?: number;
  output_tokens?: number;
}

/**
 * LLM 调用用量回调：为每次模型调用记录耗时与 token 用量。
 *
 * 为什么挂在模型工厂而不是逐个调用点埋点？
 *   - 全项目只创建一个 ChatOpenAI 实例，构造时挂回调即可覆盖所有调用方
 *     （分类器、五个子 Agent、总结、压缩、多专家、Deep Agent）；
 *   - 回调只记录结构化数字，不记录 prompt / 用户原文，默认满足脱敏要求。
 *
 * 为什么不直接接 LangSmith？
 *   LangSmith 通过 LANGCHAIN_TRACING_V2 / LANGCHAIN_API_KEY 等环境变量启用，
 *   不需要改业务代码；本回调负责在本地日志里保留最小可观测信息，
 *   即使没有接入第三方平台也能定位「哪个模型调用慢、烧了多少 token」。
 */
export class LlmUsageCallbackHandler extends BaseCallbackHandler {
  name = 'llm-usage';

  private readonly logger = new Logger('LlmUsage');
  /** runId → 开始时间。用于计算单次调用耗时，结束时清理，避免无限增长。 */
  private readonly startedAt = new Map<string, number>();

  handleLLMStart(_llm: unknown, _prompts: string[], runId: string): void {
    this.startedAt.set(runId, Date.now());
  }

  handleLLMEnd(output: LLMResult, runId: string): void {
    const startedAt = this.startedAt.get(runId);
    this.startedAt.delete(runId);

    const usage = readTokenUsage(output);
    this.logger.log(
      `LLM 调用完成 durationMs=${startedAt ? Date.now() - startedAt : 'unknown'} promptTokens=${
        usage.promptTokens ?? 'n/a'
      } completionTokens=${usage.completionTokens ?? 'n/a'} totalTokens=${
        usage.totalTokens ?? 'n/a'
      }`,
    );
  }

  handleLLMError(error: Error, runId: string): void {
    this.startedAt.delete(runId);
    this.logger.warn(`LLM 调用失败：${error.message}`);
  }
}

/** 兼容不同供应商的字段命名（OpenAI 风格与 usage_metadata 风格）。 */
function readTokenUsage(output: LLMResult): TokenUsage {
  const raw = output.llmOutput?.tokenUsage as TokenUsage | undefined;

  return {
    promptTokens: raw?.promptTokens ?? raw?.input_tokens,
    completionTokens: raw?.completionTokens ?? raw?.output_tokens,
    totalTokens: raw?.totalTokens,
  };
}
