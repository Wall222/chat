import { AIMessage, HumanMessage } from '@langchain/core/messages';
import type { ChatOpenAI } from '@langchain/openai';
import { describe, expect, it, vi } from 'vitest';
import type { SubAgents } from '../agents/sub-agents.js';
import {
  createAnalysisGraph,
  routeByIntent,
  runAnalysisGraph,
  type AgentPayload,
  type AnalysisIntent,
  type AnalysisNodeRun,
} from './requirement-analysis-graph.js';

/**
 * 需求分析图（含意图路由 + ReAct 分析子图）的单元测试。
 *
 * 全程用「假 Agent + 假模型」替代真实模型，因此不发任何外部请求，
 * 又能精确断言「意图分叉是否走对路径」「子图是否把结论写回 analysisResult」。
 */

const extractedPayload: AgentPayload = { goal: '实现登录', actors: ['用户'] };
const clarifyPayload: AgentPayload = {
  needsClarification: false,
  questions: [],
  reasons: [],
};
const riskPayload: AgentPayload = { risks: [], overallLevel: '低' };
const summaryMarkdown = '# 需求分析报告\n\n结论：可行。';
const analysisMarkdown =
  '## 功能分解\n- 登录\n## 用户故事\n作为用户…\n## 验收标准\n- 密码≥8位\n## 技术复杂度评估\n中';
const handlerReply = '这是直答回复。';

/** 构造五个同构的假 Agent（返回 mock 与转型后的 SubAgents 视图）。 */
function createFakeAgents() {
  const fake = {
    extractAgent: {
      invoke: vi.fn().mockResolvedValue(JSON.stringify(extractedPayload)),
    },
    clarifyAgent: {
      invoke: vi.fn().mockResolvedValue(JSON.stringify(clarifyPayload)),
    },
    analysisAgent: {
      invoke: vi.fn().mockResolvedValue('{"unused":true}'),
    },
    riskAgent: {
      invoke: vi.fn().mockResolvedValue(JSON.stringify(riskPayload)),
    },
    summaryAgent: {
      invoke: vi.fn().mockResolvedValue(summaryMarkdown),
    },
  };

  return { fake, agents: fake as unknown as SubAgents };
}

/**
 * 构造假模型，一次满足三种用途：
 *   - withStructuredOutput → 意图分类（返回 { intent, reasoning }）；
 *   - invoke               → query/chat 直答（返回 AIMessage）；
 *   - bindTools(...).invoke→ ReAct 子图的 agentNode（这里固定返回一段分析文本，且不含 tool_calls，
 *     使子图直接走 agent → finalize，跳过工具）。
 */
function createFakeModel(intent: AnalysisIntent) {
  const structuredInvoke = vi
    .fn()
    .mockResolvedValue({ intent, reasoning: '测试固定意图' });
  const handlerInvoke = vi.fn().mockResolvedValue(new AIMessage(handlerReply));
  const boundInvoke = vi
    .fn()
    .mockResolvedValue(new AIMessage(analysisMarkdown));

  const model = {
    withStructuredOutput: vi.fn(() => ({ invoke: structuredInvoke })),
    invoke: handlerInvoke,
    bindTools: vi.fn(() => ({ invoke: boundInvoke })),
  } as unknown as ChatOpenAI;

  return { model, structuredInvoke, handlerInvoke, boundInvoke };
}

describe('RequirementAnalysisGraph', () => {
  it('analyze 意图：分析链经 ReAct 子图，结论写入 analysisResult', async () => {
    const { agents } = createFakeAgents();
    const { model, boundInvoke } = createFakeModel('analyze');
    const runs: AnalysisNodeRun[] = [];

    const graph = createAnalysisGraph({ model, agents }, (run) =>
      runs.push(run),
    );
    const state = await graph.invoke({
      messages: [new HumanMessage('我要做一个登录功能')],
    });

    expect(state.intent).toBe('analyze');
    // 子图结论写回主图 State。
    expect(state.analysisResult).toBe(analysisMarkdown);
    // 本次子图未调用任何工具。
    expect(state.toolLoopCount).toBe(0);
    expect(boundInvoke).toHaveBeenCalledTimes(1);
    expect(state.extracted).toEqual(extractedPayload);
    expect(state.clarified).toEqual(clarifyPayload);
    expect(state.risk).toEqual(riskPayload);
    expect(state.summary).toBe(summaryMarkdown);

    expect(runs.map((run) => run.agent)).toEqual([
      'classifier',
      'extract',
      'clarify',
      'analysis',
      'risk',
      'summary',
    ]);
    expect(runs.every((run) => run.status === 'succeeded')).toBe(true);
  });

  it('query 意图：走 queryHandler，业务字段保持 undefined 且 summary 兼容', async () => {
    const { fake, agents } = createFakeAgents();
    const { model, handlerInvoke } = createFakeModel('query');
    const runs: AnalysisNodeRun[] = [];

    const graph = createAnalysisGraph({ model, agents }, (run) =>
      runs.push(run),
    );
    const state = await graph.invoke({
      messages: [new HumanMessage('查询 REQ-20240315-001 的当前状态')],
    });

    expect(state.intent).toBe('query');
    expect(state.queryResponse).toBe(handlerReply);
    expect(state.summary).toBe(handlerReply);
    expect(state.analysisResult).toBeUndefined();
    expect(state.extracted).toBeUndefined();
    expect(state.risk).toBeUndefined();
    expect(fake.extractAgent.invoke).not.toHaveBeenCalled();
    expect(handlerInvoke).toHaveBeenCalledTimes(1);

    expect(runs.map((run) => run.agent)).toEqual(['classifier', 'query']);
  });

  it('chat 意图：走 chatHandler，业务节点不触发', async () => {
    const { fake, agents } = createFakeAgents();
    const { model } = createFakeModel('chat');
    const runs: AnalysisNodeRun[] = [];

    const graph = createAnalysisGraph({ model, agents }, (run) =>
      runs.push(run),
    );
    const state = await graph.invoke({
      messages: [new HumanMessage('你好，今天天气不错')],
    });

    expect(state.intent).toBe('chat');
    expect(state.chatResponse).toBe(handlerReply);
    expect(state.extracted).toBeUndefined();
    expect(fake.extractAgent.invoke).not.toHaveBeenCalled();
    expect(runs.map((run) => run.agent)).toEqual(['classifier', 'chat']);
  });

  it('分类器异常时降级为关键词匹配（含需求编号 → query）', async () => {
    const { agents } = createFakeAgents();
    const { model, structuredInvoke } = createFakeModel('analyze');
    structuredInvoke.mockRejectedValue(new Error('模型不可用'));

    const graph = createAnalysisGraph({ model, agents });
    const state = await graph.invoke({
      messages: [new HumanMessage('查询 REQ-20240315-001 的当前状态')],
    });

    expect(state.intent).toBe('query');
    expect(state.queryResponse).toBe(handlerReply);
  });

  it('analyze 链上 Agent 输出非法 JSON 时，节点上报失败并向上抛出', async () => {
    const { fake, agents } = createFakeAgents();
    const { model } = createFakeModel('analyze');
    fake.extractAgent.invoke.mockResolvedValue('这不是 JSON');
    const runs: AnalysisNodeRun[] = [];

    const graph = createAnalysisGraph({ model, agents }, (run) =>
      runs.push(run),
    );

    await expect(
      graph.invoke({ messages: [new HumanMessage('需求')] }),
    ).rejects.toThrow('extract Agent 输出不是合法 JSON');

    expect(runs.map((run) => run.agent)).toEqual(['classifier', 'extract']);
    expect(runs.at(-1)).toMatchObject({ agent: 'extract', status: 'failed' });
  });

  it('runAnalysisGraph(input, deps) 便捷入口可用', async () => {
    const { agents } = createFakeAgents();
    const { model } = createFakeModel('analyze');

    const output = await runAnalysisGraph('我要做一个登录功能', {
      model,
      agents,
    });

    expect(output.intent).toBe('analyze');
    expect(output.analysisResult).toBe(analysisMarkdown);
    expect(output.summary).toBe(summaryMarkdown);
  });

  it('routeByIntent 按 intent 返回对应节点名', () => {
    expect(routeByIntent({ intent: 'analyze' } as never)).toBe('extractStep');
    expect(routeByIntent({ intent: 'query' } as never)).toBe('queryHandler');
    expect(routeByIntent({ intent: 'chat' } as never)).toBe('chatHandler');
  });
});
