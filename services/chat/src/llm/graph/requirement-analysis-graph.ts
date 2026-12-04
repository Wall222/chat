import {
  HumanMessage,
  SystemMessage,
  type BaseMessage,
} from '@langchain/core/messages';
import type { StructuredToolInterface } from '@langchain/core/tools';
import {
  Annotation,
  END,
  MessagesAnnotation,
  START,
  StateGraph,
  type BaseCheckpointSaver,
} from '@langchain/langgraph';
import type { ChatOpenAI } from '@langchain/openai';
import { z } from 'zod';
import { createSubAgents, type SubAgents } from '../agents/sub-agents.js';
import { createChatModel } from '../model.factory.js';
import type { AnalysisStreamSink } from '../streaming.js';
import { createAnalysisSubGraph } from './analysis-subgraph.js';
import type { ExpertName } from './experts.js';
import { createSummarySubGraph } from './summary-subgraph.js';

/**
 * 「需求分析」流程的 LangGraph 版本（含意图路由）。
 *
 * 这一版在纯分析链的基础上，升级为一张**带条件分叉的状态图**：
 *
 *                          ┌─(analyze)─ extractStep → clarifyStep → analysisStep
 *   START → classifier ────┤                        → riskStep → summaryStep → END
 *                          ├─(query)─── queryHandler ────────────────────────→ END
 *                          └─(chat)──── chatHandler  ────────────────────────→ END
 *
 * 关键设计：
 *   - classifier 节点先用结构化输出判断意图（analyze/query/chat），失败则降级为关键词匹配；
 *   - routeByIntent 只负责「读 intent → 选下一个节点」，业务判断与路由解耦；
 *   - query/chat 走轻量直答，避免为一次寒暄跑完整条多 Agent 分析链（省时省 token）；
 *   - summaryStep 是一个 Critic-Refine 子图（actor → critic → refine → critic，见 summary-subgraph.ts）：
 *     先生成综合报告，再按硬性标准评审，不通过则按意见修订并复审，直到通过或达到修订上限（MAX_REVISIONS）。
 */

/** 子 Agent / 处理器产出的结构化结果：字段由提示词约定，这里只约束到「对象」这一层。 */
export type AgentPayload = Record<string, unknown>;

/** 三类用户意图：需求分析 / 需求查询 / 闲聊。 */
export type AnalysisIntent = 'analyze' | 'query' | 'chat';

/**
 * 图中每个节点的「逻辑名」，用于对外观测上报（steps / usedAgents）。
 *
 * 为什么逻辑名包含 classifier / query / chat？
 * 因为它们也真实执行了，步骤记录应如实反映「这次跑了哪些环节」：
 *   analyze：classifier → extract → clarify → analysis → risk → summary
 *   query  ：classifier → query
 *   chat   ：classifier → chat
 */
export type AnalysisNodeName =
  | 'classifier'
  | 'extract'
  | 'clarify'
  | 'analysis'
  | 'risk'
  | 'summary'
  | 'query'
  | 'chat';

/**
 * 单次节点运行的观测记录（逻辑名 / 耗时 / 成败）。
 *
 * 为什么用「回调旁路」把它传出去，而不是塞进 State？
 * 因为它是「运行期观测数据」而非「业务流程数据」——下游节点并不需要知道上一步跑多久。
 * 放进 State 会污染业务状态，用回调传出后 State 只保留业务字段，保持干净。
 */
export interface AnalysisNodeRun {
  agent: AnalysisNodeName;
  status: 'succeeded' | 'failed';
  durationMs: number;
  error?: string;
}

export type AnalysisNodeListener = (run: AnalysisNodeRun) => void;

/**
 * analysisStep 的产物契约。
 *
 * 主图只关心两件事：分析结论文本、以及子流程里发生了多少轮工具调用。
 * 把契约收敛到这两个字段，内置 ReAct 子图与外部 Deep Agent 才能互换——
 * 主图不需要知道结论是 ToolNode 循环产出的，还是 deepagents 的自主循环产出的。
 */
export interface AnalysisRunResult {
  analysisResult: string;
  toolLoopCount: number;
}

/**
 * 外部分析执行器（当前由 DeepAnalysisService 实现）。
 *
 * 为什么用「函数」而不是直接依赖某个 Service 类型？
 * 因为图是纯函数式的：它只认识「给我 messages，还我结论」这个最小接口。
 * 这样单元测试可以塞一个假执行器，NestJS 侧也能自由替换实现，不必把 DI 容器带进图里。
 */
export type AnalysisRunner = (
  messages: BaseMessage[],
) => Promise<AnalysisRunResult>;

/**
 * 图的状态定义。
 *
 * 字段说明：
 *   messages      —— 本轮需求输入（MessagesAnnotation，节点返回的消息会「追加」）；
 *   intent        —— 分类器判定的意图（默认 analyze）；
 *   extracted     —— extract  Agent 的产物（结构化抽取）；
 *   clarified     —— clarify  Agent 的产物（澄清判断）；
 *   analysisResult—— ReAct 子图产出的分析结论（Markdown 文本）；
 *   toolLoopCount —— ReAct 子图的工具调用轮次计数（与子图共享的键）；
 *   risk          —— risk     Agent 的产物（风险评估）；
 *   summary       —— 最终产物（综合报告；query/chat 时兼容旧接口也写这里）；
 *   critique      —— Critic-Refine 子图的评审意见（覆盖型，空串表示通过）；
 *   reviseCount   —— Critic-Refine 子图的修订次数（覆盖型，用于硬上限检查）；
 *   queryResponse —— query 意图的直答内容；
 *   chatResponse  —— chat  意图的直答内容。
 *
 * 关于 intent 的 default：
 * ⚠️ 在 @langchain/langgraph v1.4 里，`Annotation<T>({ default: () => x })`（只给 default、
 * 不给 reducer）既无法通过类型检查、运行时也会被忽略。default 只在「带 reducer」时才生效，
 * 因此这里显式给一个「后写覆盖前值」的 reducer + default，做到既保留覆盖语义、又有默认值。
 */
export const RequirementAnalysisState = Annotation.Root({
  // 展开后即 { messages: <带追加 reducer 的 channel> }
  ...MessagesAnnotation.spec,
  intent: Annotation<AnalysisIntent>({
    reducer: (_previous, next) => next,
    default: () => 'analyze',
  }),
  extracted: Annotation<AgentPayload>(),
  clarified: Annotation<AgentPayload>(),
  // 分析结果改由 ReAct 子图产出，是一段 Markdown 文本（而非结构化对象）。
  analysisResult: Annotation<string>(),
  // 工具调用轮次计数：与子图共享的键，用于观测「本次分析跑了多少轮工具」。
  toolLoopCount: Annotation<number>({
    reducer: (_previous, next) => next,
    default: () => 0,
  }),
  risk: Annotation<AgentPayload>(),
  summary: Annotation<string>(),
  // ── 以下字段供「Supervisor + 多专家」分析子图（experts.ts）使用 ──
  // 与 experts.ts 的 AnalysisSupervisorState 保持同名：若将来把该子图「直接挂」成
  // 主图节点（而非现在的「节点内手动 invoke」），只有「主/子图都定义」的键才会传递。
  activeExperts: Annotation<ExpertName[]>({
    reducer: (_previous, next) => next,
    default: () => [],
  }),
  functionalResult: Annotation<string>(),
  performanceResult: Annotation<string>(),
  securityResult: Annotation<string>(),
  complianceResult: Annotation<string>(),
  // Critic-Refine 子图与主图共享的两个键。
  // 与 intent 同理：v1.4 的 default 必须配合 reducer 才生效，故显式给「后写覆盖」reducer + default。
  critique: Annotation<string>({
    reducer: (_previous, next) => next,
    default: () => '',
  }),
  reviseCount: Annotation<number>({
    reducer: (_previous, next) => next,
    default: () => 0,
  }),
  queryResponse: Annotation<string>(),
  chatResponse: Annotation<string>(),
});

/**
 * 对外输出类型：runAnalysisGraph 的返回值。
 *
 * 新增的三个字段（intent / queryResponse / chatResponse）对「分析链」而言是可选的：
 * 只有走 query / chat 分支时才会有 queryResponse / chatResponse，走 analyze 分支时它们为空。
 */
export interface RunAnalysisGraphOutput {
  messages: BaseMessage[];
  intent: AnalysisIntent;
  extracted?: AgentPayload;
  clarified?: AgentPayload;
  analysisResult?: string;
  toolLoopCount?: number;
  risk?: AgentPayload;
  summary?: string;
  critique?: string;
  reviseCount?: number;
  queryResponse?: string;
  chatResponse?: string;
}

/** 状态值的内部类型别名，供节点与工具函数复用。 */
type AnalysisStateValue = typeof RequirementAnalysisState.State;

/**
 * 图的外部依赖：模型 + 五个子 Agent。
 *
 * 为什么模型要显式传入（而不能在图内部 new）？
 *   - classifier 需要 model.withStructuredOutput，query/chat 需要 model.invoke；
 *   - 全项目遵循「模型只创建一次」：这些能力与五个 Agent 必须共享同一个 ChatOpenAI 单例，
 *     否则会出现两套配置、两倍资源，且测试无法替换为假模型。
 */
export interface AnalysisGraphDeps {
  model: ChatOpenAI;
  agents: SubAgents;
  /**
   * 额外工具（通常来自 MCP Server）。它们只会挂到 analysis 子图的 ReAct 循环里，
   * 与内置的 search_requirement / check_conflicts 共用同一套绑定与执行机制。
   */
  extraTools?: StructuredToolInterface[];
  /**
   * 流式出口。只有「面向用户的最终回答」会流式输出：
   *   - query / chat 意图的直答；
   *   - analyze 意图下 summary 子图生成的综合报告。
   * extract / clarify / analysis / risk 的中间产物不对外流式（避免多路 token 混杂）。
   */
  stream?: AnalysisStreamSink;
  /**
   * 可选的外部分析执行器（方案 B：Deep Agent）。
   *
   * 传了就由它执行 analysisStep，内置的 ReAct 子图只构建、不执行（或无 runner 时才执行）；
   * 不传则保持原有行为——这样老调用方与全部既有测试都不需要改。
   */
  analysisRunner?: AnalysisRunner;
  /**
   * 外层执行器（Deep Agent / 多专家）运行期失败时的回调。
   *
   * 图在 analysisStep 里捕获执行器异常后**不向上抛**，而是记录一次回调并继续走
   * 内置 ReAct 子图。这样单节点故障不会让整轮分析失败，调用方也能知道
   * 「这次报告来自回退路径」。
   */
  onAnalysisFallback?: (error: unknown) => void;
  /**
   * 可选的持久化器（练习题 3）。
   *
   * 传入后图会按 `configurable.thread_id` 读写 checkpoint：同一 thread_id 的多次 invoke
   * 共享同一份 State（messages 会按 reducer 继续追加）。
   * 不传则保持原行为——每次 invoke 都是一次独立执行，会话记忆仍由 DbChatMessageHistory 负责。
   *
   * ⚠️ 开启前先想清楚「谁拥有对话历史」：
   *   - checkpointer 存的是「图状态」，本图的节点不会把 AI 回复写入 messages，
   *     所以 checkpoint 里的 messages 只有用户输入，并不是完整的对话记录；
   *   - PostgreSQL 消息表才是完整事实（含助手回复）。两套都开而又都往状态里塞历史，
   *     就会出现「同一段历史被重复拼接」和「两份真相不一致」的问题。
   * 因此这里只提供能力，默认不启用；生产记忆仍以数据库为唯一真相。
   */
  checkpointer?: BaseCheckpointSaver;
}

/**
 * 意图分类的结构化输出 schema。
 *
 * 用 withStructuredOutput 把它转成「函数签名」交给模型，模型回包后按同一份 schema 解析校验，
 * 于是我们拿到的是 { intent, reasoning } 对象，而不是需要手工解析的纯文本。
 */
const intentClassificationSchema = z.object({
  intent: z
    .enum(['analyze', 'query', 'chat'])
    .describe('用户意图：analyze=需求分析，query=需求查询，chat=闲聊'),
  reasoning: z.string().describe('判断该意图的一句话中文理由'),
});

/**
 * 意图分类器的 System Prompt。
 *
 * 之所以写得比较细：意图判断的难点不在「三类是什么」，而在边界——
 * 尤其「带需求编号但其实是新需求分析」与「查询某个已有需求的报告」这两种易混情形。
 * 把判断规则、特征、示例、边界与优先级都写清楚，才能把分类准确率稳定在验收线以上。
 */
const CLASSIFIER_SYSTEM_PROMPT = `你是需求管理系统的意图分类器。请阅读用户输入，判断它属于哪一类意图，并给出简短的中文理由（reasoning）。

## 三类意图
1) analyze（需求分析）：用户在描述、提出或要求开发/分析一个「新的或较完整的需求」。
   关键特征：输入里包含需求内容本身（要做什么、有哪些功能/角色/约束），常以「分析需求 / 开发 / 实现 / 做一个 / 设计 / 搭建 / 支持…」等表述出现。
   示例：
   - "分析需求 REQ-20240315-001：开发在线问卷系统，支持多种题型"
   - "我需要一个用户登录功能"
   - "帮我设计一个订单管理模块，支持退款和导出"
2) query（需求查询）：用户在询问某个「已存在需求」的现状、状态、进度、报告或是否存在问题。
   关键特征：通常出现需求编号（形如 REQ-20240315-001），并伴随「查询 / 状态 / 进度 / 怎么样了 / 报告 / 有没有问题 / 详情 / 信息」等词。
   示例：
   - "查询 REQ-20240315-001 的当前状态"
   - "REQ-20240415-002 的进度如何"
   - "查询 REQ-20240315-001 的风险分析报告"
3) chat（闲聊）：与需求业务无关的寒暄、闲聊或通用问答。
   关键特征：问候、天气、情绪、调侃，且不含任何需求编号或需求内容。
   示例：
   - "你好，今天天气不错"
   - "在吗？"

## 边界与优先级（出现冲突时按此裁决）
- **只出现需求编号，并不足以判定为 query**，必须结合语义：
  - 若是在「描述 / 开发 / 分析一个需求的内容」→ analyze（即使带编号，例如 "分析需求 REQ-...：开发…" 仍是 analyze）。
  - 若是在「询问该编号需求的现状 / 报告 / 是否存在问题」→ query。
- "查询 XXX 的分析报告" 这类「查询 + 报告」句式 → query（查询语义优先于其中「分析」这个词）。
- 出现明确查询语义（查询 / 状态 / 进度 / 报告 / 有没有问题）时 → 优先 query。
- 纯闲聊、无业务诉求且无编号时 → 优先 chat。
- 以上都无法判断时 → 默认 analyze。

## 输出
只返回结构化结果：intent ∈ {analyze, query, chat}，reasoning 为一句中文理由，不要输出多余文字。`;

/** query 处理器的人设 System Prompt。 */
const QUERY_SYSTEM_PROMPT = '你是需求查询助手';

/** chat 处理器的人设 System Prompt。 */
const CHAT_SYSTEM_PROMPT = '你是友好的AI助手';

/**
 * 构建并编译需求分析图。
 *
 * @param deps      外部依赖（模型 + 五个子 Agent）。
 * @param onNodeRun 可选回调：每跑完一个节点就上报「逻辑名 / 耗时 / 成败」。
 *
 * 节点 id 约定（注意与状态字段名的关系）：
 *   LangGraph v1.4 禁止「节点名 == 状态字段名」，而本图状态存在 risk / summary 等字段，
 *   为避免撞名，分析链的节点 id 统一加 "Step" 后缀（extractStep / clarifyStep /
 *   analysisStep / riskStep / summaryStep），既满足约束，又让「步骤」语义一目了然。
 *   对外的观测回调仍上报逻辑名（不含 Step 后缀），所以 steps / usedAgents 里看到的
 *   依旧是 extract / clarify / analysis / risk / summary。
 */
export function createAnalysisGraph(
  deps: AnalysisGraphDeps,
  onNodeRun?: AnalysisNodeListener,
) {
  const {
    model,
    agents,
    extraTools = [],
    stream,
    analysisRunner,
    onAnalysisFallback,
    checkpointer,
  } = deps;

  // query / chat 直答共用的 token 回调。
  // 包成局部箭头函数而不是直接传 `stream?.onToken`：避免方法裸引用丢失 this，
  // 同时在没有流式出口时保持 undefined（让 runHandler 走 invoke）。
  const onToken = stream?.onToken
    ? (chunk: string) => stream.onToken?.(chunk)
    : undefined;

  // 分析子图只编译一次，供 analysisStep 节点复用（避免每次调用都重新编译图）。
  // MCP 工具只在这一层挂载：它们是 ReAct 行动阶段的「外部数据源」，
  // 后续的 risk / summary 只消费分析结论，不需要再次绑定工具。
  // 注意这里**不**传 stream：分析结论是中间产物，不直接展示给用户。
  const analysisSubGraph = createAnalysisSubGraph(model, undefined, extraTools);
  // Critic-Refine 子图同理：编译一次，供 summaryStep 节点复用。
  // stream 在这里注入，因为 summary 就是最终展示给用户的报告。
  const summarySubGraph = createSummarySubGraph(model, stream);

  return (
    new StateGraph(RequirementAnalysisState)
      // 入口节点：意图分类（结构化输出 + 失败降级）。
      .addNode(
        'classifier',
        wrapNode('classifier', onNodeRun, async (state) => {
          const input = requirementInput(state.messages);

          let intent: AnalysisIntent;
          try {
            // withStructuredOutput 不修改 model，而是返回「绑定了 schema 的新 Runnable」。
            // 必须显式 method: 'functionCalling'：LangChain 默认按「模型名不以 gpt- 开头即
            // 支持 json_schema」的启发式判断，会对 deepseek 误发它不支持的
            // response_format: { type: 'json_schema' } 而返回 400（见项目经验）。
            const structured = model.withStructuredOutput(
              intentClassificationSchema,
              { method: 'functionCalling' },
            );
            const result = await structured.invoke([
              new SystemMessage(CLASSIFIER_SYSTEM_PROMPT),
              new HumanMessage(input),
            ]);
            // reasoning 仅用于分类器自解释，不写入 State（State 字段是刻意收敛的）。
            intent = result.intent;
          } catch {
            // 降级：模型不可用 / 结构化解析失败时，退化为关键词匹配，保证流程不中断。
            intent = classifyByKeyword(input);
          }

          return { intent };
        }),
      )
      // query 意图：轻量直答，不走分析链。
      .addNode(
        'queryHandler',
        wrapNode('query', onNodeRun, async (state) => {
          const content = await runHandler(
            model,
            QUERY_SYSTEM_PROMPT,
            requirementInput(state.messages),
            onToken,
          );
          // 同时写 summary 以兼容旧接口：调用方若只读 summary，也能拿到本次回复。
          return { queryResponse: content, summary: content };
        }),
      )
      // chat 意图：友好回应，同样兼容 summary。
      .addNode(
        'chatHandler',
        wrapNode('chat', onNodeRun, async (state) => {
          const content = await runHandler(
            model,
            CHAT_SYSTEM_PROMPT,
            requirementInput(state.messages),
            onToken,
          );
          return { chatResponse: content, summary: content };
        }),
      )
      // 以下五个构成完整分析链（与 sub-agents.ts 的五个 Agent 一一对应）。
      .addNode(
        'extractStep',
        wrapNode('extract', onNodeRun, async (state) => {
          // extract 只做「信息搬运」：把自然语言需求抽成结构化字段，不做价值判断。
          const extracted = parseJsonOutput(
            await agents.extractAgent.invoke({
              input: requirementInput(state.messages),
            }),
            'extract',
          );
          return { extracted };
        }),
      )
      .addNode(
        'clarifyStep',
        wrapNode('clarify', onNodeRun, async (state) => {
          // clarify 读取「原始需求 + 已抽取字段」，判断信息是否足以进入分析阶段。
          const clarified = parseJsonOutput(
            await agents.clarifyAgent.invoke({
              input: requirementInput(state.messages),
              extracted: toJsonText(state.extracted),
            }),
            'clarify',
          );
          return { clarified };
        }),
      )
      .addNode(
        'analysisStep',
        wrapNode('analysis', onNodeRun, async (state) => {
          // 方案 B/C：配置开启时，由外部执行器（Deep Agent / 多专家）完成这一环节。
          // 它内部可能有自己的规划、子 Agent 与工具循环，主图只接收收敛后的两个字段。
          if (analysisRunner) {
            try {
              return await analysisRunner(state.messages);
            } catch (error) {
              // 执行器失败自动回退到内置 ReAct：只丢失「更自主的分析方式」，
              // 不丢失整轮需求分析。回调用于日志与最终结果的 fallback 标记。
              onAnalysisFallback?.(error);
            }
          }

          // 默认路径：内置 ReAct 子图。模型可先调用工具（查需求详情 / 检测冲突）再产出结论。
          // 这里用「在节点内调用子图」的方式，只把子图的最终产物（analysisResult / toolLoopCount）
          // 合并回主图，而**不**把子图内部的 messages 带回来——否则主图 messages 会被重复追加。
          const result = await analysisSubGraph.invoke({
            messages: state.messages,
            toolLoopCount: state.toolLoopCount,
          });

          return {
            analysisResult: result.analysisResult,
            toolLoopCount: result.toolLoopCount,
          };
        }),
      )
      .addNode(
        'riskStep',
        wrapNode('risk', onNodeRun, async (state) => {
          const risk = parseJsonOutput(
            await agents.riskAgent.invoke({
              input: requirementInput(state.messages),
              extracted: toJsonText(state.extracted),
            }),
            'risk',
          );
          return { risk };
        }),
      )
      .addNode(
        'summaryStep',
        wrapNode('summary', onNodeRun, async (state) => {
          // 综合报告改由 Critic-Refine 子图产出：actor（生成初版）→ critic（评审）
          // → 未通过则 refine（修订）→ 再评审，直到通过或达到修订上限。
          // 与 analysisStep 一致，采用「在节点内调用子图」的方式：只把子图的最终产物
          // （summary / critique / reviseCount）合并回主图，避免子图内部 messages 污染主图。
          const result = await summarySubGraph.invoke({
            messages: state.messages,
            extracted: state.extracted,
            analysisResult: state.analysisResult,
            risk: state.risk,
            summary: state.summary,
            critique: state.critique,
            reviseCount: state.reviseCount,
          });

          return {
            summary: result.summary,
            critique: result.critique,
            reviseCount: result.reviseCount,
          };
        }),
      )
      // 入口边：START → classifier。
      .addEdge(START, 'classifier')
      // 条件边：按 intent 分叉到 分析链 / 查询 / 闲聊。
      // 第二个参数 routeByIntent 返回「下一个节点名」，实现「业务判断（classifier）与路由决策分离」。
      .addConditionalEdges('classifier', routeByIntent)
      // 分析链：线性五步。
      .addEdge('extractStep', 'clarifyStep')
      .addEdge('clarifyStep', 'analysisStep')
      .addEdge('analysisStep', 'riskStep')
      .addEdge('riskStep', 'summaryStep')
      .addEdge('summaryStep', END)
      // 查询 / 闲聊各自直达终点。
      .addEdge('queryHandler', END)
      .addEdge('chatHandler', END)
      // checkpointer 可选：传了才按 thread_id 存取状态；不传等价于原来的无持久化编译。
      .compile({ checkpointer })
  );
}

/**
 * 条件路由：只负责「读 state.intent → 返回下一个节点名」，不做任何业务计算。
 *
 * 为什么不在这里直接跑分类？
 * 因为「分类」是有成本的动作（可能调用模型），应当做成一个可被观测、可被缓存的节点；
 * 路由函数则保持纯函数、零副作用，便于测试与推理。
 */
export function routeByIntent(
  state: AnalysisStateValue,
): 'extractStep' | 'queryHandler' | 'chatHandler' {
  switch (state.intent) {
    case 'query':
      return 'queryHandler';
    case 'chat':
      return 'chatHandler';
    default:
      return 'extractStep';
  }
}

/**
 * 一次性跑完整张图的便捷入口。
 *
 * @param input 本轮用户输入。
 * @param deps  可选依赖；不传时按「模型工厂 → 五个 Agent」现场构建默认实现，
 *              便于脚本 / 演示直接调用；在 NestJS 容器内应显式传入容器里的 model 与 agents。
 * @param threadId 可选的会话标识。当 deps 里带了 checkpointer 时，它会被映射为
 *              LangGraph 的 `configurable.thread_id`（本项目即 conversationId），
 *              同一 threadId 的多次调用共享同一份图状态；不传时每次调用独立执行。
 */
export async function runAnalysisGraph(
  input: string,
  deps: AnalysisGraphDeps = createDefaultDeps(),
  threadId?: string,
): Promise<RunAnalysisGraphOutput> {
  const graph = createAnalysisGraph(deps);
  // 图以「状态」为输入：把「一段文本」规约成一条 HumanMessage 放进 messages，
  // 后续节点统一从 messages 取本轮输入，而不是各自散落地维护一个变量。
  // 有 threadId 时作为运行时配置传入——只有挂了 checkpointer 才会真正生效。
  return threadId
    ? graph.invoke(
        { messages: [new HumanMessage(input)] },
        { configurable: { thread_id: threadId } },
      )
    : graph.invoke({ messages: [new HumanMessage(input)] });
}

/** 默认依赖：共享同一个模型实例来构建五个子 Agent（避免出现两份模型）。 */
function createDefaultDeps(): AnalysisGraphDeps {
  const model = createChatModel();
  return { model, agents: createSubAgents(model) };
}

/**
 * 调用「直答型」处理器：拼 [system, human] 两条消息，返回助手文本。
 *
 * query / chat 两个处理器结构完全同构，只是 system prompt 不同，因此抽成一个函数。
 * 传入 onToken 时走真流式（model.stream），否则用一次性的 invoke：
 * 这样无流式需求的调用方（测试、脚本）不必实现 stream，行为也与旧版一致。
 */
async function runHandler(
  model: ChatOpenAI,
  systemPrompt: string,
  input: string,
  onToken?: (chunk: string) => void,
): Promise<string> {
  const messages = [new SystemMessage(systemPrompt), new HumanMessage(input)];

  if (!onToken) {
    const response = await model.invoke(messages);
    return messageText(response);
  }

  let text = '';
  const stream = await model.stream(messages);

  for await (const chunk of stream) {
    const delta = messageText(chunk);
    if (delta.length === 0) {
      continue;
    }

    text += delta;
    onToken(delta);
  }

  return text;
}

/**
 * 关键词降级分类：仅在模型分类失败时启用。
 *
 * 规则（按优先级）：
 *   1) 命中查询语义（查询/状态/进度/报告/问题…）→ query；
 *   2) 命中分析语义（分析需求/开发/实现/设计…）→ analyze；
 *   3) 命中闲聊语义（问候/天气…）→ chat；
 *   4) 出现需求编号 → query；
 *   5) 兜底 → analyze。
 */
function classifyByKeyword(input: string): AnalysisIntent {
  const text = input.trim();

  if (/(查询|状态|进度|报告|有没有问题|怎么样了|情况|详情)/.test(text)) {
    return 'query';
  }

  if (
    /(分析需求|需求分析|开发|实现|设计|搭建|做一个|新增|支持|功能)/.test(text)
  ) {
    return 'analyze';
  }

  if (/(你好|您好|hi|hello|嗨|在吗|天气|谢谢|早上好|晚上好)/i.test(text)) {
    return 'chat';
  }

  if (/REQ-\d{8}-\d{3}/i.test(text)) {
    return 'query';
  }

  return 'analyze';
}

/**
 * 把节点函数包装成「带观测」的节点。
 *
 * @param name      节点的**逻辑名**（对外上报用，与注册用的节点 id 无关）。
 * @param onNodeRun 观测回调。
 * @param task      节点主体。
 *
 * 出错时先上报失败记录、再原样抛出，让 LangGraph 正常终止图执行（异常不会被吞掉）。
 */
function wrapNode(
  name: AnalysisNodeName,
  onNodeRun: AnalysisNodeListener | undefined,
  task: (state: AnalysisStateValue) => Promise<Partial<AnalysisStateValue>>,
) {
  return async (state: AnalysisStateValue) => {
    const startedAt = Date.now();

    try {
      const patch = await task(state);
      onNodeRun?.({
        agent: name,
        status: 'succeeded',
        durationMs: Date.now() - startedAt,
      });
      return patch;
    } catch (error) {
      onNodeRun?.({
        agent: name,
        status: 'failed',
        durationMs: Date.now() - startedAt,
        error: toErrorMessage(error),
      });
      throw error;
    }
  };
}

/**
 * 取「本轮输入文本」：从 messages 里找最近一条用户消息；找不到就退回最后一条。
 *
 * 之所以从 messages 反推、而不是单独加一个 input 字段：State 字段是刻意收敛的，
 * messages 已是「输入的载体」；若再冗余一个 input，就出现两份真相，容易不一致。
 */
function requirementInput(messages: BaseMessage[]): string {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.getType() === 'human') {
      return messageText(message);
    }
  }

  return messages.length > 0 ? messageText(messages[messages.length - 1]) : '';
}

/** 兼容 content 为字符串或多模态数组两种形态，统一转成可拼接的字符串。 */
function messageText(message: BaseMessage): string {
  return typeof message.content === 'string'
    ? message.content
    : JSON.stringify(message.content);
}

/**
 * 把子 Agent 的文本输出解析成对象。
 *
 * StringOutputParser 只负责「AIMessage -> 字符串」，并不保证内容是合法 JSON，
 * 因此这里先剥掉 ```json 代码块，再解析；失败即抛出，交给上层兜底。
 */
function parseJsonOutput(raw: string, agent: AnalysisNodeName): AgentPayload {
  const cleaned = raw
    .trim()
    .replace(/^```(?:json)?/i, '')
    .replace(/```$/, '')
    .trim();

  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch (error) {
    throw new Error(
      `${agent} Agent 输出不是合法 JSON：${toErrorMessage(error)}`,
    );
  }

  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${agent} Agent 输出的顶层结构不是 JSON 对象`);
  }

  return parsed as AgentPayload;
}

/** 把结构化产物转成提示词可读的文本（缩进便于模型识别层级）。 */
function toJsonText(payload: AgentPayload): string {
  return JSON.stringify(payload, null, 2);
}

function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
