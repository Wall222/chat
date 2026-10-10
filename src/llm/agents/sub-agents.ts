import { StringOutputParser } from '@langchain/core/output_parsers';
import type { ChatOpenAI } from '@langchain/openai';
import {
  analysisPrompt,
  clarifyPrompt,
  extractPrompt,
  riskPrompt,
  summaryPrompt,
} from '../prompts/requirement.prompts.js';

/**
 * 五个子 Agent 的依赖注入令牌。
 * 用 Symbol 保证唯一性，避免与其它 provider 的字符串名冲突（与 REQUIREMENT_CHAIN 同一套约定）。
 */
export const SUB_AGENTS = Symbol('SUB_AGENTS');

/**
 * 每个子 Agent 都是同构的 LCEL 链：prompt -> model -> StringOutputParser。
 *
 * 为什么统一用 StringOutputParser 而不是 withStructuredOutput？
 * 本场景刻意演示「提示词约束 JSON + 手工解析」这条更通用的路线：
 * 它不依赖模型的 function calling 能力，任何 OpenAI 兼容模型都能跑；
 * 代价是解析责任在我们自己身上，所以编排层必须对输出做兜底校验。
 *
 * 三段的类型流转是首尾相接的：
 *   输入变量对象 --(模板渲染)--> 消息数组 --(模型)--> AIMessage --(解析器)--> 纯字符串
 */
export function createExtractAgent(model: ChatOpenAI) {
  return extractPrompt.pipe(model).pipe(new StringOutputParser());
}

export function createClarifyAgent(model: ChatOpenAI) {
  return clarifyPrompt.pipe(model).pipe(new StringOutputParser());
}

export function createAnalysisAgent(model: ChatOpenAI) {
  return analysisPrompt.pipe(model).pipe(new StringOutputParser());
}

export function createRiskAgent(model: ChatOpenAI) {
  return riskPrompt.pipe(model).pipe(new StringOutputParser());
}

export function createSummaryAgent(model: ChatOpenAI) {
  return summaryPrompt.pipe(model).pipe(new StringOutputParser());
}

/**
 * 一次性构建整组 Agent。
 * 五个链共享同一个模型实例（模型在 model.factory.ts 里只创建一次），
 * 但每个链各自持有独立的提示词与解析器，互不影响。
 */
export function createSubAgents(model: ChatOpenAI) {
  return {
    extractAgent: createExtractAgent(model),
    clarifyAgent: createClarifyAgent(model),
    analysisAgent: createAnalysisAgent(model),
    riskAgent: createRiskAgent(model),
    summaryAgent: createSummaryAgent(model),
  };
}

/**
 * 用 ReturnType 从工厂函数反推类型，等价于 { extractAgent: RunnableSequence<...>, ... }。
 * 以后增删 Agent，这个类型会自动跟着变，不需要手写一长串泛型。
 */
export type SubAgents = ReturnType<typeof createSubAgents>;

/** 单个子 Agent 的类型（五个 Agent 结构同构，因此可以共用一个别名）。 */
export type SubAgent = ReturnType<typeof createExtractAgent>;
