import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { HumanMessage, type BaseMessage } from '@langchain/core/messages';
import type { StructuredToolInterface } from '@langchain/core/tools';
import type { ChatOpenAI } from '@langchain/openai';
import { MCP_TOOLS } from '../../mcp/mcp.module.js';
import type { AnalysisStreamSink } from '../streaming.js';
import {
  createAnalysisGraph,
  type AgentPayload,
  type AnalysisIntent,
  type AnalysisNodeName,
} from '../graph/requirement-analysis-graph.js';
import type { LangChainConfig } from '../../config/load-langchain-config.js';
import { CHAT_MODEL, LANGCHAIN_CONFIG } from '../llm.service.js';
import { DeepAnalysisService } from './deep-analysis.service.js';
import { ExpertAnalysisService } from './expert-analysis.service.js';
import { SUB_AGENTS, type SubAgents } from './sub-agents.js';

/**
 * 编排模式：fixed（固定编排）。
 *
 * 固定编排的含义是「流程由代码写死」，而不是由模型自己决定下一个该找谁：
 *   意图分类 → (analyze) 抽取→澄清→分析→风控→汇总 / (query) 查询 / (chat) 闲聊
 * 好处是路径可预测、可观测、可测试；代价是灵活性差（无法按需求类型跳步）。
 * 对照场景：如果是「动态编排」，下一步该调用哪个 Agent 会交给模型路由决定。
 */
export const ORCHESTRATOR_MODE = 'fixed';

/**
 * 参与编排的节点名称。用于 usedAgents 与 steps 的可观测记录。
 *
 * 直接复用状态图的节点逻辑名（AnalysisNodeName），避免两处各维护一份枚举而漂移：
 * 除五个分析 Agent 外，还包含 classifier（意图分类）与 query / chat（直答处理器），
 * 因为它们在本次执行中同样真实「跑过」，步骤记录应如实反映。
 */
export type AgentName = AnalysisNodeName;

/**
 * 流程终态：
 * - completed：走完全流程并产出了报告；
 * - need_clarification：澄清闸门拦截，流程主动终止，等用户补充信息；
 * - failed：任一环节抛错，流程终止并转人工。
 */
export type OrchestratorStatus = 'completed' | 'need_clarification' | 'failed';

/** 兜底策略。失败时固定为 'manual_review'（转人工复核）；Deep Agent 失败自动回退时为 'internal_react'。 */
export type OrchestratorFallback = 'manual_review' | 'internal_react' | null;

/**
 * 结构化错误：只暴露「可分类、可判断是否重试」的最小信息。
 * 内部堆栈只进服务端日志，不回传客户端。
 */
export interface OrchestratorError {
  code: string;
  message: string;
  retryable: boolean;
}

/**
 * 单次分析的硬超时（毫秒）。
 *
 * 为什么需要它？LLM 与工具调用都可能卡住，若没有上限，SSE 连接会一直挂着，
 * 会话消息也迟迟不落库。超时通过 AbortSignal 传给 LangGraph，
 * 让内部可取消的调用尽早停止，而不是只在外层 Promise.race 里“假装结束”。
 */
const ANALYSIS_TIMEOUT_MS = parsePositiveInteger(
  process.env.ANALYSIS_TIMEOUT_MS,
  120_000,
);

/** 单个执行步骤的运行记录，用于排查「卡在哪一步、跑了多久」。 */
export interface OrchestratorStep {
  agent: AgentName;
  status: 'succeeded' | 'failed';
  durationMs: number;
  error?: string;
}

/**
 * 编排的运行期选项：只影响「怎么把过程告诉调用方」，不改变编排结果。
 *
 * 这两个回调都刻意与 OrchestratorResult 分离：
 *   - onStep 是过程事件（可能发生多次）；
 *   - stream 是最终回答的增量输出。
 * 把它们放进返回值会让「一次请求」变成「一个事件序列」，破坏现有的同步契约。
 */
export interface OrchestrateOptions {
  /** 每个节点跑完时回调一次，用于 SSE 推送「当前进行到哪一步」。 */
  onStep?: (step: OrchestratorStep) => void;
  /** 最终回答的流式出口（query/chat 直答 与 summary 报告）。 */
  stream?: AnalysisStreamSink;
}

export interface OrchestratorResult {
  mode: string;
  status: OrchestratorStatus;
  /** 需要澄清时非空；其它状态为空数组。 */
  clarificationQuestions: string[];
  usedAgents: AgentName[];
  fallback: OrchestratorFallback;
  steps: OrchestratorStep[];
  /** 汇总 Agent 产出的 Markdown 报告；未走到汇总环节时为 null。 */
  report: string | null;
  /**
   * 本轮意图分类结果：'analyze' | 'query' | 'chat'。
   *
   * 为什么要把 intent 也回传？它是「本轮是否进入分析链（进而进入 analysis 子图）」的
   * 根因判据——只有 analyze 才会沿 extract→clarify→analysis→risk→summary 走下去，
   * 也才会执行 analysisStep 里的 ReAct 子图；query/chat 会被直答处理器短路，永不进子图。
   * 因此调用方无需解析日志，用 `intent === 'analyze'` 即可判断。
   * failed 时图可能尚未跑到分类节点，此时为 undefined（表示未完成判定，而非「没进子图」）。
   */
  intent?: AnalysisIntent;
  /**
   * analysis 子图内的工具调用轮次（与子图共享的 toolLoopCount）。
   *
   * 语义：> 0 表示子图确实跑了 ReAct 工具循环；0 有两种可能——进了子图但模型判定无需工具，
   * 或根本没进子图（intent 为 query/chat）。因此判断「进没进子图」应以 intent 为准，
   * 本字段用于量化子图内部的工具调用强度。
   */
  toolLoopCount?: number;
  /** 失败时的结构化原因；成功/澄清时为 undefined。 */
  error?: OrchestratorError;
}

/**
 * 需求分析的多 Agent 固定编排服务。
 *
 * ⚠️ 实现已迁移到 LangGraph（见 graph/requirement-analysis-graph.ts）。
 * 本服务现在只做两件事：
 *   1) 把外部输入规整好（并入检索上下文），构建需求分析图并执行；
 *   2) 把图的最终状态映射回对外的 OrchestratorResult 契约（status/report/steps...）。
 *
 * 为什么保留这一层、而不是让调用方直接跑图？
 * 因为「状态图」是内部实现细节，而 OrchestratorResult 是对外稳定契约：
 * /api/agents/orchestrate 与统一分析入口都依赖它（status、report、steps 等字段）。
 * 用一个薄服务把「图的形状」与「对外契约」隔开，将来图的节点/边怎么改，调用方都不受影响。
 *
 * 它依赖已构建好的五个链（SUB_AGENTS），以及共享的模型单例（CHAT_MODEL）——
 * 后者用于图的意图分类（withStructuredOutput）与 query/chat 直答（invoke）。
 * 这种分工让编排层可以纯粹用假 Agent / 假模型做单元测试——不产生 token 消耗。
 */
@Injectable()
export class OrchestratorService {
  private readonly logger = new Logger(OrchestratorService.name);

  constructor(
    @Inject(SUB_AGENTS) private readonly agents: SubAgents,
    @Inject(CHAT_MODEL) private readonly model: ChatOpenAI,
    @Inject(LANGCHAIN_CONFIG) private readonly config: LangChainConfig,
    /**
     * 方案 B 的 Deep Agent 执行器：只接管 analysisStep，其余节点与对外契约不变。
     * 由 AdvancedModule 提供（与 SUB_AGENTS 同模块），因此不需要 @Optional()。
     */
    private readonly deepAnalysis: DeepAnalysisService,
    /**
     * 方案 C 的多专家执行器：只接管 analysisStep，其余节点与对外契约不变。
     * 由 AdvancedModule 提供，与 deepAnalysis 二选一（deepAnalysis 优先）。
     */
    private readonly expertAnalysis: ExpertAnalysisService,
    /**
     * MCP 工具是可选的：McpModule 连接失败时它会是空数组（见 mcp.module.ts），
     * 用 @Optional() 也让不引入 McpModule 的测试/脚本可以只传前两个依赖。
     */
    @Optional()
    @Inject(MCP_TOOLS)
    private readonly extraTools: StructuredToolInterface[] = [],
  ) {}

  /**
   * 执行一次完整的需求分析协作流程。
   *
   * @param input            要分析的需求文本（调用方通常已把会话历史拼进来）。
   * @param retrievedContext 语义检索得到的「参考文档」文本，可为空。
   *                         它属于「背景资料」而非「需求本身」，因此与 input 分开传参，
   *                         由本方法统一并入每个子 Agent 的输入。
   * @param options          运行期回调（步骤事件 / 流式输出）。不传时行为与旧版完全一致。
   *
   * 为什么在编排层统一合并上下文，而不是改 5 个提示词各加一个变量？
   * 因为五个子 Agent 都以 { input } 作为共同输入，只要在调用前合并一次，
   * 就能保证「抽取、澄清、分析、风控、汇总」看到的是同一份上下文；
   * 若每个模板各写一份，很容易漏改或顺序不一致，导致不同 Agent 各说各话。
   *
   * 之所以用 try/catch 包住主流程而不是在各步骤分别兜底：
   * 多 Agent 流程里任何一环失败，产出的报告都是「残缺但看起来完整」的，
   * 这种半成品比直接失败更危险，所以统一终止并标记 manual_review。
   */
  async orchestrate(
    input: string,
    retrievedContext = '',
    options: OrchestrateOptions = {},
  ): Promise<OrchestratorResult> {
    const steps: OrchestratorStep[] = [];
    const usedAgents: AgentName[] = [];
    const startedAt = Date.now();
    // Deep Agent / 多专家执行器运行期失败时，图会自动回退到内置 ReAct；
    // 这个标记用于在最终结果里如实反映「本次报告来自回退路径」。
    let analysisFallbackUsed = false;

    // 把检索上下文并进输入。为空时（如 /api/agents/orchestrate 直接调用）保持原样，
    // 不强行追加「参考文档：无」这类噪音，避免污染单轮调用的输入。
    const analysisInput = buildAnalysisInputWithContext(
      input,
      retrievedContext,
    );

    // 方案 B 的开关：开启时把 analysisStep 交给 Deep Agent，关闭时回退到内置 ReAct 子图。
    // 这里显式包一层箭头函数有两个原因：
    //   1) 把 this 绑定固定在闭包里，避免方法引用丢失 this；
    //   2) 让状态图只依赖「messages → 分析结果」这个函数契约，不把 NestJS 服务泄漏进图。
    // 两种执行器互斥，优先级明确：deepAnalysis > expertAnalysis > 内置 ReAct。
    // 这样旧配置（只有 deepAnalysis）行为完全不变，新增开关不会悄悄改变线上路径。
    const analysisRunner = this.config.features.deepAnalysis
      ? (messages: BaseMessage[]) => this.deepAnalysis.run(messages)
      : this.config.features.expertAnalysis
        ? (messages: BaseMessage[]) => this.expertAnalysis.run(messages)
        : undefined;

    // 构建需求分析图，并把「节点运行记录」回调接到两个观测数组上。
    // 这等价于旧实现里的 runStep 埋点：图每跑完一个节点就上报一次，
    // 于是 steps（含耗时/成败）与 usedAgents（含顺序）依旧被完整记录。
    const graph = createAnalysisGraph(
      {
        model: this.model,
        agents: this.agents,
        extraTools: this.extraTools,
        stream: options.stream,
        analysisRunner,
        // 执行器失败不向上抛，而是记日志并让图继续走内置 ReAct。
        // 这正是 P0 要求的「Deep Agent 失败自动回退」，避免整轮分析直接失败。
        onAnalysisFallback: (error) => {
          analysisFallbackUsed = true;
          this.logger.warn(
            `analysisStep 执行器失败，回退到内置 ReAct：${toErrorMessage(error)}`,
          );
        },
      },
      (run) => {
        usedAgents.push(run.agent);
        const step: OrchestratorStep = {
          agent: run.agent,
          status: run.status,
          durationMs: run.durationMs,
          error: run.error,
        };
        steps.push(step);
        // 先落本地记录、再通知外部：即便 SSE 写失败，结果里的 steps 也完整。
        options.onStep?.(step);
      },
    );

    // 用 AbortController 给整轮分析设置硬上限：超时后 LangGraph 内部可取消的
    // 模型/工具调用会收到 abort 信号，避免请求无限挂起。
    const controller = new AbortController();
    const timeoutTimer = setTimeout(() => controller.abort(), ANALYSIS_TIMEOUT_MS);

    try {
      // 一次 invoke 即按意图分叉执行：
      //   analyze → classifier → extract → clarify → analysis → risk → summary → END
      //   query   → classifier → queryHandler → END
      //   chat    → classifier → chatHandler  → END
      // 因此 steps 会随着 intent 自动「只记录实际跑过的节点」。
      // 图以「状态」为输入：把已拼接上下文的需求文本包成一条 HumanMessage，
      // 之后节点统一从 messages 取本轮需求。
      const finalState = await graph.invoke(
        {
          messages: [new HumanMessage(analysisInput)],
        },
        { signal: controller.signal },
      );

      // 从终态取出「意图」与「子图工具轮次」用于对外观测：
      // 这两个值只在图跑完后才有意义，因此放在 invoke 之后统一读取。
      const intent = finalState.intent;
      const toolLoopCount = finalState.toolLoopCount;

      // 只记录结构化运行信息，不记录用户原文：日志会长期保存，
      // prompt 与业务内容默认不进 stdout（与可观测方案里的脱敏原则一致）。
      this.logger.log(
        `图执行完成 intent=${intent ?? 'unknown'} durationMs=${
          Date.now() - startedAt
        } steps=${steps.length}${
          analysisFallbackUsed ? ' fallback=internal_react' : ''
        }`,
      );

      // 澄清闸门：把 clarify Agent 的产物规范化成决策对象。
      // 注意——图本身是纯线性的（会跑完全部节点），「是否需要澄清」在这里作为
      // 终态语义判定：命中则对外报 need_clarification 并丢弃报告。
      const decision = toClarifyDecision(finalState.clarified ?? {});

      if (decision.needsClarification) {
        return {
          mode: ORCHESTRATOR_MODE,
          status: 'need_clarification',
          clarificationQuestions: decision.questions,
          usedAgents,
          fallback: analysisFallbackUsed ? 'internal_react' : null,
          steps,
          report: null,
          intent,
          toolLoopCount,
        };
      }

      // 汇总环节的产物即最终报告；图正常结束时 summary 一定有值。
      return {
        mode: ORCHESTRATOR_MODE,
        status: 'completed',
        clarificationQuestions: [],
        usedAgents,
        fallback: analysisFallbackUsed ? 'internal_react' : null,
        steps,
        report: finalState.summary ?? null,
        intent,
        toolLoopCount,
      };
    } catch (error) {
      // 失败时不再向调用方抛异常，而是返回结构化结果：
      // 上游更关心「该不该转人工」，错误细节进服务端日志，客户端只拿分类。
      const timedOut = controller.signal.aborted;
      const message = timedOut
        ? `分析超时（超过 ${ANALYSIS_TIMEOUT_MS}ms）`
        : toErrorMessage(error);

      this.logger.error(
        `分析失败 durationMs=${Date.now() - startedAt} steps=${
          steps.length
        } code=${timedOut ? 'ANALYSIS_TIMEOUT' : 'ORCHESTRATION_FAILED'}: ${message}`,
        error instanceof Error ? error.stack : undefined,
      );

      return {
        mode: ORCHESTRATOR_MODE,
        status: 'failed',
        clarificationQuestions: [],
        usedAgents,
        fallback: 'manual_review',
        steps,
        report: null,
        error: {
          code: timedOut ? 'ANALYSIS_TIMEOUT' : 'ORCHESTRATION_FAILED',
          message,
          retryable: true,
        },
      };
    } finally {
      clearTimeout(timeoutTimer);
    }
  }
}

/** 澄清判断的规范化结果。 */
interface ClarifyDecision {
  needsClarification: boolean;
  questions: string[];
}

/**
 * 把 clarify Agent 的输出收敛成可安全使用的决策对象。
 *
 * 为什么这里必须校验，而不像普通内部函数那样直接信任入参？
 * 因为这份数据来自模型，属于「系统边界之外」的不可信输入：
 * needsClarification 一旦被误读成 true，用户会被要求补充根本不需要的信息；
 * 被误读成 false，则残缺需求会被直接放行到分析阶段。
 */
function toClarifyDecision(payload: AgentPayload): ClarifyDecision {
  const needsClarification = payload.needsClarification === true;
  const questions = toStringArray(payload.questions);

  if (needsClarification && questions.length === 0) {
    throw new Error('clarify Agent 判定需要澄清，但未给出任何问题');
  }

  return { needsClarification, questions };
}

/** 把未知异常转成可读文案，供日志与结构化错误使用。 */
function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 读取正整数环境变量：缺失/非法时用默认值，避免 NaN 让 setTimeout 立刻触发。 */
function parsePositiveInteger(
  value: string | undefined,
  defaultValue: number,
): number {
  const parsed = Number(value);

  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : defaultValue;
}

/** 只保留非空字符串，过滤掉模型可能混入的 null / 数字 / 空串。 */
function toStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }

  return value
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

/**
 * 把「参考文档」并入需求输入。
 *
 * 分段与标注刻意做得很显眼（分隔线 + 标题 + 优先级说明），原因是：
 * 检索片段是「可能相关」的背景资料，而 input 才是「用户真正提出的需求」；
 * 若把两者直接混在一起，模型在信息冲突时可能采信文档而偏离用户诉求。
 * 因此显式声明「需求优先」，让冲突时的取舍有明确规则。
 *
 * 上下文为空时原样返回，不追加任何空标题——保持单轮直接调用时输入的干净。
 */
function buildAnalysisInputWithContext(
  input: string,
  retrievedContext: string,
): string {
  const context = retrievedContext.trim();

  if (!context) {
    return input;
  }

  return [
    input,
    '',
    '--- 参考文档（来自用户知识库的检索结果，仅供补充参考；如与上述需求描述冲突，以需求描述为准） ---',
    '',
    context,
  ].join('\n');
}
