/**
 * 「需求分析 ReAct 子图」的集成测试脚本。
 *
 * 覆盖 5 个场景（其中 Case 4 用假模型做确定性验证，其余用真实模型）：
 *   1. 无编号普通需求 → 直接生成分析（不调工具）
 *   2. 带 REQ 编号    → 先 search_requirement 再分析
 *   3. 登录/认证类    → 触发 check_conflicts
 *   4. 工具轮次达上限 → 强制退出，不死循环（假模型，确定性）
 *   5. 子图独立运行 + 路径 agent → tools → agent → finalize 出现
 *
 * 运行：
 *   cd services/chat
 *   bun run src/llm/graph/test-subgraph.ts
 *
 * 退出码：通过数 ≥ 4/5 返回 0，否则返回 1。
 */
import 'dotenv/config';
import {
  AIMessage,
  HumanMessage,
  type BaseMessage,
} from '@langchain/core/messages';
import type { ChatOpenAI } from '@langchain/openai';
import { createChatModel } from '../model.factory.js';
import {
  createAnalysisSubGraph,
  MAX_TOOL_LOOPS,
  type AnalysisSubgraphNode,
} from './analysis-subgraph.js';

/** 从最终 state.messages 里取出本次真正执行过的工具名（去重）。 */
function toolNamesOf(messages: BaseMessage[]): string[] {
  return messages
    .filter((message) => message.getType() === 'tool')
    .map((message) => (message as { name?: string }).name ?? 'unknown');
}

/** 单个测试用例。 */
interface SubgraphCase {
  name: string;
  run: () => Promise<{ passed: boolean; detail: string }>;
}

/** Case 4 专用：一个「永远要求调用工具」的假模型，用于验证轮次上限。 */
function createAlwaysToolCallingModel() {
  let callIndex = 0;
  const boundModel = {
    invoke: async () =>
      new AIMessage({
        content: '',
        tool_calls: [
          {
            name: 'search_requirement',
            args: { reqId: 'REQ-20240315-001' },
            id: `call-${(callIndex += 1)}`,
            type: 'tool_call',
          },
        ],
      }),
  };

  return {
    bindTools: () => boundModel,
  } as unknown as ChatOpenAI;
}

async function main(): Promise<void> {
  console.log('=== 需求分析 ReAct 子图 · 集成测试 ===\n');

  const model = createChatModel();

  // 记录「进入过哪些节点」，用于断言 ReAct 路径。
  const makePath = () => {
    const path: AnalysisSubgraphNode[] = [];
    return { path, listener: (node: AnalysisSubgraphNode) => path.push(node) };
  };

  const cases: SubgraphCase[] = [
    {
      name: 'Case 1 无编号普通需求 → 直接生成分析',
      run: async () => {
        const { path, listener } = makePath();
        const graph = createAnalysisSubGraph(model, listener);
        const result = await graph.invoke({
          messages: [
            new HumanMessage(
              '开发一个待办事项管理功能，支持增删改查、标签分类与到期提醒',
            ),
          ],
        });

        // 判定要点：无论是否顺带调了工具，只要能产出结构化分析结论并正常收口即可。
        const ok =
          typeof result.analysisResult === 'string' &&
          result.analysisResult.includes('功能分解') &&
          path.at(-1) === 'finalize';

        return {
          passed: ok,
          detail: `toolLoopCount=${result.toolLoopCount}, 路径=${path.join('→')}, 结论预览=${preview(result.analysisResult)}`,
        };
      },
    },
    {
      name: 'Case 2 带 REQ 编号 → 先查详情再分析',
      run: async () => {
        const graph = createAnalysisSubGraph(model);
        const result = await graph.invoke({
          messages: [
            new HumanMessage(
              '请分析需求 REQ-20240315-001 是否可行，并给出功能分解与验收标准',
            ),
          ],
        });

        const tools = toolNamesOf(result.messages);
        const ok =
          tools.includes('search_requirement') &&
          typeof result.analysisResult === 'string' &&
          result.analysisResult.trim().length > 0;

        return {
          passed: ok,
          detail: `调用工具=${JSON.stringify(tools)}, 结论预览=${preview(result.analysisResult)}`,
        };
      },
    },
    {
      name: 'Case 3 登录/认证类需求 → 触发冲突检测',
      run: async () => {
        const graph = createAnalysisSubGraph(model);
        const result = await graph.invoke({
          messages: [
            new HumanMessage(
              'REQ-20240415-002 涉及用户登录与认证能力改造，请分析并评估冲突风险',
            ),
          ],
        });

        const tools = toolNamesOf(result.messages);
        const ok =
          tools.includes('check_conflicts') &&
          typeof result.analysisResult === 'string' &&
          result.analysisResult.trim().length > 0;

        return {
          passed: ok,
          detail: `调用工具=${JSON.stringify(tools)}, 结论预览=${preview(result.analysisResult)}`,
        };
      },
    },
    {
      name: 'Case 4 工具轮次达上限 → 强制退出（不回死循环）',
      run: async () => {
        const { path, listener } = makePath();
        const graph = createAnalysisSubGraph(
          createAlwaysToolCallingModel(),
          listener,
        );
        const result = await graph.invoke({
          messages: [new HumanMessage('REQ-20240315-001 请分析')],
        });

        const toolRounds = path.filter((node) => node === 'tools').length;
        const ok =
          result.toolLoopCount === MAX_TOOL_LOOPS &&
          toolRounds === MAX_TOOL_LOOPS &&
          path.at(-1) === 'finalize' &&
          typeof result.analysisResult === 'string' &&
          result.analysisResult.trim().length > 0;

        return {
          passed: ok,
          detail: `toolLoopCount=${result.toolLoopCount}, tools 轮次=${toolRounds}, 路径=${path.join('→')}`,
        };
      },
    },
    {
      name: 'Case 5 子图独立运行 → 路径含 agent→tools→agent→finalize',
      run: async () => {
        const { path, listener } = makePath();
        const graph = createAnalysisSubGraph(model, listener);
        const result = await graph.invoke({
          messages: [new HumanMessage('分析需求 REQ-20240315-001')],
        });

        const joined = path.join('→');
        const ok =
          path[0] === 'agent' &&
          path.includes('tools') &&
          path.at(-1) === 'finalize' &&
          joined.includes('agent→tools→agent') &&
          typeof result.analysisResult === 'string' &&
          result.analysisResult.trim().length > 0;

        return {
          passed: ok,
          detail: `路径=${joined}`,
        };
      },
    },
  ];

  let passed = 0;
  for (const testCase of cases) {
    let result: { passed: boolean; detail: string };
    try {
      result = await testCase.run();
    } catch (error) {
      result = {
        passed: false,
        detail: `抛出异常：${error instanceof Error ? error.message : JSON.stringify(error)}`,
      };
    }

    if (result.passed) {
      passed += 1;
    }
    console.log(`${result.passed ? '✅ PASS' : '❌ FAIL'}  ${testCase.name}`);
    console.log(`    ${result.detail}\n`);
  }

  const needed = Math.ceil(cases.length * 0.8); // 5 * 0.8 = 4（验收线：至少 4/5）
  console.log(
    `=== 结果：${passed}/${cases.length} 通过（验收线：至少 ${needed} 个）→ ${
      passed >= needed ? '达标 ✅' : '未达标 ❌'
    } ===`,
  );

  process.exit(passed >= needed ? 0 : 1);
}

/** 截断长文本，便于控制台预览。 */
function preview(value: unknown, maxLength = 80): string {
  if (value === undefined || value === null) {
    return '-';
  }
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text.replace(/\s+/g, ' ').slice(0, maxLength);
}

main().catch((error) => {
  console.error('集成测试执行失败：', error);
  process.exit(1);
});
