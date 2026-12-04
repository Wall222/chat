import { describe, expect, it, vi } from 'vitest';
import {
  createRagTool,
  DEFAULT_RAG_TOP_K,
  RAG_TOOL_NAME,
  type RagAskFn,
  type ResolveBudgetActionFn,
} from '../rag/agent/rag-tool.js';

/**
 * 第十一章 11.10「集成 Agent」的 mock-first 单元测试。
 *
 * 全部用例不发任何真实请求：
 *   - ragAsk 用 vi.fn() 假实现替代（不碰向量库 / 模型）；
 *   - resolveBudgetAction 用 vi.fn() 分别返回 allow / reject。
 * 之所以能这么简单地替换，是因为 createRagTool 采用了「依赖注入」设计——
 * 工具只依赖两个函数的结构契约，测试直接塞假实现即可。
 */

/** 构造一个假的 ragAsk：固定返回带引用的答案，并暴露 mock 以便断言调用情况。 */
function createMockRagAsk(): {
  ragAsk: RagAskFn;
  mock: ReturnType<typeof vi.fn>;
} {
  const mock = vi.fn().mockResolvedValue({
    answer: '密码至少 8 位，且必须复用统一认证中心。',
    citations: [
      { source: 'requirement-spec.md', snippet: '密码至少 8 位', score: 0.87 },
      { source: 'REQ-20240415-002.json', snippet: '必须复用统一认证中心' },
    ],
  });

  return { ragAsk: mock as unknown as RagAskFn, mock };
}

/** 构造一个假的预算裁决函数，可指定放行或拒绝。 */
function createMockBudget(action: 'allow' | 'reject'): {
  resolveBudgetAction: ResolveBudgetActionFn;
  mock: ReturnType<typeof vi.fn>;
} {
  const mock = vi.fn().mockReturnValue(action);
  return {
    resolveBudgetAction: mock as unknown as ResolveBudgetActionFn,
    mock,
  };
}

describe('11.10 集成 Agent', () => {
  it('预算 allow 时，工具调用返回的 JSON 含 answer 与 citations', async () => {
    const { ragAsk, mock: ragAskMock } = createMockRagAsk();
    const { resolveBudgetAction, mock: budgetMock } = createMockBudget('allow');
    const ragTool = createRagTool({ ragAsk, resolveBudgetAction });

    // 工具返回的一定是字符串（ToolMessage 的要求），因此解析后再断言结构。
    const raw = await ragTool.invoke({
      question: '登录密码有什么要求？',
      topK: 3,
    });
    const parsed = JSON.parse(String(raw)) as {
      answer: string;
      citations: Array<{ source: string }>;
    };

    expect(parsed.answer).toContain('密码至少 8 位');
    expect(parsed.citations).toHaveLength(2);
    expect(parsed.citations[0].source).toBe('requirement-spec.md');

    // 预算检查带着工具名与 topK 先行；随后 ragAsk 收到问句与解析后的 topK。
    expect(budgetMock).toHaveBeenCalledWith({ toolName: RAG_TOOL_NAME, topK: 3 });
    expect(ragAskMock).toHaveBeenCalledWith('登录密码有什么要求？', { topK: 3 });
  });

  it('预算 reject 时，返回 { error: budget_exceeded } 且不调用 ragAsk', async () => {
    const { ragAsk, mock: ragAskMock } = createMockRagAsk();
    const { resolveBudgetAction } = createMockBudget('reject');
    const ragTool = createRagTool({ ragAsk, resolveBudgetAction });

    const raw = await ragTool.invoke({ question: '登录密码有什么要求？' });
    const parsed = JSON.parse(String(raw)) as { error: string };

    expect(parsed.error).toBe('budget_exceeded');
    // 关键：预算被拒时绝不能触发昂贵的 ragAsk——预算检查必须发生在最前面。
    expect(ragAskMock).not.toHaveBeenCalled();
  });

  it('工具描述包含「不适用」关键词，避免 LLM 在闲聊场景误调用', () => {
    const { ragAsk } = createMockRagAsk();
    const { resolveBudgetAction } = createMockBudget('allow');
    const ragTool = createRagTool({ ragAsk, resolveBudgetAction });

    // description 是 LLM 判断「该不该调」的唯一依据，必须同时写明适用与不适用。
    expect(ragTool.description).toContain('不适用');
    expect(ragTool.description).toContain('适用');
    expect(ragTool.name).toBe(RAG_TOOL_NAME);
    // 顺带确认缺省 topK 常量可被外部引用（供上层估算预算时复用）。
    expect(DEFAULT_RAG_TOP_K).toBeGreaterThan(0);
  });
});
