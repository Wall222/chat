import { AIMessage, HumanMessage, ToolMessage } from '@langchain/core/messages';
import { describe, expect, it } from 'vitest';
import {
  buildDeepAnalystSystemPrompt,
  extractDeepAnalysisResult,
} from './deep-analysis.service.js';

/**
 * Deep Agent 结果提取的单元测试。
 *
 * 这里不启动真实的 Deep Agent（那会发起模型请求），只验证「把 agent 返回的
 * messages 转成主图需要的 analysisResult / toolLoopCount」这段纯逻辑：
 *   - 最终结论必须取「最后一条有文本的 AI 消息」；
 *   - toolLoopCount 统计「带 tool_calls 的 AI 消息」数量，即工具轮次。
 */
describe('extractDeepAnalysisResult', () => {
  it('取最后一条有文本的 AI 回复，并统计工具轮次', () => {
    const messages = [
      new HumanMessage('分析登录需求'),
      // 第一轮：模型要求调用工具（content 为空，只有 tool_calls）。
      new AIMessage({
        content: '',
        tool_calls: [{ id: 'call-1', name: 'search_requirement', args: {} }],
      }),
      new ToolMessage({
        content: '{"found":true}',
        tool_call_id: 'call-1',
        name: 'search_requirement',
      }),
      // 第二轮：模型直接给出结论。
      new AIMessage('## 功能分解\n- 登录'),
    ];

    expect(extractDeepAnalysisResult(messages)).toEqual({
      analysisResult: '## 功能分解\n- 登录',
      toolLoopCount: 1,
    });
  });

  it('多轮工具调用时按 AI 消息中的 tool_calls 计数', () => {
    const messages = [
      new HumanMessage('分析'),
      new AIMessage({
        content: '',
        tool_calls: [
          { id: 'call-1', name: 'search_requirement', args: {} },
          { id: 'call-2', name: 'check_conflicts', args: {} },
        ],
      }),
      new ToolMessage({
        content: 'ok-1',
        tool_call_id: 'call-1',
        name: 'search_requirement',
      }),
      new ToolMessage({
        content: 'ok-2',
        tool_call_id: 'call-2',
        name: 'check_conflicts',
      }),
      // 第二轮：又发起一次工具调用。
      new AIMessage({
        content: '',
        tool_calls: [{ id: 'call-3', name: 'task', args: {} }],
      }),
      new ToolMessage({
        content: '子 Agent 报告',
        tool_call_id: 'call-3',
        name: 'task',
      }),
      new AIMessage('最终结论'),
    ];

    expect(extractDeepAnalysisResult(messages)).toEqual({
      analysisResult: '最终结论',
      toolLoopCount: 2,
    });
  });

  it('没有可用的 AI 文本时返回非空兜底文案', () => {
    const messages = [
      new HumanMessage('分析'),
      new AIMessage({
        content: '',
        tool_calls: [{ id: 'call-1', name: 'ls', args: {} }],
      }),
      new ToolMessage({
        content: 'file.md',
        tool_call_id: 'call-1',
        name: 'ls',
      }),
    ];

    const result = extractDeepAnalysisResult(messages);

    expect(result.toolLoopCount).toBe(1);
    expect(result.analysisResult.trim().length).toBeGreaterThan(0);
  });
});

describe('buildDeepAnalystSystemPrompt', () => {
  it('把 MCP 工具名与用途并入系统提示词', () => {
    const prompt = buildDeepAnalystSystemPrompt([
      {
        name: 'mcp_analyze_completeness',
        description: '检查需求要素是否完整，并返回缺失项',
      },
    ]);

    expect(prompt).toContain('## MCP 扩展工具');
    expect(prompt).toContain('mcp_analyze_completeness');
    expect(prompt).toContain('检查需求要素是否完整');
    // 原有工作规则仍然保留。
    expect(prompt).toContain('## 工作规则');
  });

  it('没有 MCP 工具时不追加空章节', () => {
    const prompt = buildDeepAnalystSystemPrompt([]);

    expect(prompt).not.toContain('## MCP 扩展工具');
    expect(prompt).toContain('## 工作规则');
  });
});
