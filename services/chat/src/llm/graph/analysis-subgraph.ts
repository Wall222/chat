import {
  AIMessage,
  SystemMessage,
  type BaseMessage,
} from '@langchain/core/messages';
import {
  Annotation,
  END,
  MessagesAnnotation,
  START,
  StateGraph,
} from '@langchain/langgraph';
import type { StructuredToolInterface } from '@langchain/core/tools';
import { ToolNode } from '@langchain/langgraph/prebuilt';
import type { ChatOpenAI } from '@langchain/openai';
import { createChatModel } from '../model.factory.js';
import { analysisTools } from '../tools/analysis.tools.js';

/**
 * 「需求分析」ReAct 子图：把单次分析升级为「模型判断 → 调工具 → 再判断」的循环。
 *
 * 为什么要用子图（subgraph）？
 *   - 分析需要外部信息（需求详情、冲突检测），属于典型的 ReAct（Reason + Act）场景：
 *     模型先推理「要不要查、查什么」，拿到工具结果后再推理，直到信息足够才产出结论；
 *   - 把这段「带循环」的流程独立成子图，主图仍然是一条清晰的线性/分叉链，
 *     循环被封装在局部，既不污染主图，也让子图可被单独运行与测试。
 *
 * 子图结构（注意 agent 有一条指回自己的回边，形成循环）：
 *
 *   START → agent ──(有 tool_calls 且未达上限)──→ tools ──┐
 *             ↑                                           │
 *             └───────────────────────────────────────────┘
 *             │
 *             └──(无 tool_calls 或已达上限)──→ finalize → END
 *
 * 为什么循环不会失控？靠 toolLoopCount 这个「工具轮次计数器」：
 * 每执行一轮 tools 就 +1，达到 MAX_TOOL_LOOPS 后路由强制走 finalize。
 */

/** 工具调用轮次上限：达到后强制退出循环，避免模型反复调工具导致死循环。 */
export const MAX_TOOL_LOOPS = 6;

/**
 * 子图状态。
 *
 * 与主图共享的键：
 *   messages      —— 复用 MessagesAnnotation（追加语义）；进入子图时已含本轮需求输入；
 *   toolLoopCount —— 工具轮次计数（进入子图时由主图传入，默认 0）；
 *   analysisResult—— 子图的最终产物（finalizeNode 写入）。
 * 只有「主图与子图都定义了」的键才会在主/子图之间传递，因此这三个键在主图中也要存在。
 *
 * toolLoopCount 同样用「后写覆盖 + 默认 0」的 reducer：
 * @langchain/langgraph v1.4 里 Annotation 的 default 只在带 reducer 时才生效。
 */
export const AnalysisSubgraphState = Annotation.Root({
  ...MessagesAnnotation.spec,
  toolLoopCount: Annotation<number>({
    reducer: (_previous, next) => next,
    default: () => 0,
  }),
  analysisResult: Annotation<string>(),
});

/** 子图状态值类型，供节点与路由函数复用。 */
type AnalysisSubgraphStateValue = typeof AnalysisSubgraphState.State;

/** 子图节点名，供观测回调使用。 */
export type AnalysisSubgraphNode = 'agent' | 'tools' | 'finalize';

export type AnalysisSubgraphListener = (node: AnalysisSubgraphNode) => void;

/**
 * agentNode 的 System Prompt。
 *
 * 四条工作规则直接对应 ReAct 的行为约束：
 *   1) 有编号先查详情；2) 敏感领域查冲突；3) 信息足够就出结论（停止调工具）；4) 不重复调用同一工具。
 * 并显式规定最终输出必须包含四个小节，保证 analysisResult 的结构稳定。
 */
const ANALYST_SYSTEM_PROMPT = `你是资深需求分析师，擅长把一句话需求拆成可交付、可验收的工程语言。你可以调用工具来补充信息，但只在必要的时候调用。

## 可用工具
- search_requirement(reqId)：根据需求编号查询该需求的详情（标题、状态、描述、约束）。
- check_conflicts(reqId, description)：检测该需求是否与既有系统或规范冲突。

## 工作规则
1. 如果输入中包含需求编号（形如 REQ-XXX），先调用 search_requirement 获取该需求详情，再进行分析。
2. 如果需求涉及登录、认证、权限、支付、数据导出等敏感或强耦合领域，调用 check_conflicts 检测冲突。
3. 获取到足够信息后，直接输出分析结论，不要再继续调用工具。
4. 避免对相同参数重复调用同一个工具（同一工具、同一参数最多调用一次）。
5. 如果输入中既没有需求编号、也不涉及敏感领域，通常无需调用任何工具，请直接给出分析结论。

## 最终输出（不再调用工具时）
必须使用 Markdown，且至少包含以下四个小节：
- 功能分解
- 用户故事
- 验收标准
- 技术复杂度评估
忠于已有信息，不要编造需求中不存在的内容。`;

/**
 * 把 MCP 工具追加进 System Prompt。
 *
 * 为什么不能只依赖 bindTools？
 * 工具定义只告诉模型「函数签名」，而「什么时候该用、为什么值得用」属于策略，
 * 写在提示词里更稳定。尤其 MCP 工具名（如 mcp_analyze_completeness）对模型是陌生的，
 * 需要一句人话说明它的用途，否则模型倾向于完全不调用。
 *
 * 没有额外工具时直接返回原提示词，保持单机/测试场景的行为与之前完全一致。
 */
function buildAnalystSystemPrompt(
  extraTools: StructuredToolInterface[],
): string {
  if (extraTools.length === 0) {
    return ANALYST_SYSTEM_PROMPT;
  }

  const toolLines = extraTools.map(
    (tool) => `- ${tool.name}：${summarize(tool.description)}`,
  );

  const section = [
    '## MCP 扩展工具',
    '以下工具来自外部 MCP Server，用于结构化自检；按需调用，不要为了调用而调用：',
    ...toolLines,
    '',
    '## 工作规则',
  ].join('\n');

  return ANALYST_SYSTEM_PROMPT.replace('## 工作规则', section);
}

/** 工具描述可能很长（尤其是 MCP Server 里写的完整契约），提示词里只保留一句摘要。 */
function summarize(description: string | undefined): string {
  const text = (description ?? '').replace(/\s+/g, ' ').trim();
  return text.length > 120 ? `${text.slice(0, 120)}…` : text || '（无描述）';
}


/**
 * 构建并编译「需求分析」ReAct 子图。
 *
 * @param model      共享的 ChatOpenAI 单例（内部会 bindTools）。
 * @param onNodeRun  可选观测回调：每进入一个节点就上报节点名，便于测试与排查「路径是否正常」。
 * @param extraTools 额外工具（通常来自 MCP Server）。它们会和内置分析工具一起
 *                   交给模型与 ToolNode——绑定、执行走同一套机制，模型无需区分来源。
 *
 * 之所以 model 用注入（而非在内部 createChatModel）：
 * 全项目遵循「模型只创建一次」；同时让单元/集成测试能替换为假模型。
 */
export function createAnalysisSubGraph(
  model: ChatOpenAI = createChatModel(),
  onNodeRun?: AnalysisSubgraphListener,
  extraTools: StructuredToolInterface[] = [],
) {
  // 内置工具 + 外部（MCP）工具合并成一份清单：
  // bindTools 用它告诉模型「有哪些工具」，ToolNode 用同一份清单执行 tool_calls。
  const tools = [...analysisTools, ...extraTools];
  const systemPrompt = buildAnalystSystemPrompt(extraTools);

  // bindTools 只把「有哪些工具」告知模型（附着在请求上），并不会执行任何工具。
  const modelWithTools = model.bindTools(tools);

  // ToolNode 是官方预置节点：它读取最后一条 AIMessage 里的 tool_calls，
  // 逐个执行对应工具，并把结果打包成 ToolMessage 返回。我们无需手写工具分发逻辑。
  const toolNode = new ToolNode(tools);

  return (
    new StateGraph(AnalysisSubgraphState)
      // agentNode：一次「推理」。由模型决定「继续调工具」还是「给出结论」。
      .addNode('agent', async (state) => {
        logNode(onNodeRun, 'agent');

        const response = (await modelWithTools.invoke([
          new SystemMessage(systemPrompt),
          ...state.messages,
        ])) as AIMessage;

        // 只把模型这条回复追加进 messages；是否继续循环由 routeAfterAgent 决定。
        return { messages: [response] };
      })
      // toolsNode：一次「行动」。直接复用 ToolNode 执行工具，这里只额外做计数与日志。
      .addNode('tools', async (state) => {
        const result = (await toolNode.invoke(state)) as {
          messages: BaseMessage[];
        };
        const toolLoopCount = state.toolLoopCount + 1;
        logNode(onNodeRun, 'tools');

        return { messages: result.messages, toolLoopCount };
      })
      // finalizeNode：收口。从最后的 AI 回复里提取分析结论写入 analysisResult。
      .addNode('finalize', async (state) => {
        logNode(onNodeRun, 'finalize');
        return { analysisResult: extractAnalysis(state.messages) };
      })
      // 入口：START → agent。
      .addEdge(START, 'agent')
      // 条件边：agent 之后「继续调工具」还是「收口」。
      .addConditionalEdges('agent', routeAfterAgent)
      // 回边：tools → agent，构成 ReAct 循环。
      .addEdge('tools', 'agent')
      // 收口后结束。
      .addEdge('finalize', END)
      .compile()
  );
}

/**
 * agent 之后的路由：
 *   1) 最后一条 AI 消息带有 tool_calls，且工具轮次未达上限 → 'tools'（继续行动）；
 *   2) 否则（无工具调用，或已达上限）→ 'finalize'（强制收口）。
 *
 * 这条「达到上限即收口」的规则，就是避免无限循环的闸门。
 */
export function routeAfterAgent(
  state: AnalysisSubgraphStateValue,
): 'tools' | 'finalize' {
  const lastMessage = state.messages.at(-1);

  if (hasToolCalls(lastMessage) && state.toolLoopCount < MAX_TOOL_LOOPS) {
    return 'tools';
  }

  return 'finalize';
}

/** 判断一条消息是否是「带工具调用」的 AI 消息。 */
function hasToolCalls(message: BaseMessage | undefined): boolean {
  if (message === undefined || message.getType() !== 'ai') {
    return false;
  }

  const toolCalls = (message as AIMessage).tool_calls;
  return Array.isArray(toolCalls) && toolCalls.length > 0;
}

/**
 * 从消息序列里提取「最后一条有文本内容的 AI 回复」作为分析结论。
 *
 * 为什么要跳过空内容的 AI 消息？
 * ReAct 循环里，中间那些「请求调用工具」的 AIMessage 往往 content 为空（只有 tool_calls）。
 * 真正的结论是模型最后那条纯文本回复；若一路找到底都没有文本（例如被轮次上限强制退出），
 * 则返回安全降级文案，保证 analysisResult 永远是非空字符串，下游不会因 undefined 出错。
 */
function extractAnalysis(messages: BaseMessage[]): string {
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

  return '未能生成分析结果（工具调用可能达到上限，或模型未返回文本内容），建议人工复核。';
}

/** 兼容 content 为字符串或多模态数组两种形态，统一转成可拼接的字符串。 */
function messageText(message: BaseMessage): string {
  return typeof message.content === 'string'
    ? message.content
    : JSON.stringify(message.content);
}

/**
 * 节点进入时的日志 + 观测上报。
 * console.log 用于「服务端日志能看到 agent → tools → agent → finalize 路径」这一验收点。
 */
function logNode(
  onNodeRun: AnalysisSubgraphListener | undefined,
  node: AnalysisSubgraphNode,
): void {
  console.log(`[analysis-subgraph] 进入节点：${node}`);
  onNodeRun?.(node);
}
