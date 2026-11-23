import {
  AIMessage,
  AIMessageChunk,
  HumanMessage,
  type BaseMessage,
} from '@langchain/core/messages';
import { tool } from '@langchain/core/tools';
import { END, MemorySaver } from '@langchain/langgraph';
import type { ChatOpenAI } from '@langchain/openai';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { SubAgents } from '../agents/sub-agents.js';
import {
  createAnalysisGraph,
  routeByIntent,
  runAnalysisGraph,
  type AgentPayload,
  type AnalysisIntent,
  type AnalysisNodeRun,
} from './requirement-analysis-graph.js';
import { MAX_REVISIONS, shouldRefine } from './summary-subgraph.js';

/**
 * 需求分析图（含意图路由 + ReAct 分析子图 + Critic-Refine 汇总子图）的单元测试。
 *
 * 全程用「假 Agent + 假模型」替代真实模型，因此不发任何外部请求，
 * 又能精确断言「意图分叉是否走对路径」「子图是否把结论写回 analysisResult」
 * 「Critic 不通过时是否触发 refine、达到上限是否强制终止」。
 */

const extractedPayload: AgentPayload = { goal: '实现登录', actors: ['用户'] };
const clarifyPayload: AgentPayload = {
  needsClarification: false,
  questions: [],
  reasons: [],
};
const riskPayload: AgentPayload = { risks: [], overallLevel: '低' };
const analysisMarkdown =
  '## 功能分解\n- 登录\n## 用户故事\n作为用户…\n## 验收标准\n- 密码≥8位\n## 技术复杂度评估\n中';
/** actor / refine 以及 query / chat 直答都走 model.invoke，用同一段文本即可。 */
const invokeReply =
  '## 需求摘要\n登录功能…\n## 冲突分析\n无\n## 技术复杂度\n低\n## 开发排期\n前端依赖后端';

/**
 * 流式模式下的分块输出。
 * 与 invokeReply 刻意不同：一旦某条代码路径误用 invoke，断言 tokens 就会失败，
 * 从而能明确区分「真流式」与「只是把整段文本当一块」。
 */
const streamedChunks = [
  '## 需求摘要\n',
  '登录功能（流式）…\n',
  '## 冲突分析\n无',
];
const streamedReply = streamedChunks.join('');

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
      invoke: vi
        .fn()
        .mockResolvedValue('（已改由 Critic-Refine 子图产出，此处不再调用）'),
    },
  };

  return { fake, agents: fake as unknown as SubAgents };
}

/** critic 单次评审结果。 */
interface CritiqueResult {
  pass: boolean;
  critique: string;
}

/**
 * 构造假模型，一次满足多种用途：
 *   - withStructuredOutput → 意图分类（schema 含 intent）与 critic 评审（schema 含 pass）；
 *     通过「schema 的字段名」区分两次结构化调用，避免把评审结果错当成分类结果。
 *   - invoke               → actor / refine 生成文本，以及 query / chat 直答；
 *   - bindTools(...).invoke→ ReAct 分析子图的 agentNode（固定返回分析文本，不含 tool_calls，
 *     使子图直接走 agent → finalize，跳过工具）。
 */
function createFakeModel(options: {
  intent: AnalysisIntent;
  /** critic 依次返回的结果；用尽后持续返回最后一条（便于模拟「始终不通过」）。 */
  critiqueResults?: CritiqueResult[];
}) {
  const critiqueResults = options.critiqueResults ?? [
    { pass: true, critique: '' },
  ];

  const classifierInvoke = vi
    .fn()
    .mockResolvedValue({ intent: options.intent, reasoning: '测试固定意图' });

  const criticInvoke = vi.fn();
  for (const result of critiqueResults) {
    criticInvoke.mockResolvedValueOnce(result);
  }
  // 序列用尽后的兜底值 = 最后一条；不设默认会让 refine 后的第二次评审拿到 undefined。
  criticInvoke.mockResolvedValue(critiqueResults[critiqueResults.length - 1]);

  const handlerInvoke = vi
    .fn()
    .mockImplementation(() => Promise.resolve(new AIMessage(invokeReply)));

  const withStructuredOutput = vi.fn((schema: unknown) => {
    const keys = Object.keys(
      (schema as { shape?: Record<string, unknown> }).shape ?? {},
    );
    // critic 的 schema 含 pass 字段，分类器的含 intent 字段。
    return { invoke: keys.includes('pass') ? criticInvoke : classifierInvoke };
  });

  const boundInvoke = vi
    .fn()
    .mockResolvedValue(new AIMessage(analysisMarkdown));

  // 真流式的假实现：每次 stream() 都按 streamedChunks 逐块 yield。
  // async generator 与 LangChain 的模型流返回形态一致（AsyncIterable<AIMessageChunk>）。
  const streamInvoke = vi.fn(async function* () {
    for (const chunk of streamedChunks) {
      yield new AIMessageChunk(chunk);
    }
  });

  const bindTools = vi.fn(() => ({ invoke: boundInvoke }));

  const model = {
    withStructuredOutput,
    invoke: handlerInvoke,
    stream: streamInvoke,
    bindTools,
  } as unknown as ChatOpenAI;

  return {
    model,
    classifierInvoke,
    criticInvoke,
    handlerInvoke,
    streamInvoke,
    boundInvoke,
    bindTools,
  };
}

describe('RequirementAnalysisGraph', () => {
  it('analyze 意图：经 ReAct 子图 + Critic 子图（一次通过），结论写入 analysisResult', async () => {
    const { agents } = createFakeAgents();
    const { model, boundInvoke, criticInvoke, handlerInvoke } = createFakeModel(
      {
        intent: 'analyze',
      },
    );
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
    // summary 由 Critic-Refine 子图的 actor 产出；一次通过则 critique 为空、修订 0 次。
    expect(state.summary).toBe(invokeReply);
    expect(state.critique).toBe('');
    expect(state.reviseCount).toBe(0);
    expect(criticInvoke).toHaveBeenCalledTimes(1);
    // 只跑了 actor 一次（critic 通过后不再 refine）。
    expect(handlerInvoke).toHaveBeenCalledTimes(1);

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

  it('analyze 意图：Critic 首次不通过触发 refine，修订后通过', async () => {
    const { agents } = createFakeAgents();
    const { model, criticInvoke, handlerInvoke } = createFakeModel({
      intent: 'analyze',
      critiqueResults: [
        { pass: false, critique: '排期缺少依赖项' },
        { pass: true, critique: '' },
      ],
    });

    const graph = createAnalysisGraph({ model, agents });
    const state = await graph.invoke({
      messages: [new HumanMessage('我要做一个登录功能')],
    });

    // 走了「actor → critic(不通过) → refine → critic(通过)」一圈。
    expect(criticInvoke).toHaveBeenCalledTimes(2);
    // handlerInvoke = actor(1) + refine(1)。
    expect(handlerInvoke).toHaveBeenCalledTimes(2);
    expect(state.reviseCount).toBe(1);
    // 第二次评审通过 → critique 被归一化为空串。
    expect(state.critique).toBe('');
    expect(state.summary).toBe(invokeReply);
  });

  it('analyze 意图：Critic 持续不通过时，达到修订上限强制终止', async () => {
    const { agents } = createFakeAgents();
    const { model, criticInvoke, handlerInvoke } = createFakeModel({
      intent: 'analyze',
      critiqueResults: [{ pass: false, critique: '始终不达标' }],
    });

    const graph = createAnalysisGraph({ model, agents });
    const state = await graph.invoke({
      messages: [new HumanMessage('我要做一个登录功能')],
    });

    // actor → critic → refine → critic → refine → critic → 触顶终止。
    expect(criticInvoke).toHaveBeenCalledTimes(MAX_REVISIONS + 1);
    expect(handlerInvoke).toHaveBeenCalledTimes(MAX_REVISIONS + 1);
    expect(state.reviseCount).toBe(MAX_REVISIONS);
    // 最后一次评审仍不通过，但已被硬上限拦下。
    expect(state.critique).toBe('始终不达标');
  });

  it('query 意图：走 queryHandler，业务字段保持 undefined 且 summary 兼容', async () => {
    const { fake, agents } = createFakeAgents();
    const { model, handlerInvoke } = createFakeModel({ intent: 'query' });
    const runs: AnalysisNodeRun[] = [];

    const graph = createAnalysisGraph({ model, agents }, (run) =>
      runs.push(run),
    );
    const state = await graph.invoke({
      messages: [new HumanMessage('查询 REQ-20240315-001 的当前状态')],
    });

    expect(state.intent).toBe('query');
    expect(state.queryResponse).toBe(invokeReply);
    expect(state.summary).toBe(invokeReply);
    expect(state.analysisResult).toBeUndefined();
    expect(state.extracted).toBeUndefined();
    expect(state.risk).toBeUndefined();
    expect(fake.extractAgent.invoke).not.toHaveBeenCalled();
    expect(handlerInvoke).toHaveBeenCalledTimes(1);

    expect(runs.map((run) => run.agent)).toEqual(['classifier', 'query']);
  });

  it('chat 意图：走 chatHandler，业务节点不触发', async () => {
    const { fake, agents } = createFakeAgents();
    const { model } = createFakeModel({ intent: 'chat' });
    const runs: AnalysisNodeRun[] = [];

    const graph = createAnalysisGraph({ model, agents }, (run) =>
      runs.push(run),
    );
    const state = await graph.invoke({
      messages: [new HumanMessage('你好，今天天气不错')],
    });

    expect(state.intent).toBe('chat');
    expect(state.chatResponse).toBe(invokeReply);
    expect(state.extracted).toBeUndefined();
    expect(fake.extractAgent.invoke).not.toHaveBeenCalled();
    expect(runs.map((run) => run.agent)).toEqual(['classifier', 'chat']);
  });

  it('分类器异常时降级为关键词匹配（含需求编号 → query）', async () => {
    const { agents } = createFakeAgents();
    const { model, classifierInvoke } = createFakeModel({ intent: 'analyze' });
    classifierInvoke.mockRejectedValue(new Error('模型不可用'));

    const graph = createAnalysisGraph({ model, agents });
    const state = await graph.invoke({
      messages: [new HumanMessage('查询 REQ-20240315-001 的当前状态')],
    });

    expect(state.intent).toBe('query');
    expect(state.queryResponse).toBe(invokeReply);
  });

  it('analyze 链上 Agent 输出非法 JSON 时，节点上报失败并向上抛出', async () => {
    const { fake, agents } = createFakeAgents();
    const { model } = createFakeModel({ intent: 'analyze' });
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
    const { model } = createFakeModel({ intent: 'analyze' });

    const output = await runAnalysisGraph('我要做一个登录功能', {
      model,
      agents,
    });

    expect(output.intent).toBe('analyze');
    expect(output.analysisResult).toBe(analysisMarkdown);
    expect(output.summary).toBe(invokeReply);
  });

  it('流式输出：analyze 只推送最终报告，refine 前发送 reset', async () => {
    const { agents } = createFakeAgents();
    const { model, handlerInvoke, streamInvoke } = createFakeModel({
      intent: 'analyze',
      critiqueResults: [
        { pass: false, critique: '排期缺少依赖项' },
        { pass: true, critique: '' },
      ],
    });

    const tokens: string[] = [];
    let resetCount = 0;

    const graph = createAnalysisGraph({
      model,
      agents,
      stream: {
        onToken: (chunk) => tokens.push(chunk),
        onReset: () => {
          resetCount += 1;
        },
      },
    });

    const state = await graph.invoke({
      messages: [new HumanMessage('我要做一个登录功能')],
    });

    // 用 stream 产出的文本，而不是 invokeReply —— 证明真的走了流式路径。
    expect(state.summary).toBe(streamedReply);
    // actor 一次 + refine 一次；refine 之前必须通知前端清空初版。
    expect(streamInvoke).toHaveBeenCalledTimes(2);
    expect(resetCount).toBe(1);
    expect(tokens.join('')).toBe(`${streamedReply}${streamedReply}`);
    // 流式模式下不再调用 invoke 生成报告。
    expect(handlerInvoke).not.toHaveBeenCalled();
  });

  it('流式输出：query 直答逐 token 推送', async () => {
    const { agents } = createFakeAgents();
    const { model, handlerInvoke, streamInvoke } = createFakeModel({
      intent: 'query',
    });

    const tokens: string[] = [];
    const graph = createAnalysisGraph({
      model,
      agents,
      stream: { onToken: (chunk) => tokens.push(chunk) },
    });

    await graph.invoke({
      messages: [new HumanMessage('查询 REQ-20240315-001 的当前状态')],
    });

    expect(streamInvoke).toHaveBeenCalledTimes(1);
    expect(tokens.join('')).toBe(streamedReply);
    expect(handlerInvoke).not.toHaveBeenCalled();
  });

  it('提供 analysisRunner 时：analysisStep 交给外部执行器，不再跑内置 ReAct 子图', async () => {
    const { agents } = createFakeAgents();
    const { model, boundInvoke } = createFakeModel({ intent: 'analyze' });
    const analysisRunner = vi.fn().mockResolvedValue({
      analysisResult: '## Deep Agent 分析结果\n- 由外部执行器产出',
      toolLoopCount: 3,
    });

    const graph = createAnalysisGraph({ model, agents, analysisRunner });
    const state = await graph.invoke({
      messages: [new HumanMessage('我要做一个登录功能')],
    });

    // 外部执行器的产物被写回主图状态。
    expect(state.analysisResult).toContain('Deep Agent 分析结果');
    expect(state.toolLoopCount).toBe(3);
    // 只调用一次，且输入就是主图的 messages。
    expect(analysisRunner).toHaveBeenCalledTimes(1);
    expect(analysisRunner.mock.calls[0]?.[0]).toEqual([
      expect.objectContaining({ content: '我要做一个登录功能' }),
    ]);
    // 内置 ReAct 子图没有被执行（它的 agentNode 走 bindTools().invoke）。
    expect(boundInvoke).not.toHaveBeenCalled();
  });

  it('额外工具（MCP）与内置分析工具一起绑定到 ReAct 子图', () => {
    const { agents } = createFakeAgents();
    const { model, bindTools } = createFakeModel({ intent: 'analyze' });

    const extraTool = tool(async () => 'ok', {
      name: 'mcp_analyze_completeness',
      description: 'MCP 需求完整性分析',
      schema: z.object({ requirementText: z.string() }),
    });

    createAnalysisGraph({ model, agents, extraTools: [extraTool] });

    // bindTools 收到的是「内置两个 + MCP 一个」的合并清单。
    const boundTools = bindTools.mock.calls[0]?.[0] as Array<{ name: string }>;
    expect(boundTools.map((item) => item.name)).toEqual([
      'search_requirement',
      'check_conflicts',
      'mcp_analyze_completeness',
    ]);
  });

  it('routeByIntent 按 intent 返回对应节点名', () => {
    expect(routeByIntent({ intent: 'analyze' } as never)).toBe('extractStep');
    expect(routeByIntent({ intent: 'query' } as never)).toBe('queryHandler');
    expect(routeByIntent({ intent: 'chat' } as never)).toBe('chatHandler');
  });

  it('shouldRefine：上限 / 通过 / 修订三档优先级', () => {
    // 通过评审 → 结束。
    expect(shouldRefine({ critique: '', reviseCount: 0 } as never)).toBe(END);
    // 未通过且未触顶 → 修订。
    expect(shouldRefine({ critique: '要改', reviseCount: 0 } as never)).toBe(
      'refine',
    );
    // 即使未通过，达到上限也强制结束（硬上限优先级最高）。
    expect(
      shouldRefine({ critique: '要改', reviseCount: MAX_REVISIONS } as never),
    ).toBe(END);
  });
});

/**
 * 练习题 3：给主图挂 checkpointer，用 conversationId 作为 thread_id。
 *
 * 这三条用例把「加了 checkpointer 之后到底变了什么」钉死：
 *   1) 同一 thread 的第二轮只需传本轮输入，历史由 checkpoint 自动带出；
 *   2) 不同 thread 天然隔离；
 *   3) 不挂 checkpointer 时行为与原来完全一致（每次 invoke 独立）。
 *
 * 同时它们也暴露了一个关键事实：本图的节点只写业务字段、不把 AI 回复写回 messages，
 * 所以 checkpoint 里的 messages 只有用户输入，**不是**一份完整的对话记录。
 */
describe('RequirementAnalysisGraph + checkpointer（练习题 3）', () => {
  it('同一 thread_id（conversationId）：第二轮不传历史也能看到第一轮', async () => {
    const { agents } = createFakeAgents();
    const { model } = createFakeModel({ intent: 'chat' });
    const checkpointer = new MemorySaver();
    const graph = createAnalysisGraph({ model, agents, checkpointer });
    const config = { configurable: { thread_id: 'conv-1' } };

    // 第一轮：只传本轮输入。
    const first = await graph.invoke(
      { messages: [new HumanMessage('你好')] },
      config,
    );
    // 注意：只有 human 消息——助手回复被写进 chatResponse / summary，而不是 messages。
    expect(messageContents(first.messages)).toEqual(['你好']);

    // 第二轮：仍然只传本轮输入，历史由 checkpoint 自动带出，不需要再拼一遍。
    const second = await graph.invoke(
      { messages: [new HumanMessage('在吗')] },
      config,
    );
    expect(messageContents(second.messages)).toEqual(['你好', '在吗']);

    // getState 直接读该 thread 的最新 checkpoint，不触发任何模型调用。
    const snapshot = await graph.getState(config);
    expect(messageContents(snapshot.values.messages)).toEqual(['你好', '在吗']);
  });

  it('不同 thread_id 状态隔离：另一个会话看不到本会话的消息', async () => {
    const { agents } = createFakeAgents();
    const { model } = createFakeModel({ intent: 'chat' });
    const checkpointer = new MemorySaver();
    const graph = createAnalysisGraph({ model, agents, checkpointer });

    await graph.invoke(
      { messages: [new HumanMessage('你好')] },
      { configurable: { thread_id: 'conv-1' } },
    );
    const other = await graph.invoke(
      { messages: [new HumanMessage('另一个会话')] },
      { configurable: { thread_id: 'conv-2' } },
    );

    expect(messageContents(other.messages)).toEqual(['另一个会话']);
  });

  it('runAnalysisGraph(input, deps, conversationId) 可跨调用共享状态', async () => {
    const { agents } = createFakeAgents();
    const { model } = createFakeModel({ intent: 'chat' });
    const checkpointer = new MemorySaver();
    const deps = { model, agents, checkpointer };

    await runAnalysisGraph('你好', deps, 'conv-3');
    const second = await runAnalysisGraph('在吗', deps, 'conv-3');

    expect(messageContents(second.messages)).toEqual(['你好', '在吗']);
  });

  it('不挂 checkpointer 时：每次 invoke 都是独立执行，不会带上上一轮', async () => {
    const { agents } = createFakeAgents();
    const { model } = createFakeModel({ intent: 'chat' });
    const graph = createAnalysisGraph({ model, agents });

    const first = await graph.invoke({ messages: [new HumanMessage('你好')] });
    const second = await graph.invoke({ messages: [new HumanMessage('在吗')] });

    expect(messageContents(first.messages)).toEqual(['你好']);
    expect(messageContents(second.messages)).toEqual(['在吗']);
  });
});

/** 把 messages 的 content 拍平成字符串数组，便于直接断言顺序与内容。 */
function messageContents(messages: BaseMessage[]): string[] {
  return messages.map((message) =>
    typeof message.content === 'string'
      ? message.content
      : JSON.stringify(message.content),
  );
}
