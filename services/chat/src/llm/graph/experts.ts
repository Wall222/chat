import {
  AIMessage,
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
} from '@langchain/langgraph';
import { ToolNode } from '@langchain/langgraph/prebuilt';
import type { ChatOpenAI } from '@langchain/openai';
import { z } from 'zod';
import {
  checkConflictsTool,
  searchRequirementTool,
} from '../tools/analysis.tools.js';

/**
 * 第九章 9.2：把单 Agent 的「需求分析」子图，升级为 Supervisor + 多专家架构。
 *
 * ── 为什么要拆成多专家？────────────────────────────────────────────
 * 一个 Agent 同时背「功能拆解 / 性能 / 安全 / 合规」四类目标时会出现两个问题：
 *   1) 提示词越来越长，四类约束互相稀释，模型容易顾此失彼；
 *   2) 无法按需分工——并非每个需求都需要做安全或合规评审，一刀切既慢又费 token。
 * 于是引入 Supervisor（主管）模式：先由 supervisor 判断「这次需要哪几位专家」，
 * 再并行派发给对应专家，最后由 aggregator 把结论汇总成一份分析报告。
 *
 * ── 子图结构（fan-out / fan-in）────────────────────────────────────
 *
 *                       ┌─(被选中)─→ functionalExpert  ─┐
 *                       ├─(被选中)─→ performanceExpert ─┤
 *   START → supervisor ─┤                                ├─→ aggregator → END
 *                       ├─(被选中)─→ securityExpert    ─┤
 *                       └─(被选中)─→ complianceExpert  ─┘
 *
 *   - supervisor 之后的边是「条件边」：routeToExperts 返回一个**节点名数组**，
 *     LangGraph 会把数组里的节点放到同一个 superstep 里**并行**执行（fan-out）；
 *   - 四位专家都有指向 aggregator 的边；因为它们在同一个 superstep 完成，
 *     aggregator 只会在下一个 superstep **聚合执行一次**（fan-in / barrier）；
 *   - 未被选中的专家不会被路由到，自然不执行、不消耗 token。
 *
 * ── 关键约束（与需求一一对应）─────────────────────────────────────
 *   - 专家子图内部可以用 messages 跑 ReAct（工具循环），但它**只把结果写回自己的
 *     outputField**，绝不把内部 messages 带出来——否则 supervisor 子图的 messages
 *     会被各专家重复追加、相互污染（与主图调用 analysis 子图时的处理一致）；
 *   - aggregator 读取 state.activeExperts，**只合并被选中专家**的结论；
 *   - START / END 一律用常量，避免字符串写错；
 *   - 所有需要模型的节点都通过参数注入 model，全项目坚持「模型只创建一次」，
 *     且便于测试时替换为假模型（此处不调用 createChatModel）。
 */

/** 四位专家的逻辑名（用于 supervisor 决策、activeExperts 记录与聚合）。 */
export type ExpertName = 'functional' | 'performance' | 'security' | 'compliance';

/** 专家结论在状态里的字段名：每个专家只写自己的那一格。 */
export type ExpertOutputField =
  | 'functionalResult'
  | 'performanceResult'
  | 'securityResult'
  | 'complianceResult';

/** 专家在 supervisor 子图中的节点 id（供条件边路由与 addEdge 使用）。 */
export type ExpertNodeName =
  | 'functionalExpert'
  | 'performanceExpert'
  | 'securityExpert'
  | 'complianceExpert';

/** 逻辑名 → 结论字段名。聚合与节点回填都依赖这张映射表，避免散落魔法字符串。 */
export const EXPERT_OUTPUT_FIELD: Record<ExpertName, ExpertOutputField> = {
  functional: 'functionalResult',
  performance: 'performanceResult',
  security: 'securityResult',
  compliance: 'complianceResult',
};

/** 逻辑名 → 节点 id。routeToExperts 用它把 activeExperts 转成要并行触发的节点。 */
export const EXPERT_NODE_NAME: Record<ExpertName, ExpertNodeName> = {
  functional: 'functionalExpert',
  performance: 'performanceExpert',
  security: 'securityExpert',
  compliance: 'complianceExpert',
};

/** 逻辑名 → 中文标题。仅用于 aggregator 拼小标题与日志，让报告可读。 */
const EXPERT_LABEL: Record<ExpertName, string> = {
  functional: '功能分析',
  performance: '性能与可扩展性分析',
  security: '安全分析',
  compliance: '合规与规范分析',
};

/** 专家子图的工具循环上限：达到即强制收口，避免模型反复调工具导致死循环。 */
export const MAX_EXPERT_TOOL_LOOPS = 4;

/**
 * 专家 ReAct 子图的状态。
 *
 * 为什么把四个结论字段都放进同一个 State、而不是给每个专家各建一个 State？
 *   因为四个子图的形状完全同构，共用一份 State 可以让 createExpertSubGraph 只写一次；
 *   具体某位专家只往自己的 outputField 写值（由 finalize 节点决定），其余字段保持为空。
 *   ——「参数化 outputField」表达的就是「这位专家负责填哪一格」。
 *
 * toolLoopCount 与主图/analysis 子图一致，用「后写覆盖 + 默认 0」的 reducer：
 * @langchain/langgraph v1.4 里 Annotation 的 default 只在带 reducer 时才生效。
 */
export const ExpertSubgraphState = Annotation.Root({
  ...MessagesAnnotation.spec,
  toolLoopCount: Annotation<number>({
    reducer: (_previous, next) => next,
    default: () => 0,
  }),
  functionalResult: Annotation<string>(),
  performanceResult: Annotation<string>(),
  securityResult: Annotation<string>(),
  complianceResult: Annotation<string>(),
});

/** 专家子图状态值类型，供节点与路由函数复用。 */
type ExpertStateValue = typeof ExpertSubgraphState.State;

/**
 * createExpertSubGraph 的入参。
 *
 * 把「模型 / 工具 / 提示词 / 输出字段 / 标签」都参数化后，四类专家只是同一份
 * ReAct 模板的不同配置——这正是工厂模式的价值：结构复用，差异只体现在配置里。
 */
export interface ExpertSubGraphOptions {
  /** 共享的 ChatOpenAI 单例（由调用方注入，内部不 createChatModel）。 */
  model: ChatOpenAI;
  /** 该专家可用的工具集（不同专家职责不同，允许绑定不同的工具）。 */
  tools: StructuredToolInterface[];
  /** 该专家的系统提示词（定义职责、工具用法与输出格式）。 */
  systemPrompt: string;
  /** 该专家把最终结论写到状态里的哪个字段。 */
  outputField: ExpertOutputField;
  /** 人类可读标签，仅用于日志观测。 */
  label: string;
}

/**
 * 专家子图工厂：构建并编译一个「跑 ReAct 循环、只回填自己 outputField」的子图。
 *
 * 子图结构与第八章的 analysis 子图同构（agent 有指回自己的回边，构成工具循环）：
 *
 *   START → agent ──(有 tool_calls 且未达上限)──→ tools ──┐
 *             ↑                                            │
 *             └────────────────────────────────────────────┘
 *             │
 *             └──(无 tool_calls 或已达上限)──→ finalize → END
 *
 * 与 analysis 子图唯一的区别：finalize 不写死到 analysisResult，而是写到 outputField，
 * 这样同一份工厂就能产出四个输出到不同字段的专家。
 */
export function createExpertSubGraph(options: ExpertSubGraphOptions) {
  const { model, tools, systemPrompt, outputField, label } = options;

  // bindTools 只把「有哪些工具」告知模型（附着在请求上），不会执行任何工具。
  const modelWithTools = model.bindTools(tools);
  // ToolNode 是官方预置节点：读取最后一条 AIMessage 的 tool_calls，执行工具并返回 ToolMessage。
  const toolNode = new ToolNode(tools);

  return (
    new StateGraph(ExpertSubgraphState)
      // agent：一次「推理」。由模型决定继续调工具，还是直接给出专家结论。
      .addNode('agent', async (state: ExpertStateValue) => {
        const response = (await modelWithTools.invoke([
          new SystemMessage(systemPrompt),
          ...state.messages,
        ])) as AIMessage;

        // 只追加模型这条回复；是否继续循环由 routeAfterExpertAgent 决定。
        return { messages: [response] };
      })
      // tools：一次「行动」。执行工具、计数 +1。
      .addNode('tools', async (state: ExpertStateValue) => {
        const result = (await toolNode.invoke(state)) as {
          messages: BaseMessage[];
        };

        return {
          messages: result.messages,
          toolLoopCount: state.toolLoopCount + 1,
        };
      })
      // finalize：收口。把最后一条有文本的 AI 回复写入本专家的 outputField。
      .addNode('finalize', async (state: ExpertStateValue) =>
        buildExpertResultPatch(
          outputField,
          extractExpertConclusion(state.messages, label),
        ),
      )
      // 入口：START → agent。
      .addEdge(START, 'agent')
      // 条件边：agent 之后「继续调工具」还是「收口」。
      .addConditionalEdges('agent', routeAfterExpertAgent)
      // 回边：tools → agent，构成 ReAct 循环。
      .addEdge('tools', 'agent')
      // 收口后结束。
      .addEdge('finalize', END)
      .compile()
  );
}

/**
 * agent 之后的路由：
 *   1) 最后一条 AI 消息带 tool_calls，且工具轮次未达上限 → 'tools'（继续行动）；
 *   2) 否则（无工具调用，或已达上限）→ 'finalize'（强制收口）。
 */
export function routeAfterExpertAgent(
  state: ExpertStateValue,
): 'tools' | 'finalize' {
  const lastMessage = state.messages.at(-1);

  if (
    hasToolCalls(lastMessage) &&
    state.toolLoopCount < MAX_EXPERT_TOOL_LOOPS
  ) {
    return 'tools';
  }

  return 'finalize';
}

/**
 * 把「结论文本」装配成「只含某一个字段」的状态补丁。
 *
 * 为什么用 switch 而不是 `{ [outputField]: text }`？
 *   前者的返回类型是四个单字段对象的联合（{functionalResult:string} | ...），
 *   TS 能精确推断，可直接赋给 Partial<State>；后者会退化成索引签名，需要强制 as 断言。
 *   在没有运行时开销差异的前提下，选择类型更安全、也更易读的写法。
 */
function buildExpertResultPatch(outputField: ExpertOutputField, text: string) {
  switch (outputField) {
    case 'functionalResult':
      return { functionalResult: text };
    case 'performanceResult':
      return { performanceResult: text };
    case 'securityResult':
      return { securityResult: text };
    case 'complianceResult':
      return { complianceResult: text };
  }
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
 * 提取「最后一条有文本内容的 AI 回复」作为专家结论。
 *
 * ReAct 循环里，中间那些「请求调用工具」的 AIMessage 往往 content 为空（只有 tool_calls）；
 * 真正的结论是模型最后那条纯文本回复。若一路找到底都没有文本（例如被轮次上限强制退出），
 * 返回安全降级文案，保证 outputField 永远是非空字符串，下游聚合不会拿到 undefined。
 */
function extractExpertConclusion(messages: BaseMessage[], label: string): string {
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

  return `【${label}】未能生成结论（工具调用可能达到上限，或模型未返回文本内容），建议人工复核。`;
}

/** 兼容 content 为字符串或多模态数组两种形态，统一转成可拼接的字符串。 */
function messageText(message: BaseMessage): string {
  return typeof message.content === 'string'
    ? message.content
    : JSON.stringify(message.content);
}

// ─────────────────────────────────────────────────────────────────────
// 四位专家的提示词
// ─────────────────────────────────────────────────────────────────────

/**
 * 功能专家：站在「这块需求要做成什么样」的视角，负责功能拆解、用户故事与验收标准。
 * 这是唯一「必需」的专家——无论什么需求都至少要能说清功能边界。
 */
const FUNCTIONAL_EXPERT_PROMPT = `你是「功能分析专家」，擅长把一句话需求拆成可交付、可验收的工程语言。

## 职责
- 将需求拆解为清晰的功能模块与子功能
- 用用户故事描述每个角色要达成的目标与价值
- 给出可测试、可验收的验收标准

## 可用工具
- search_requirement(reqId)：根据需求编号查询需求详情（标题、状态、描述、约束）。
- check_conflicts(reqId, description)：检测需求与既有系统或规范是否冲突。

## 工作规则
1. 若输入含需求编号（形如 REQ-XXX），先调用 search_requirement 获取详情再分析。
2. 若功能涉及登录、认证、支付、数据导出等强耦合领域，调用 check_conflicts 检测冲突。
3. 信息足够后直接输出结论，不要再调用工具；避免对同一工具、同一参数重复调用。

## 最终输出（Markdown，至少包含以下小节）
- 功能分解
- 用户故事
- 验收标准

忠于已有信息，不要编造需求中不存在的内容。`;

/**
 * 性能与可扩展性专家：只关心「在高负载/大数据量下会不会塌」，不重复功能拆解。
 * 只需需求详情即可评估规模与约束，因此只绑定 search_requirement。
 */
const PERFORMANCE_EXPERT_PROMPT = `你是「性能与可扩展性专家」，关注需求在真实负载下是否稳定、可扩展。

## 职责
- 识别潜在的性能瓶颈（如大数据量查询、同步阻塞、批量导出）
- 给出可量化的性能指标建议（响应时间、吞吐量、并发数、数据规模上限）
- 提出可扩展性设计（缓存、异步化、分页、水平扩展）

## 可用工具
- search_requirement(reqId)：查询需求详情与约束，用于评估数据规模与调用频率。

## 工作规则
1. 若输入含需求编号，先调用 search_requirement 获取约束与规模信息。
2. 信息足够后直接输出结论；避免对同一工具、同一参数重复调用。
3. 指标要尽量可量化（给出数字或区间），避免只写「要快」「要高可用」这类空话。

## 最终输出（Markdown，至少包含以下小节）
- 性能风险点
- 性能指标建议
- 可扩展性优化建议`;

/**
 * 安全专家：以「会不会被攻破、会不会泄密」为准绳。
 * 认证/鉴权/支付等领域既涉及安全问题也与既有系统冲突，故同时绑定两个工具。
 */
const SECURITY_EXPERT_PROMPT = `你是「安全分析专家」，以攻击者视角审视需求的安全风险。

## 职责
- 识别认证、授权、会话、数据安全、注入、越权等安全风险
- 针对每个风险给出可落地的安全控制措施
- 标注风险等级（高/中/低）与影响范围

## 可用工具
- search_requirement(reqId)：查询需求详情，识别涉及的敏感数据与敏感操作。
- check_conflicts(reqId, description)：检测重复实现认证/绕过统一网关等冲突（这类冲突往往也是安全问题）。

## 工作规则
1. 若涉及登录、认证、权限、支付、个人信息等敏感领域，先用工具补齐信息。
2. 参考 OWASP 常见风险（注入、越权、敏感信息泄露、失效的访问控制）逐条排查。
3. 信息足够后直接输出结论；避免对同一工具、同一参数重复调用。

## 最终输出（Markdown，至少包含以下小节）
- 安全风险清单（含等级）
- 安全控制措施
- 需重点关注的敏感数据/操作`;

/**
 * 合规与规范专家：只关心「这样做是否违反既有规范/合规要求」。
 * 其核心动作是「查冲突、比规范」，因此主工具是 check_conflicts。
 */
const COMPLIANCE_EXPERT_PROMPT = `你是「合规与规范专家」，负责判断需求是否违反既有系统规范与数据合规要求。

## 职责
- 检查需求是否与既有系统规范、行业规范冲突（如重复建设、绕过统一网关）
- 检查数据合规要求（隐私保护、脱敏、审计留痕、最小化收集）
- 给出冲突的解决方案与合规风险等级

## 可用工具
- check_conflicts(reqId, description)：检测需求与既有系统或规范的冲突（核心工具）。
- search_requirement(reqId)：必要时查询需求详情以判断合规范围。

## 工作规则
1. 优先调用 check_conflicts 获取冲突清单，再用规范/合规视角逐条评估。
2. 冲突不能只描述问题，必须给出解决方案。
3. 信息足够后直接输出结论；避免对同一工具、同一参数重复调用。

## 最终输出（Markdown，至少包含以下小节）
- 合规要求
- 冲突点与解决方案
- 合规风险等级`;

// ─────────────────────────────────────────────────────────────────────
// 四个专家工厂：同一份 createExpertSubGraph 模板 + 不同配置
// ─────────────────────────────────────────────────────────────────────

/**
 * 功能专家子图（必需专家）。
 * 同时绑定查详情与查冲突两个工具：功能拆解既要了解需求细节，也要知道与既有系统的关系。
 */
export function createFunctionalExpert(model: ChatOpenAI) {
  return createExpertSubGraph({
    model,
    tools: [searchRequirementTool, checkConflictsTool],
    systemPrompt: FUNCTIONAL_EXPERT_PROMPT,
    outputField: 'functionalResult',
    label: EXPERT_LABEL.functional,
  });
}

/**
 * 性能与可扩展性专家子图。
 * 只绑定 search_requirement：评估规模/约束靠需求详情即可，无需冲突检测。
 */
export function createPerformanceExpert(model: ChatOpenAI) {
  return createExpertSubGraph({
    model,
    tools: [searchRequirementTool],
    systemPrompt: PERFORMANCE_EXPERT_PROMPT,
    outputField: 'performanceResult',
    label: EXPERT_LABEL.performance,
  });
}

/**
 * 安全专家子图。
 * 同时绑定查详情与查冲突：敏感领域既要看数据，也要看是否重复实现认证等冲突。
 */
export function createSecurityExpert(model: ChatOpenAI) {
  return createExpertSubGraph({
    model,
    tools: [searchRequirementTool, checkConflictsTool],
    systemPrompt: SECURITY_EXPERT_PROMPT,
    outputField: 'securityResult',
    label: EXPERT_LABEL.security,
  });
}

/**
 * 合规与规范专家子图。
 * 只绑定 check_conflicts：其核心动作就是「比对规范、发现冲突」，冲突结果已含规范信息。
 */
export function createComplianceExpert(model: ChatOpenAI) {
  return createExpertSubGraph({
    model,
    tools: [checkConflictsTool],
    systemPrompt: COMPLIANCE_EXPERT_PROMPT,
    outputField: 'complianceResult',
    label: EXPERT_LABEL.compliance,
  });
}

// ─────────────────────────────────────────────────────────────────────
// Supervisor 子图：supervisor → 并行专家 → aggregator
// ─────────────────────────────────────────────────────────────────────

/**
 * Supervisor 子图的状态。
 *
 * 与主图（RequirementAnalysisState）共享的键：
 *   messages        —— 本轮需求输入（MessagesAnnotation，进入子图时已含输入）；
 *   activeExperts   —— supervisor 判定「这次需要哪几位专家」（覆盖型）；
 *   *Result×4       —— 四位专家各自写入的结论（覆盖型，只写选中者）；
 *   analysisResult  —— aggregator 汇总后的最终产物（语义与第八章 analysis 子图一致，
 *                       这样主图 analysisStep 只需换成调用本子图即可无缝对接）。
 *
 * activeExperts 用「后写覆盖 + 默认 []」的 reducer：v1.4 里 default 必须配 reducer 才生效。
 */
export const AnalysisSupervisorState = Annotation.Root({
  ...MessagesAnnotation.spec,
  activeExperts: Annotation<ExpertName[]>({
    reducer: (_previous, next) => next,
    default: () => [],
  }),
  // 多位专家并行执行时，各自都会上报自己的工具轮次；
  // 取最大值而不是相加，表示「本次分析中最重的那条专家链路调了多少轮工具」。
  toolLoopCount: Annotation<number>({
    reducer: (previous, next) => Math.max(previous, next),
    default: () => 0,
  }),
  functionalResult: Annotation<string>(),
  performanceResult: Annotation<string>(),
  securityResult: Annotation<string>(),
  complianceResult: Annotation<string>(),
  analysisResult: Annotation<string>(),
});

/** Supervisor 子图状态值类型，供节点与路由函数复用。 */
type SupervisorStateValue = typeof AnalysisSupervisorState.State;

/**
 * Supervisor 决策的结构化输出 schema。
 *
 * 用 withStructuredOutput 把它转成「函数签名」交给模型，模型回包后按同一份 schema 解析，
 * 我们直接拿到 { experts, reasoning } 对象——其中 experts 就是「要并行触发哪些专家」。
 */
const supervisorDecisionSchema = z.object({
  experts: z
    .array(z.enum(['functional', 'performance', 'security', 'compliance']))
    .describe(
      '本次需求需要哪些专家参与分析：functional=功能、performance=性能、security=安全、compliance=合规',
    ),
  reasoning: z.string().describe('选择这些专家的一句话中文理由'),
});

/**
 * Supervisor 的系统提示词。
 *
 * 关键在「按需选择」：能省则省（简单需求只留功能专家），涉及敏感/规模/规范时才增派，
 * 这样多专家架构才既有分工价值、又不至于每个需求都无脑跑满四个专家。
 */
const SUPERVISOR_SYSTEM_PROMPT = `你是需求分析的调度主管（Supervisor）。请根据用户需求，判断本次分析需要哪些专家参与，并给出简短的中文理由。

## 可调度的专家
- functional（功能）：拆解功能模块、用户故事、验收标准。**任何需求都至少需要它。**
- performance（性能）：评估性能瓶颈、容量指标与可扩展性。适用于有高并发、大数据量、批量处理、实时性要求的场景。
- security（安全）：评估认证授权、数据安全、越权与注入等风险。适用于涉及登录、认证、权限、支付、个人信息、文件上传等场景。
- compliance（合规）：评估是否违反既有系统规范与数据合规要求（脱敏、审计、隐私）。适用于涉及数据导出、统计报表、支付、用户隐私等场景。

## 选择规则
1. 简单、纯功能类需求：只选 functional。
2. 涉及高并发/大数据量/实时性：增加 performance。
3. 涉及登录、认证、权限、支付、敏感个人信息：增加 security。
4. 涉及数据导出、统计、审计、隐私合规：增加 compliance。
5. 拿不准时宁可多选，但不要无意义地全选。

## 输出
只返回结构化结果：experts 为专家标识数组（至少包含 functional），reasoning 为一句中文理由。`;

/**
 * 构建 supervisor 节点（工厂形式）。
 *
 * 为什么是工厂而不是普通节点函数？
 *   节点需要调用模型，而按项目约定「模型只注入、不在节点内部创建」，
 *   因此把 model 作为参数传入，返回真正可注册的节点函数。
 */
export function createSupervisorNode(model: ChatOpenAI) {
  // withStructuredOutput 不修改 model，而是返回「绑定了 schema 的新 Runnable」，创建一次即可复用。
  // 必须显式 method: 'functionCalling'：LangChain 默认按「模型名不以 gpt- 开头即支持
  // json_schema」的启发式判断，会对 deepseek 误发它不支持的 response_format 而返回 400（见项目经验）。
  const structured = model.withStructuredOutput(supervisorDecisionSchema, {
    method: 'functionCalling',
  });

  return async (state: SupervisorStateValue) => {
    const result = await structured.invoke([
      new SystemMessage(SUPERVISOR_SYSTEM_PROMPT),
      new HumanMessage(requirementInput(state.messages)),
    ]);

    const activeExperts = normalizeExperts(result.experts);
    console.log(`[Supervisor] 选中专家：${activeExperts.join(', ')}`);

    // 只回填 activeExperts；路由由 routeToExperts 负责，节点保持「只写状态」。
    return { activeExperts };
  };
}

/**
 * 归一化 supervisor 的决策结果：
 *   1) 去重；
 *   2) 过滤掉非法值；
 *   3) 保证至少有一位专家（空数组会让条件边无目标可路由，且聚合会得到空报告）。
 *
 * 这是一道「模型输出不可全信」的兜底——结构化输出降低了格式出错概率，但语义仍需校验。
 */
function normalizeExperts(raw: ExpertName[]): ExpertName[] {
  const unique = Array.from(new Set(raw));
  const valid = unique.filter((name) =>
    (Object.keys(EXPERT_OUTPUT_FIELD) as ExpertName[]).includes(name),
  );

  return valid.length > 0 ? valid : ['functional'];
}

/**
 * supervisor 之后的条件路由：把 activeExperts 映射成**节点名数组**。
 *
 * 返回数组是 LangGraph 的 fan-out 语义：数组里的节点会在同一 superstep 内并行执行。
 * 这也是「条件边 routeToExperts 返回数组以触发并行执行」这条约束的落点。
 */
export function routeToExperts(
  state: SupervisorStateValue,
): ExpertNodeName[] {
  const active = state.activeExperts.length > 0 ? state.activeExperts : ['functional' as ExpertName];

  return active.map((name) => EXPERT_NODE_NAME[name]);
}

/**
 * 构建「专家节点」：调用专家子图，并**只把该专家的结论字段**回填到 supervisor 子图。
 *
 * 为什么要在节点里手动调用子图，而不是把编译好的子图直接 addNode 挂上去？
 *   若直接挂子图，子图内部写入的 messages 会顺着共享通道冒泡回 supervisor 子图，
 *   导致同一批消息被 N 个专家重复追加、相互污染。手动调用可以精确控制「只取 outputField」，
 *   与主图 analysisStep 调用 analysis 子图的做法完全一致。
 */
function createExpertNode(
  graph: ExpertSubGraph,
  outputField: ExpertOutputField,
  label: string,
) {
  return async (state: SupervisorStateValue) => {
    // 每位专家都从「本轮原始 messages」出发，彼此独立，不共享各自的工具循环历史。
    const result = await graph.invoke({ messages: state.messages });
    const text = result[outputField] ?? '';

    console.log(`[Expert] ${label} 完成`);

    // 同时上报该专家子图的工具轮次，供主图分析节点回传 toolLoopCount。
    return {
      ...buildExpertResultPatch(outputField, text),
      toolLoopCount: result.toolLoopCount ?? 0,
    };
  };
}

/**
 * 构建 aggregator 节点：按 activeExperts **只合并被选中专家**的结论。
 *
 * 为什么要检查 activeExperts，而不是无脑拼四个字段？
 *   未被选中的专家根本没执行，其字段为空。如果把它们也拼进报告，会出现一堆
 *   「本需求无需性能评审」之类的噪声，甚至误导读者以为做过该项分析。
 */
export function createAggregatorNode() {
  return async (state: SupervisorStateValue) => {
    const active: ExpertName[] =
      state.activeExperts.length > 0 ? state.activeExperts : ['functional'];

    const sections = active.map((name) => {
      const text = state[EXPERT_OUTPUT_FIELD[name]] ?? '';
      return `## ${EXPERT_LABEL[name]}\n\n${text.trim().length > 0 ? text : '（该专家未产出结论）'}`;
    });

    const merged = `# 多专家需求分析\n\n${sections.join('\n\n')}`;
    console.log(`[Aggregator] 汇总 ${active.length} 位专家结论`);

    // 复用 analysisResult 字段，保持与第八章 analysis 子图的对外契约一致；
    // toolLoopCount 随之带出，主图的分析节点才能把它写回自己的状态。
    return { analysisResult: merged, toolLoopCount: state.toolLoopCount };
  };
}

/** 编译后的专家子图类型（四类专家返回值同构）。 */
type ExpertSubGraph = ReturnType<typeof createFunctionalExpert>;

/**
 * 构建并编译「Supervisor + 多专家」分析子图。
 *
 * @param model 共享的 ChatOpenAI 单例（supervisor 与四位专家都复用它，且各自 bindTools）。
 *
 * 结构与边：
 *   START → supervisor → (条件边 routeToExperts，返回节点名数组) → 选中的专家（并行）
 *         → aggregator → END
 *
 * 把「专家子图编译一次、供节点复用」，避免每次调用都重新 compile。
 */
export function createAnalysisSupervisorSubGraph(model: ChatOpenAI) {
  // supervisor 节点（结构化输出决策）。
  const supervisor = createSupervisorNode(model);

  // 四位专家子图：各自编译一次，供对应节点复用。
  const experts: Record<ExpertName, ExpertSubGraph> = {
    functional: createFunctionalExpert(model),
    performance: createPerformanceExpert(model),
    security: createSecurityExpert(model),
    compliance: createComplianceExpert(model),
  };

  return (
    new StateGraph(AnalysisSupervisorState)
      // 调度节点：决定需要哪些专家。
      .addNode('supervisor', supervisor)
      // 四位专家节点：被路由到才执行；只回填各自的结论字段。
      .addNode(
        'functionalExpert',
        createExpertNode(experts.functional, 'functionalResult', EXPERT_LABEL.functional),
      )
      .addNode(
        'performanceExpert',
        createExpertNode(experts.performance, 'performanceResult', EXPERT_LABEL.performance),
      )
      .addNode(
        'securityExpert',
        createExpertNode(experts.security, 'securityResult', EXPERT_LABEL.security),
      )
      .addNode(
        'complianceExpert',
        createExpertNode(experts.compliance, 'complianceResult', EXPERT_LABEL.compliance),
      )
      // 聚合节点：只合并被选中专家的结论。
      .addNode('aggregator', createAggregatorNode())
      // 入口：START → supervisor。
      .addEdge(START, 'supervisor')
      // 条件边：按 activeExperts 并行 fan-out 到选中的专家。
      .addConditionalEdges('supervisor', routeToExperts)
      // fan-in：四位专家都指向 aggregator；同一 superstep 完成后 aggregator 只执行一次。
      .addEdge('functionalExpert', 'aggregator')
      .addEdge('performanceExpert', 'aggregator')
      .addEdge('securityExpert', 'aggregator')
      .addEdge('complianceExpert', 'aggregator')
      // 聚合完结束。
      .addEdge('aggregator', END)
      .compile()
  );
}

/**
 * 取「本轮输入文本」：从 messages 里找最近一条用户消息；找不到就退回最后一条。
 * 与主图 / 其他子图同名工具保持一致，保证各层拿到的输入一致。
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
