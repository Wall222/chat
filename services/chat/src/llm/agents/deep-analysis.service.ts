import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import {
  AIMessage,
  type BaseMessage,
  type MessageContent,
} from '@langchain/core/messages';
import type { StructuredToolInterface } from '@langchain/core/tools';
import type { ChatOpenAI } from '@langchain/openai';
import { createDeepAgent } from 'deepagents';
import type { StructuredTool } from 'langchain';
import { MCP_TOOLS } from '../../mcp/mcp.module.js';
import type { AnalysisRunResult } from '../graph/requirement-analysis-graph.js';
import { CHAT_MODEL } from '../llm.service.js';
import { analysisTools } from '../tools/analysis.tools.js';

/**
 * Deep Agent 版的「需求分析」执行器（方案 B：混合改造）。
 *
 * 它在整个链路里的位置：
 *   OrchestratorService
 *     → createAnalysisGraph(analysisStep)
 *       → DeepAnalysisService.run(messages)   ← 本文件
 *         → createDeepAgent 编译出的 LangGraph 图
 *           → 主 Agent（规划 / 工具调用）
 *             → task 工具 → requirement-researcher 子 Agent（隔离上下文）
 *
 * 为什么只替换 analysisStep，而不是替换整条流程？
 *   - extract / clarify / risk / summary 需要确定的结构化输出与硬闸门，固定图更合适；
 *   - analysisStep 天然是「信息不够就查、查完再判断」的开放任务，正好发挥 Deep Agent
 *     的自主规划与子 Agent 能力。
 * 这样主图的 status / steps / report 等对外契约完全不变，风险被限制在一个节点内。
 */

/**
 * Deep Agent 的系统提示词。
 *
 * 与内置 ReAct 子图的提示词相比，多了两条「容器能力」相关约束：
 *   1) 允许把资料收集委托给子 Agent，但明确「简单查询自己调工具」，避免为了委托而委托；
 *   2) 明确最终交付格式，保证 analysisResult 仍然能被下游 summary 子图消费。
 */
const DEEP_ANALYST_SYSTEM_PROMPT = `你是资深需求分析师，擅长把一句话需求拆成可交付、可验收的工程语言。

你可以使用以下能力：
- 需求工具：search_requirement 查询需求详情，check_conflicts 检测与既有系统/规范的冲突；
- 虚拟文件工具：需要暂存中间资料时可写入图状态中的文件（仅在任务较长、需要记笔记时使用）；
- 子 Agent：通过 task 工具把「多来源、可并行」的资料收集工作委托给 requirement-researcher。

## 工作规则
1. 输入中出现需求编号（形如 REQ-XXX）时，先查询该需求详情，再分析。
2. 需求涉及登录、认证、权限、支付、数据导出等敏感或强耦合领域时，先检测冲突。
3. 简单查询请自己调用工具；只有需要同时收集多类资料、或任务明显较长时，才委托给子 Agent。
4. 信息足够后立即停止调用工具，直接输出分析结论；不要为了调用而调用。
5. 同一工具、同一参数最多调用一次，避免无效循环。
6. 忠于已有信息，不要编造需求中不存在的内容。

## 最终输出
必须使用 Markdown，且至少包含以下四个小节：
- 功能分解
- 用户故事
- 验收标准
- 技术复杂度评估`;

/**
 * 把 MCP 工具追加进系统提示词。
 *
 * 为什么不能只依赖 tools 参数？
 * 工具定义只告诉模型「函数签名」，而 MCP 工具名（如 mcp_analyze_completeness）
 * 对模型是陌生的；在提示词里补一句人话说明用途，模型才更可能在该用的时候调用。
 * 没有额外工具时原样返回，保持单机/测试场景的提示词干净。
 */
export function buildDeepAnalystSystemPrompt(
  extraTools: ReadonlyArray<{ name: string; description?: string }>,
): string {
  if (extraTools.length === 0) {
    return DEEP_ANALYST_SYSTEM_PROMPT;
  }

  const toolLines = extraTools.map(
    (tool) => `- ${tool.name}：${summarize(tool.description)}`,
  );

  const section = [
    '## MCP 扩展工具',
    '以下工具来自外部 MCP Server，按需调用，不要为了调用而调用：',
    ...toolLines,
    '',
    '## 工作规则',
  ].join('\n');

  return DEEP_ANALYST_SYSTEM_PROMPT.replace('## 工作规则', section);
}

/** 工具描述可能很长，提示词里只保留一句摘要，避免把完整契约塞进上下文。 */
function summarize(description: string | undefined): string {
  const text = (description ?? '').replace(/\s+/g, ' ').trim();
  return text.length > 120 ? `${text.slice(0, 120)}…` : text || '（无描述）';
}

/**
 * 子 Agent 的系统提示词。
 *
 * Deep Agents 的子 Agent 是「隔离上下文、只回一份报告」的临时执行者：
 * 它看不到主 Agent 的完整对话，因此提示词必须自包含，并要求它只返回事实摘要。
 */
const RESEARCH_SUBAGENT_PROMPT = `你是需求资料研究员。你的任务是根据主 Agent 给出的线索收集事实，不负责做最终判断。

工作方式：
1. 用 search_requirement 查询需求详情，用 check_conflicts 检测冲突；
2. 如需暂存或读取中间资料，可使用虚拟文件工具；
3. 只返回与任务直接相关的事实、出处与不确定项，不要编造；
4. 不要输出最终分析报告，把判断留给主 Agent。`;

/** Deep Agent 的日志出口：记录每次分析的工具轮次与耗时，便于和 ReAct 子图对比。 */
@Injectable()
export class DeepAnalysisService {
  private readonly logger = new Logger(DeepAnalysisService.name);

  /**
   * 编译一次，复用整个进程生命周期。
   *
   * createDeepAgent 返回的是已编译的 LangGraph 图，构建成本主要在中间件装配；
   * 每次请求都重新创建会产生不必要的对象与工具绑定。模型、工具都在启动期确定，
   * 因此构造一次即可（与项目里「模型只创建一次」的约定一致）。
   */
  private readonly agent: ReturnType<typeof createDeepAgent>;

  constructor(
    @Inject(CHAT_MODEL) model: ChatOpenAI,
    /**
     * MCP 工具是可选的：McpModule 连接失败时它是空数组。
     * 与 OrchestratorService 一样用 @Optional()，让测试/脚本可以不引入 McpModule。
     */
    @Optional()
    @Inject(MCP_TOOLS)
    extraTools: StructuredToolInterface[] = [],
  ) {
    // 内置分析工具 + MCP 扩展工具合并成一份清单：
    // 主 Agent 与子 Agent 共用同一批工具，避免两边看到的能力不一致。
    //
    // 为什么需要一次类型断言？
    // deepagents 的 tools 参数声明为 langchain 的 StructuredTool 类，而 MCP 工具是
    // @langchain/core 的 StructuredToolInterface（接口更窄）。两者运行时是同一套工具对象，
    // 只是类型声明来源不同；不收敛类型会因为「接口 vs 类」的结构差异无法通过检查。
    const tools = [
      ...analysisTools,
      ...extraTools,
    ] as unknown as StructuredTool[];

    this.agent = createDeepAgent({
      model,
      tools,
      systemPrompt: buildDeepAnalystSystemPrompt(extraTools),
      subagents: [
        {
          name: 'requirement-researcher',
          description:
            '当需要同时收集需求详情、规范或冲突信息时，把资料收集工作交给它；它只返回事实摘要，不做最终判断。',
          systemPrompt: RESEARCH_SUBAGENT_PROMPT,
          tools,
        },
      ],
      // 不传 backend：使用默认的 StateBackend（虚拟文件存在图状态里），
      // 不会像 business.tools 那样真实写磁盘，分析环节因此没有副作用。
    });
  }

  /**
   * 执行一次 Deep Agent 分析。
   *
   * 输入沿用主图的 messages（本轮需求，可能已包含历史与检索上下文），
   * 输出收敛成主图认识的 analysisResult / toolLoopCount。
   */
  async run(messages: BaseMessage[]): Promise<AnalysisRunResult> {
    const startedAt = Date.now();

    // Deep Agent 的 invoke 返回完整终态，其中 messages 追加了它内部的
    // AI / Tool / 子 Agent 结果。主图只需要最终文本与工具轮次。
    const result = (await this.agent.invoke({ messages })) as {
      messages?: BaseMessage[];
    };

    const run = extractDeepAnalysisResult(result.messages ?? []);

    this.logger.log(
      `Deep Agent 分析完成：工具轮次 ${run.toolLoopCount}，耗时 ${Date.now() - startedAt}ms`,
    );

    return run;
  }
}

/**
 * 把 Deep Agent 的终态消息转成主图需要的两个字段。
 *
 * 为什么单独抽成纯函数？
 *   - 不依赖模型/网络，可以直接单元测试；
 *   - toolLoopCount 的统计口径集中在这里，将来换 Deep Agent 版本只需改这一处。
 */
export function extractDeepAnalysisResult(
  messages: BaseMessage[],
): AnalysisRunResult {
  return {
    analysisResult: extractFinalText(messages),
    toolLoopCount: countToolRounds(messages),
  };
}

/**
 * 统计工具轮次：一条带 tool_calls 的 AI 消息 = 模型发起了一轮工具调用。
 *
 * 为什么不是数 ToolMessage？
 * 一轮里模型可能并行发起多个工具调用（例如同时查详情与冲突），
 * 那些属于同一轮决策；按 AI 消息计数才与 ReAct 子图的 toolLoopCount 语义一致。
 */
function countToolRounds(messages: BaseMessage[]): number {
  return messages.reduce((count, message) => {
    if (message.getType() !== 'ai') {
      return count;
    }

    const toolCalls = (message as AIMessage).tool_calls;
    return Array.isArray(toolCalls) && toolCalls.length > 0 ? count + 1 : count;
  }, 0);
}

/**
 * 取最后一条有文本的 AI 回复作为分析结论。
 *
 * 跳过空文本的原因与 ReAct 子图一致：中间那些「请求调用工具」的 AIMessage
 * 通常只有 tool_calls、content 为空，真正的结论在最后一条纯文本回复里。
 * 找不到时返回非空兜底文案，保证下游 summary 子图不会拿到 undefined。
 */
function extractFinalText(messages: BaseMessage[]): string {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];

    if (message.getType() !== 'ai') {
      continue;
    }

    const text = messageText(message);
    if (text.trim().length > 0) {
      return text;
    }
  }

  return '未能生成分析结果（Deep Agent 可能只调用了工具但未返回文本），建议人工复核。';
}

/** 兼容 content 为字符串或多模态数组两种形态，统一成可拼接的字符串。 */
function messageText(message: { content: MessageContent }): string {
  return typeof message.content === 'string'
    ? message.content
    : JSON.stringify(message.content);
}
