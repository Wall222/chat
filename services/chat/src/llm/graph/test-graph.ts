/**
 * 需求分析图（意图路由）的**集成测试脚本**。
 *
 * 与 requirement-analysis-graph.spec.ts（用假模型的单元测试）不同，本脚本会**真实调用模型**，
 * 用来验证「意图分类准确率」这一验收指标。它不走 vitest，而是作为一次性脚本执行：
 *
 *   cd services/chat
 *   bun run src/llm/graph/test-graph.ts
 *
 * 退出码：准确率达标（≥ 85%，即 7 个用例至少 6 个通过）返回 0，否则返回 1。
 */
import 'dotenv/config';
import { createSubAgents } from '../agents/sub-agents.js';
import { createChatModel } from '../model.factory.js';
import {
  runAnalysisGraph,
  type AnalysisGraphDeps,
  type RunAnalysisGraphOutput,
} from './requirement-analysis-graph.js';

/** 单个测试用例：输入 + 判定函数 + 期望说明。 */
interface TestCase {
  name: string;
  input: string;
  /** elapsedMs 用于「query/chat 明显快于完整分析」这类时间断言。 */
  check: (output: RunAnalysisGraphOutput, elapsedMs: number) => boolean;
  expectation: string;
}

/** 断言若干字段「非空」（字符串或对象）。 */
function allPresent(
  output: RunAnalysisGraphOutput,
  keys: Array<keyof RunAnalysisGraphOutput>,
): boolean {
  return keys.every((key) => {
    const value = output[key];
    return value !== undefined && value !== null && value !== '';
  });
}

const cases: TestCase[] = [
  {
    name: 'Case 1 完整需求分析',
    input:
      '分析需求 REQ-20240315-001：开发在线问卷系统，支持单选、多选、填空、评分等多种题型，需要统计分析和导出功能',
    expectation:
      'intent=analyze，且 extracted/clarified/analysis/risk/summary 均非空',
    check: (output) =>
      output.intent === 'analyze' &&
      allPresent(output, [
        'extracted',
        'clarified',
        'analysisResult',
        'risk',
        'summary',
      ]),
  },
  {
    name: 'Case 2 需求状态查询',
    input: '查询 REQ-20240315-001 的当前状态',
    expectation:
      'intent=query，queryResponse 非空，且 extracted/analysis/risk 为 undefined',
    check: (output) =>
      output.intent === 'query' &&
      allPresent(output, ['queryResponse']) &&
      output.extracted === undefined &&
      output.analysisResult === undefined &&
      output.risk === undefined,
  },
  {
    name: 'Case 3 普通闲聊',
    input: '你好，今天天气不错',
    expectation:
      'intent=chat，chatResponse 非空，业务节点未触发，响应 < 5000ms',
    check: (output, elapsedMs) =>
      output.intent === 'chat' &&
      allPresent(output, ['chatResponse']) &&
      output.extracted === undefined &&
      output.analysisResult === undefined &&
      output.risk === undefined &&
      elapsedMs < 5000,
  },
  {
    name: 'Case 4 模糊意图',
    input: '看看 REQ-20240315-001 有没有什么问题',
    expectation: '能明确选出 analyze 或 query（不卡住）',
    check: (output) => output.intent === 'analyze' || output.intent === 'query',
  },
  {
    name: 'Case 5 带编号的查询',
    input: 'REQ-20240415-002 的进度如何',
    expectation: 'intent=query（需求编号 + 进度查询语义）',
    check: (output) => output.intent === 'query',
  },
  {
    name: 'Case 6 简短需求',
    input: '我需要一个用户登录功能',
    expectation: 'intent=analyze，能正常提取并分析',
    check: (output) =>
      output.intent === 'analyze' &&
      allPresent(output, ['extracted', 'analysisResult', 'summary']),
  },
  {
    name: 'Case 7 多重含义',
    input: '查询 REQ-20240315-001 的风险分析报告',
    expectation: 'intent=query（"查询"优先级高于"分析"）',
    check: (output) => output.intent === 'query',
  },
];

/** 截断长文本，便于在控制台里打印预览。 */
function preview(value: unknown, maxLength = 60): string {
  if (value === undefined || value === null) {
    return '-';
  }
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text.length > maxLength ? `${text.slice(0, maxLength)}…` : text;
}

async function main(): Promise<void> {
  console.log('=== 需求分析图 · 意图路由集成测试 ===\n');

  // 只创建一次模型与五个 Agent，7 个用例共享同一份实例（避免重复初始化）。
  const model = createChatModel();
  const deps: AnalysisGraphDeps = { model, agents: createSubAgents(model) };

  let passed = 0;
  const durations: Array<{ name: string; intent: string; ms: number }> = [];

  for (const testCase of cases) {
    const startedAt = Date.now();
    let output: RunAnalysisGraphOutput | undefined;
    let error: unknown;

    try {
      output = await runAnalysisGraph(testCase.input, deps);
    } catch (caught) {
      error = caught;
    }

    const elapsedMs = Date.now() - startedAt;
    const ok =
      !error && output !== undefined && testCase.check(output, elapsedMs);
    if (ok) {
      passed += 1;
    }
    durations.push({
      name: testCase.name,
      intent: output?.intent ?? '-',
      ms: elapsedMs,
    });

    console.log(
      `${ok ? '✅ PASS' : '❌ FAIL'}  ${testCase.name}  ` +
        `[intent=${output?.intent ?? '-'}, ${elapsedMs}ms]`,
    );
    console.log(`    输入：${testCase.input}`);

    if (!ok) {
      console.log(`    期望：${testCase.expectation}`);
      if (error) {
        console.log(
          `    错误：${
            error instanceof Error ? error.message : JSON.stringify(error)
          }`,
        );
      } else if (output) {
        console.log(
          `    实际：summary=${preview(output.summary)} / ` +
            `queryResponse=${preview(output.queryResponse)} / ` +
            `chatResponse=${preview(output.chatResponse)}`,
        );
      }
    }
    console.log('');
  }

  // 响应时间对比：查询/闲聊应明显快于完整分析。
  console.log('--- 响应时间对比 ---');
  for (const item of durations) {
    console.log(
      `    ${item.name.padEnd(20)} intent=${item.intent.padEnd(8)} ${item.ms}ms`,
    );
  }

  const threshold = Math.ceil(cases.length * 0.85);
  const accuracy = passed / cases.length;
  console.log(
    `\n=== 结果：${passed}/${cases.length} 通过（准确率 ${(accuracy * 100).toFixed(1)}%）===`,
  );
  console.log(
    `验收线：≥ 85%（至少 ${threshold} 个）→ ${passed >= threshold ? '达标 ✅' : '未达标 ❌'}`,
  );

  process.exit(passed >= threshold ? 0 : 1);
}

main().catch((error) => {
  console.error('集成测试执行失败：', error);
  process.exit(1);
});
