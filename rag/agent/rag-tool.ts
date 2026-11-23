import { tool, type StructuredTool } from '@langchain/core/tools';
import { z } from 'zod';

/**
 * 第十一章 11.10：把 RAG 检索问答包装成一个 LangChain Tool，供 Agent 调用。
 *
 * ── 为什么要「包装成工具」而不是直接在代码里调 ragAsk？───────────────
 * 模型本身不会执行任何代码，它只能根据工具的 name / description / schema 判断
 * 「要不要调、调哪个、传什么参数」。把 RAG 做成工具后，是否检索、检索几次，
 * 就交给 ReAct 循环里的模型动态决定——闲聊时不调、需要内部资料时才调，
 * 比「每次都无条件检索」更省 token、也更贴合语义。
 *
 * ── 依赖注入（deps）───────────────────────────────────────────────
 * 本文件刻意不 import 具体的 ragAsk / resolveBudgetAction 实现，而是让调用方通过
 * deps 传进来。好处有两个：
 *   1) 解耦：RAG 实现（本章前面的小节）与预算模块（第十章）各自独立演进，
 *      工具层只依赖它们的「结构契约」（下面几个 interface），不依赖具体文件路径；
 *   2) 可测：单测里直接塞两个 vi.fn() 假实现即可，完全不碰真实向量库/模型/预算。
 *
 * ── 关键约束 ──────────────────────────────────────────────────────
 *   - LangChain 工具的返回值最终会作为 ToolMessage 回填给模型，**必须是 string**，
 *     所以这里统一用 JSON.stringify 把结构化结果序列化；
 *   - 预算检查必须放在最前面——ragAsk 要跑向量检索 + 大模型生成，代价高，
 *     不能在「花完钱」之后才发现超预算，那就失去了预算控制的意义。
 */

// ─────────────────────────────────────────────────────────────────────
// 依赖契约：deps 里两个函数的结构类型
// ─────────────────────────────────────────────────────────────────────

/** 一条引用：RAG 答案来自哪份材料，便于「答案可溯源」。 */
export interface RagCitation {
  /** 来源标识（文件名 / 文档标题等）。 */
  source: string;
  /** 命中的原文片段（可选）。 */
  snippet?: string;
  /** 相似度分数（可选）。 */
  score?: number;
}

/** ragAsk 的结构化返回值：答案正文 + 引用列表。 */
export interface RagAnswer {
  answer: string;
  citations: RagCitation[];
}

/** ragAsk 的函数签名：问句 + 可选 topK。 */
export type RagAskFn = (
  question: string,
  options?: { topK?: number },
) => Promise<RagAnswer>;

/** 预算裁决结果：allow 放行，reject 拒绝。 */
export type BudgetAction = 'allow' | 'reject';

/**
 * 预算检查的入参。
 *
 * 为什么要把 topK 也传进去？预算模块需要据此估算这次检索的代价（检索条数越多、
 * 拼进上下文的 token 越多）。toolName 则用于区分不同工具的预算口径。
 */
export interface BudgetCheckInput {
  toolName: string;
  topK: number;
}

/** resolveBudgetAction 的函数签名：返回 allow / reject（允许同步或异步）。 */
export type ResolveBudgetActionFn = (
  input: BudgetCheckInput,
) => BudgetAction | Promise<BudgetAction>;

/** createRagTool 的依赖集合。 */
export interface RagToolDeps {
  /** 执行「检索 + 生成」的核心函数（真实实现由本章前面的小节提供）。 */
  ragAsk: RagAskFn;
  /** 预算裁决函数（真实实现由第十章预算模块提供）。 */
  resolveBudgetAction: ResolveBudgetActionFn;
}

// ─────────────────────────────────────────────────────────────────────
// 工具元信息
// ─────────────────────────────────────────────────────────────────────

/** 工具名：模型调用时回传的标识，保持与函数名一致便于排查。 */
export const RAG_TOOL_NAME = 'rag_ask';

/** topK 缺省值：检索 4 条最相近的文档块。 */
export const DEFAULT_RAG_TOP_K = 4;

/** topK 上限：防止模型给出超大值导致上下文与费用失控（与预算控制呼应）。 */
export const MAX_RAG_TOP_K = 20;

/**
 * 工具入参 schema。它会被转成 JSON Schema 发给模型，.describe() 的内容相当于
 * 告诉模型「这个字段该填什么」。
 */
const ragToolInputSchema = z.object({
  question: z
    .string()
    .describe('要在内部知识库中检索的自然语言问题，尽量保留用户原始表述'),
  topK: z
    .number()
    .int()
    .positive()
    .max(MAX_RAG_TOP_K)
    .optional()
    .describe(
      `检索的文档块数量，默认 ${DEFAULT_RAG_TOP_K}，上限 ${MAX_RAG_TOP_K}；一般无需显式指定`,
    ),
});

/**
 * 工具描述：LLM 完全靠它判断「该不该调」。
 *
 * 因此这里必须同时写清「适用」与「不适用」，否则模型容易在闲聊/通用问题上
 * 误调用本工具（既浪费预算、又会把无关的检索结果塞进上下文）。
 * 单测会断言描述里含有「不适用」这一关键词。
 */
const RAG_TOOL_DESCRIPTION = `基于项目内部知识库（需求规范、验收标准、约束说明、已上传文档等）做语义检索并给出带引用的答案。

适用：用户的问题需要依据内部资料作答时才调用，例如「登录密码有什么要求」「这个项目的验收标准是什么」「约束说明里怎么写的」。

不适用：闲聊、打招呼、表达情绪、与内部资料无关的通用常识或纯编程问题——这些场景请不要调用本工具，直接用你自己的知识回答即可。`;

// ─────────────────────────────────────────────────────────────────────
// 工厂函数
// ─────────────────────────────────────────────────────────────────────

/**
 * 创建一个「带预算检查的 RAG 工具」。
 *
 * 执行流程（严格按此顺序）：
 *   1) 解析 topK（缺省 DEFAULT_RAG_TOP_K）；
 *   2) 先做预算检查：reject 时立即返回 { error: 'budget_exceeded' }，**不调用 ragAsk**；
 *   3) allow 时才调用 ragAsk；
 *   4) 把 { answer, citations } 用 JSON.stringify 序列化成字符串返回。
 *
 * 为什么用工厂（返回工具实例）而不是导出一个模块级常量工具？
 *   因为工具需要持有 ragAsk / resolveBudgetAction 这两个依赖，而按项目约定
 *   「依赖由调用方注入」，用工厂可以在创建时把依赖闭包进去，同时让测试注入假实现。
 *
 * @param deps 依赖集合：ragAsk + resolveBudgetAction。
 * @returns 可直接放进 tools 数组、交给 model.bindTools / ToolNode 的工具。
 */
export function createRagTool(deps: RagToolDeps): StructuredTool {
  return tool(
    // 第一个参数是真正被执行的函数；入参已按 schema 校验，可直接使用。
    async ({ question, topK }): Promise<string> => {
      // 1) 解析 topK：模型没给就用缺省值。
      const resolvedTopK = topK ?? DEFAULT_RAG_TOP_K;

      // 2) 预算检查放最前：这是本工具与「昂贵操作」之间的唯一闸门。
      const action = await deps.resolveBudgetAction({
        toolName: RAG_TOOL_NAME,
        topK: resolvedTopK,
      });

      if (action === 'reject') {
        // 不抛异常，而是返回结构化错误字符串回填给模型：
        // 模型看到后可以自我纠正（例如改用已有知识作答，或提示用户稍后再试）。
        return JSON.stringify({ error: 'budget_exceeded' });
      }

      // 3) 预算放行，才执行昂贵的检索 + 生成。
      const result = await deps.ragAsk(question, { topK: resolvedTopK });

      // 4) 工具返回必须是 string，这里统一序列化；字段保持稳定结构，便于模型解析。
      return JSON.stringify({
        answer: result.answer,
        citations: result.citations,
      });
    },
    {
      name: RAG_TOOL_NAME,
      description: RAG_TOOL_DESCRIPTION,
      schema: ragToolInputSchema,
    },
  );
}
