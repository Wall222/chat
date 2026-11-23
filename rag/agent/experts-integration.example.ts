import type { StructuredToolInterface } from '@langchain/core/tools';
import {
  checkConflictsTool,
  searchRequirementTool,
} from '../../src/llm/tools/analysis.tools.js';
import { createRagTool, type RagToolDeps } from './rag-tool.js';

/**
 * 【接入示例，不表示主图已经集成】
 *
 * 本文件是「把 RAG 工具接进 Functional Expert 工具池」的教学示例，
 * 刻意新建在 rag/agent/ 下，**不修改**既有的 src/llm/graph/experts.ts。
 * 真正的主图（experts.ts 里的 createFunctionalExpert / Supervisor 子图）
 * 目前仍只用 searchRequirementTool + checkConflictsTool，尚未接入 RAG——
 * 否则本次改动就会到处扩散，违背「先隔离演示、再决定是否集成」的原则。
 *
 * ── 接入点在哪？────────────────────────────────────────────────────
 * experts.ts 中功能专家的工具是写死在 createFunctionalExpert 里的：
 *
 *   export function createFunctionalExpert(model: ChatOpenAI) {
 *     return createExpertSubGraph({
 *       model,
 *       tools: [searchRequirementTool, checkConflictsTool],   // ← 就是这一行
 *       systemPrompt: FUNCTIONAL_EXPERT_PROMPT,
 *       outputField: 'functionalResult',
 *       label: EXPERT_LABEL.functional,
 *     });
 *   }
 *
 * 若将来要真接入，只需把上面那行换成 buildFunctionalExpertTools(deps)，
 * 即：把下面这个函数的返回值塞进 tools 数组。除此之外：
 *   - 提示词的「可用工具」小节要补一句 rag_ask 的用法；
 *   - supervisor 的专家提示词/路由无需改动（工具是专家内部的事）。
 */

/**
 * 构建功能专家的完整工具池：既有分析工具 + RAG 检索工具。
 *
 * 描述性函数名（build…Tools）比散落的数组字面量更清晰，也方便单测直接断言
 * 「工具池里是否包含 rag_ask」。
 *
 * @param deps RAG 工具所需的依赖（ragAsk + resolveBudgetAction）。
 * @returns 可直接交给 model.bindTools / ToolNode 的工具数组。
 */
export function buildFunctionalExpertTools(
  deps: RagToolDeps,
): StructuredToolInterface[] {
  return [
    // 既有工具：查需求详情、查冲突（保持与原 experts.ts 完全一致）。
    searchRequirementTool,
    checkConflictsTool,
    // 新增工具：基于内部知识库的 RAG 检索问答（自带预算检查）。
    createRagTool(deps),
  ];
}
