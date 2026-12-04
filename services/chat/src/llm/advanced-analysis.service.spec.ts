import { describe, expect, it, vi } from 'vitest';
import { AIMessage, HumanMessage, type BaseMessage } from '@langchain/core/messages';
import { AdvancedAnalysisService } from './advanced-analysis.service.js';
import type { UIResponse } from './ui-protocol/ui-types.js';

/** 构造最小可用的依赖替身（检索为空、历史可配置）。 */
function createService(overrides: {
  orchestrate: ReturnType<typeof vi.fn>;
  addMessage: ReturnType<typeof vi.fn>;
  startResponse: ReturnType<typeof vi.fn>;
  history?: BaseMessage[];
  modelInvoke?: ReturnType<typeof vi.fn>;
}) {
  const messageService = {
    getHistoryAsLangChainMessages: vi
      .fn()
      .mockResolvedValue(overrides.history ?? []),
    addMessage: overrides.addMessage,
  };
  const search = {
    similaritySearch: vi.fn().mockResolvedValue([]),
    search: vi.fn().mockResolvedValue({
      documents: [],
      diagnostics: {
        mode: 'vector',
        degraded: false,
        failureStages: [],
        candidateCount: 0,
        returnedCount: 0,
        timings: { totalMs: 0 },
      },
    }),
  };
  const orchestrator = { orchestrate: overrides.orchestrate };
  const uiFlow = { startResponse: overrides.startResponse };
  const model = { invoke: overrides.modelInvoke ?? vi.fn() };
  const analysisRun = { record: vi.fn().mockResolvedValue(undefined) };
  const config = { retrieval: { enabled: false, topK: 3 } };

  return new AdvancedAnalysisService(
    orchestrator as never,
    search as never,
    messageService as never,
    uiFlow as never,
    model as never,
    analysisRun as never,
    config as never,
  );
}

describe('AdvancedAnalysisService 澄清时附加组件', () => {
  it('need_clarification 时写入带 components 的 assistant 消息并返回 components', async () => {
    const components: UIResponse[] = [
      {
        type: 'selection',
        id: 'requirement-type',
        title: '请选择需求类型',
        multiple: false,
        options: [{ value: 'feature', label: '新功能需求' }],
      },
    ];
    const addMessage = vi.fn().mockResolvedValue({});
    const service = createService({
      orchestrate: vi.fn().mockResolvedValue({
        mode: 'fixed',
        status: 'need_clarification',
        clarificationQuestions: ['要支持哪些终端？'],
        usedAgents: [],
        fallback: null,
        steps: [],
        report: null,
      }),
      addMessage,
      startResponse: vi.fn().mockReturnValue({
        message: '请选择需求类型',
        components,
      }),
    });

    const result = await service.analyze('u1', 'c1', '做个登录');

    expect(result.status).toBe('need_clarification');
    expect(result.components).toEqual(components);

    // 最后一次写入应为 assistant，且 metadata 携带组件
    const lastCall = addMessage.mock.calls.at(-1)!;
    expect(lastCall[0]).toBe('c1');
    expect(lastCall[1]).toBe('ASSISTANT');
    expect(lastCall[3]).toEqual({ components });
  });

  it('completed 时不附带组件，assistant 消息走默认路径（metadata 为 undefined）', async () => {
    const addMessage = vi.fn().mockResolvedValue({});
    const service = createService({
      orchestrate: vi.fn().mockResolvedValue({
        mode: 'fixed',
        status: 'completed',
        clarificationQuestions: [],
        usedAgents: [],
        fallback: null,
        steps: [],
        report: '# 报告',
      }),
      addMessage,
      startResponse: vi.fn(),
    });

    const result = await service.analyze('u1', 'c1', '做个登录');

    expect(result.components).toEqual([]);
    const lastCall = addMessage.mock.calls.at(-1)!;
    expect(lastCall[1]).toBe('ASSISTANT');
    expect(lastCall[3]).toBeUndefined();
  });

  it('suppressClarificationComponents 时不下发选择卡，改为纯文本补充提示', async () => {
    const addMessage = vi.fn().mockResolvedValue({});
    const startResponse = vi.fn();
    const service = createService({
      orchestrate: vi.fn().mockResolvedValue({
        mode: 'fixed',
        status: 'need_clarification',
        clarificationQuestions: ['核心目标是什么？'],
        usedAgents: [],
        fallback: null,
        steps: [],
        report: null,
      }),
      addMessage,
      startResponse,
    });

    const result = await service.analyze('u1', 'c1', '补充说明', {
      suppressClarificationComponents: true,
    });

    expect(result.components.map((c) => c.type)).toEqual(['text']);
    // 纯文本补充模式下不应该再生成「选择需求类型」卡片。
    expect(startResponse).not.toHaveBeenCalled();
  });

  it('长历史先裁剪再压缩：编排层拿到摘要与最近消息，而不是全部原文', async () => {
    const history = Array.from(
      { length: 25 },
      (_, index) => new HumanMessage(`第${index}条`),
    );
    const modelInvoke = vi
      .fn()
      .mockResolvedValue(new AIMessage('早期需求：做一个登录功能'));
    const orchestrate = vi.fn().mockResolvedValue({
      mode: 'fixed',
      status: 'completed',
      clarificationQuestions: [],
      usedAgents: [],
      fallback: null,
      steps: [],
      report: '# 报告',
    });
    const service = createService({
      orchestrate,
      addMessage: vi.fn().mockResolvedValue({}),
      startResponse: vi.fn(),
      history,
      modelInvoke,
    });

    await service.analyze('u1', 'c1', '继续');

    // 压缩只调用一次模型，输入是「裁剪后仍在 keepRecent 之前」的早期消息。
    expect(modelInvoke).toHaveBeenCalledTimes(1);

    const analysisInput = orchestrate.mock.calls[0]?.[0] as string;
    expect(analysisInput).toContain('摘要：[对话摘要]');
    expect(analysisInput).toContain('早期需求：做一个登录功能');
    // 最近 10 条保留原文，更早的已被摘要替代。
    expect(analysisInput).toContain('第24条');
    expect(analysisInput).not.toContain('第0条');
  });
});
