import {
  AIMessage,
  HumanMessage,
  SystemMessage,
  ToolMessage,
} from '@langchain/core/messages';
import { describe, expect, it, vi } from 'vitest';
import {
  compressConversation,
  type SummaryModel,
} from '../src/llm/context/conversation-compressor.js';
import { trimMessagesForContext } from '../src/llm/context/message-trimmer.js';

/**
 * 第十章 10.5「消息裁剪 + 摘要压缩」的 mock-first 单元测试。
 *
 * 全部用例不发任何真实模型请求：
 *   - message-trimmer 是纯函数，直接喂构造好的消息即可；
 *   - conversation-compressor 通过 SummaryModel 接口注入，用一个 vi.fn() 假模型替代。
 * 这样既能精确断言「裁剪窗口」「tool_call_id 精确配对」「摘要前缀」等行为，
 * 又保证离线、可重复、无外部依赖。
 */

/** 构造一条 HumanMessage，content 直接用文本，便于断言顺序。 */
const human = (text: string): HumanMessage => new HumanMessage(text);

/** 构造一条纯文本 AIMessage。 */
const ai = (text: string): AIMessage => new AIMessage(text);

/** 构造一条「带工具调用」的 AIMessage（content 为空，只有 tool_calls）。 */
const aiWithToolCalls = (
  ids: string[],
  name = 'search_requirement',
): AIMessage =>
  new AIMessage({
    content: '',
    tool_calls: ids.map((id) => ({ name, args: {}, id })),
  });

/** 构造一条工具响应 ToolMessage，tool_call_id 用于与上面的调用配对。 */
const tool = (toolCallId: string): ToolMessage =>
  new ToolMessage({
    content: `result-for:${toolCallId}`,
    tool_call_id: toolCallId,
  });

// ─────────────────────────────────────────────────────────────────────
// 10.5.1 message-trimmer
// ─────────────────────────────────────────────────────────────────────
describe('10.5.1 message-trimmer (trimMessagesForContext)', () => {
  it('保留全部 SystemMessage，即使它不在「最近 N 条」窗口内', () => {
    const system = new SystemMessage('你是需求分析 Agent');
    const histories = Array.from({ length: 10 }, (_, index) =>
      human(`h${index}`),
    );

    // 窗口只留最近 5 条，但 system 不应被裁掉。
    const result = trimMessagesForContext([system, ...histories], {
      maxMessages: 5,
    });

    // 结果 = 1 条 system + 最近 5 条历史。
    expect(result).toHaveLength(6);
    expect(result[0]).toBe(system);
    expect(result[0].getType()).toBe('system');
    // 后面 5 条正好是 h5..h9。
    expect(result.slice(1).map((message) => message.content)).toEqual([
      'h5',
      'h6',
      'h7',
      'h8',
      'h9',
    ]);
  });

  it('非系统消息只保留最近 N 条（滑动窗口）', () => {
    const histories = Array.from({ length: 12 }, (_, index) =>
      human(`h${index}`),
    );

    const result = trimMessagesForContext(histories, { maxMessages: 5 });

    expect(result).toHaveLength(5);
    expect(result.map((message) => message.content)).toEqual([
      'h7',
      'h8',
      'h9',
      'h10',
      'h11',
    ]);
  });

  it('删除没有对应 AI 工具调用的孤立 ToolMessage', () => {
    const messages = [human('帮我查一下'), tool('call_orphan')];

    const result = trimMessagesForContext(messages);

    // 孤立 tool 响应被清理，只剩用户消息。
    expect(result).toHaveLength(1);
    expect(result[0].getType()).toBe('human');
  });

  it('AIMessage(tool_calls) 与其 ToolMessage 成对保留', () => {
    const aiToolCall = aiWithToolCalls(['call_1']);
    const toolResponse = tool('call_1');
    const messages = [human('帮我查一下'), aiToolCall, toolResponse, ai('这是结论')];

    const result = trimMessagesForContext(messages);

    // 完整的工具轮次原样保留。
    expect(result).toEqual(messages);
    expect(result).toContain(aiToolCall);
    expect(result).toContain(toolResponse);
  });

  it('多个 tool_call_id 精确配对：错配的孤立 ToolMessage 被清理', () => {
    const aiToolCall = aiWithToolCalls(['call_1', 'call_2']);
    const tool1 = tool('call_1');
    const tool2 = tool('call_2');
    const orphan = tool('call_3');
    const messages = [human('帮我查一下'), aiToolCall, tool1, tool2, orphan];

    const result = trimMessagesForContext(messages);

    // call_1 / call_2 都有响应 → 成对保留；call_3 没有对应调用 → 被清理。
    expect(result).toHaveLength(4);
    expect(result).toEqual([human('帮我查一下'), aiToolCall, tool1, tool2]);
    expect(result).not.toContain(orphan);
  });

  it('AIMessage 的某个 tool_call 缺失响应时，整条 AI 消息与其响应一并移除', () => {
    const aiToolCall = aiWithToolCalls(['call_1', 'call_2']);
    const tool1 = tool('call_1');
    // call_2 没有响应。
    const messages = [human('帮我查一下'), aiToolCall, tool1];

    const result = trimMessagesForContext(messages);

    // 「全有或全无」：缺一个响应，整条 AI 消息作废，其响应随之作废。
    expect(result).toHaveLength(1);
    expect(result[0].getType()).toBe('human');
    expect(result).not.toContain(aiToolCall);
    expect(result).not.toContain(tool1);
  });
});

// ─────────────────────────────────────────────────────────────────────
// 10.5.2 conversation-compressor
// ─────────────────────────────────────────────────────────────────────

/**
 * 构造假的 SummaryModel：invoke 固定返回一段摘要文本，并暴露 mock 以便断言调用次数与入参。
 * 这是「接口注入」的价值——测试不需要任何真实模型类。
 */
function createMockSummaryModel(summary = '用户希望实现登录功能，已完成需求分析。') {
  const invoke = vi.fn().mockResolvedValue({ content: summary });
  const model = { invoke } as unknown as SummaryModel;
  return { model, invoke, summary };
}

describe('10.5.2 conversation-compressor (compressConversation)', () => {
  it('短对话（非系统消息 <= keepRecent）不触发压缩，原样返回', async () => {
    const system = new SystemMessage('你是需求分析 Agent');
    const messages = [system, human('你好'), ai('你好，请描述需求')];
    const { model, invoke } = createMockSummaryModel();

    const result = await compressConversation(messages, model);

    // 同一引用原样返回，且不调用模型。
    expect(result).toBe(messages);
    expect(invoke).not.toHaveBeenCalled();
  });

  it('长对话触发 summaryModel.invoke，并保留最近 keepRecent 条', async () => {
    const system = new SystemMessage('你是需求分析 Agent');
    // 12 条非系统消息 > 默认 keepRecent(10)，应触发压缩。
    const histories = Array.from({ length: 12 }, (_, index) =>
      human(`h${index}`),
    );
    const messages = [system, ...histories];
    const { model, invoke } = createMockSummaryModel();

    const result = await compressConversation(messages, model);

    // 调用一次，且第一条是压缩指令（system 角色）。
    expect(invoke).toHaveBeenCalledTimes(1);
    const payload = invoke.mock.calls[0][0] as Array<{
      role: string;
      content: string;
    }>;
    expect(payload[0].role).toBe('system');
    expect(payload[0].content).toContain('需求编号');

    // 结果 = 原 system + 1 条摘要 + 最近 10 条。
    expect(result).toHaveLength(12);
    expect(result[0]).toBe(system);
    expect(result.slice(2).map((message) => message.content)).toEqual([
      'h2',
      'h3',
      'h4',
      'h5',
      'h6',
      'h7',
      'h8',
      'h9',
      'h10',
      'h11',
    ]);
  });

  it('压缩产出的摘要是一条带 [对话摘要] 前缀的 SystemMessage', async () => {
    const system = new SystemMessage('你是需求分析 Agent');
    const histories = Array.from({ length: 12 }, (_, index) =>
      human(`h${index}`),
    );
    const { model, summary } = createMockSummaryModel();

    const result = await compressConversation([system, ...histories], model);

    const summaryMessage = result[1];
    expect(summaryMessage).toBeInstanceOf(SystemMessage);
    expect(summaryMessage.getType()).toBe('system');
    expect(String(summaryMessage.content).startsWith('[对话摘要]')).toBe(true);
    // 摘要前缀后紧跟模型返回的摘要正文。
    expect(String(summaryMessage.content)).toContain(summary);
  });

  it('SystemMessage 始终保留（不参与压缩、位置不变）', async () => {
    const system = new SystemMessage('你是需求分析 Agent');
    const histories = Array.from({ length: 12 }, (_, index) =>
      human(`h${index}`),
    );
    const { model } = createMockSummaryModel();

    const result = await compressConversation([system, ...histories], model);

    // 原始 system 仍是第一条，且是同一对象。
    expect(result[0]).toBe(system);
    // 摘要也是 SystemMessage（压缩产物），但原始 system 未被合并/丢失。
    expect(result.filter((message) => message === system)).toHaveLength(1);
  });
});
