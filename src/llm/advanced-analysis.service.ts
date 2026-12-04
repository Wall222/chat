import { Inject, Injectable, Logger } from '@nestjs/common';
import { AIMessage, HumanMessage, SystemMessage, type BaseMessage } from '@langchain/core/messages';
import type { ChatOpenAI } from '@langchain/openai';
import {
  OrchestratorService,
  type AgentName,
  type OrchestratorError,
  type OrchestratorFallback,
  type OrchestratorResult,
  type OrchestratorStatus,
  type OrchestratorStep,
} from './agents/orchestrator.service.js';
import type { AnalysisStreamSink } from './streaming.js';
import {
  SearchService,
  type SearchResult,
} from '../document/search.service.js';
import type { AnalysisIntent } from './graph/requirement-analysis-graph.js';
import { DbChatMessageHistory } from '../message/db-chat-history.js';
import { MessageService } from '../message/message.service.js';
import { MessageRole, Prisma } from '../generated/prisma/client.js';
import { UIFlowService } from './ui-protocol/ui-flow.service.js';
import type { UIResponse } from './ui-protocol/ui-types.js';
import {
  compressConversation,
  type SummaryModel,
} from './context/conversation-compressor.js';
import { trimMessagesForContext } from './context/message-trimmer.js';
import { CHAT_MODEL, LANGCHAIN_CONFIG } from './llm.service.js';
import type { LangChainConfig } from '../config/load-langchain-config.js';
import { AnalysisRunService } from './observability/analysis-run.service.js';

/**
 * 默认检索条数（仅作注释参考）。
 *
 * 实际条数来自 config.retrieval.topK；硬编码常量已被移除，
 * 避免「YAML 改了 topK、会话仍用 3」这种配置与实际不一致。
 */

/**
 * 上下文预算：先裁剪条数，再把更早的消息压成摘要。
 *
 * 为什么不能全量拼历史？每轮都会把历史原样带进 Agent 输入，长对话的输入 token
 * 会随轮次线性增长，既贵又容易让模型迷失重点。
 *   1) 裁剪只保留最近 20 条（零成本，直接遗忘更早内容）；
 *   2) 压缩在「仍超过 10 条」时把更早的 10 条总结成一条摘要（一次模型调用）。
 * 两者组合把输入规模控制在常数级，同时保留早期需求编号、约束等关键事实。
 */
const CONTEXT_MAX_MESSAGES = 20;
const CONTEXT_KEEP_RECENT = 10;

/**
 * `analyze` 的返回结构 = 编排结果 + 持久化信息 + 本轮检索到的文档。
 *
 * 字段直接摊平而不是嵌一层 `{ orchestration: {...} }`：
 * 调用方真正要判断的是「这次分析成没成、报告在哪、要不要追问、用到了哪些文档」，
 * 都是顶层信息，摊平后少一层解构，也便于直接 JSON 序列化返回。
 */
export interface AdvancedAnalysisResult {
  conversationId: string;
  mode: string;
  status: OrchestratorStatus;
  /** 需要澄清时非空：这些就是要回抛给用户的问题。 */
  clarificationQuestions: string[];
  usedAgents: AgentName[];
  /** 失败时为 'manual_review'（转人工），正常为 null。 */
  fallback: OrchestratorFallback;
  steps: OrchestratorStep[];
  /**
   * 本轮意图：'analyze' 才代表进入了分析链，也才会执行 analysis 子图；
   * 'query' / 'chat' 走直答处理器，永不进子图。用于判断「这轮对话进没进子图」。
   */
  intent?: AnalysisIntent;
  /** analysis 子图内的工具调用轮次；配合 intent 判断子图内部的工具调用强度。 */
  toolLoopCount?: number;
  /** 汇总 Agent 产出的完整需求分析报告（Markdown）；未产出时为 null。 */
  report: string | null;
  /**
   * 本轮写进 messages 表的助手结论文本（正常即报告全文）。
   * 前端当前按 `reply` 渲染助手气泡，因此这里显式回传，避免接口升级后页面空白。
   */
  reply: string;
  /**
   * `need_clarification` 时附带：启动会话内交互流程要渲染的组件；其它情况为空数组。
   * 组件会随 assistant 消息写入 messages.metadata，因此刷新后仍可回放。
   */
  components: UIResponse[];
  /** 本次参与分析的检索片段（来自当前用户自己的文档）。 */
  retrievedDocuments: SearchResult[];
  /** 失败时的结构化原因（与编排层契约一致）。 */
  error?: OrchestratorError;
}

/**
 * analyze 的运行期选项。
 *
 * 这里刻意保持「可选」：原来的三参数调用（会话内交互流程、测试）无需改动，
 * 只有需要 SSE 的入口（/chat/stream）才传入回调。
 */
export interface AnalyzeOptions {
  /** 最终回答的逐 token 出口。 */
  stream?: AnalysisStreamSink;
  /** 每个 Agent 节点的完成事件，用于前端展示进度。 */
  onStep?: (step: OrchestratorStep) => void;
  /**
   * 为 true 时不挂「选择需求类型」卡片。
   * 用于用户已经填过表单、被澄清闸门打回后改为纯文本补充的场景：
   * 此时再让用户重新选类型/填表就是重复收集，应该直接引导他在输入框补充。
   */
  suppressClarificationComponents?: boolean;
}

/**
 * 统一分析入口：把「会话历史 + 用户文档检索 + 多 Agent 编排 + 消息持久化」
 * 串成一条业务闭环。
 *
 * 它与此前各章节能力的关系：
 *   - DbChatMessageHistory（第 12 章）：从 messages 表读取**持久化**的会话历史，
 *     替代进程内 MemorySaver —— 进程重启/多实例下上下文都不会丢；
 *   - SearchService（pgvector 检索）：在当前用户的文档范围内做语义检索，
 *     把命中的分片作为「参考文档」交给后续 Agent；
 *   - OrchestratorService（第 16 章）：无状态的固定编排，负责抽取→澄清→分析/风控→汇总；
 *   - MessageService（第 12 章）：把本轮的用户输入与最终结论写回 messages 表。
 *
 * 为什么把这些步骤收在 Service 而不是 Controller？
 * Controller 的职责是「解析 HTTP 输入、组装 HTTP 输出」；检索、编排、写库属于业务逻辑。
 * 放在服务层后：可被其它入口复用（例如后台任务、定时分析），也能在没有 HTTP 的情况下做单元测试。
 */
@Injectable()
export class AdvancedAnalysisService {
  private readonly logger = new Logger(AdvancedAnalysisService.name);

  constructor(
    private readonly orchestrator: OrchestratorService,
    private readonly search: SearchService,
    private readonly messageService: MessageService,
    // 交互流程状态机：需要澄清时用它产出「选择需求类型」等组件。
    private readonly uiFlow: UIFlowService,
    // 压缩历史需要一次模型调用；复用全局唯一模型，不额外创建实例。
    @Inject(CHAT_MODEL) private readonly model: ChatOpenAI,
    // 运行记录落库（P2）：best-effort，失败不影响用户本轮对话。
    private readonly analysisRun: AnalysisRunService,
    // 检索开关、模式与 topK 都来自配置，避免会话层再维护一份硬编码。
    @Inject(LANGCHAIN_CONFIG) private readonly config: LangChainConfig,
  ) {}

  /**
   * 对当前会话的一轮输入做完整分析，并把结果沉淀回该会话。
   *
   * 六步流程（对应需求定义的顺序）：
   *   1) DbChatMessageHistory 读取该会话的历史消息；
   *   2) SearchService 在当前用户文档内做语义检索（topK=3）；
   *   3) 把「历史对话 + 本轮输入」拼成自包含的分析输入（检索上下文在第 4 步单独传入）；
   *   4) OrchestratorService.orchestrate() 执行多 Agent 分析；
   *   5) 把用户输入与最终结论写入 messages 表（一次事务外的两条追加）；
   *   6) 返回 report、usedAgents、retrievedDocuments 等。
   *
   * @param userId         当前登录用户 id（来自 JWT）。用于检索时的用户隔离，
   *                       保证模型只能看到「提问者自己」的文档。
   * @param conversationId 会话 id。既是历史的来源，也是结论的落点。
   * @param input          用户本轮原始输入。
   * @param options        可选的流式出口与步骤回调；不传时走原来的「跑完一次性返回」。
   */
  async analyze(
    userId: string,
    conversationId: string,
    input: string,
    options: AnalyzeOptions = {},
  ): Promise<AdvancedAnalysisResult> {
    const startedAt = Date.now();

    // 1) 读取会话历史。
    //    DbChatMessageHistory 只是「某会话在数据库中的视图」：它不缓存任何消息，
    //    getMessages() 每次都实时查库，因此不存在缓存过期或多实例不一致的问题。
    //    注意此刻**还没有**写入本轮 input，所以读到的历史不包含当前这句，
    //    当前句会作为独立参数传给编排层，避免同一内容在上下文里出现两次。
    const history = new DbChatMessageHistory(
      this.messageService,
      conversationId,
    );
    const historyMessages = await history.getMessages();

    // 1.1) 上下文预算：先按条数裁剪，再把更早的消息压缩成摘要。
    //      压缩会多一次模型调用，因此只在「裁剪后仍超过 keepRecent」时发生；
    //      失败时回退到裁剪结果，不能因为压缩失败就让整轮对话不可用。
    const contextMessages = await this.buildContextMessages(historyMessages);

    // 2) 语义检索当前用户的文档。
    //    userId 来自 JWT 而非请求体，用户无法通过参数读到别人的文档；
    //    query 直接用本轮输入：它通常就是本次分析要回答/扩展的核心诉求。
    //    retrieval.enabled=false 时完全不注入文档，保持显式关闭语义；
    //    检索失败时降级为空上下文：知识库不可用不应该让整轮对话直接失败，
    //    但必须在日志里留下明确原因，便于区分「没有资料」与「检索坏了」。
    let retrievedDocuments: SearchResult[] = [];
    if (this.config.retrieval.enabled) {
      try {
        const retrieval = await this.search.search(
          input,
          userId,
          this.config.retrieval.topK,
        );
        retrievedDocuments = retrieval.documents;

        if (retrieval.diagnostics.degraded) {
          this.logger.warn(
            `检索发生降级：stage=${retrieval.diagnostics.failureStages.join(
              ',',
            )} mode=${retrieval.diagnostics.mode}`,
          );
        }
      } catch (error) {
        this.logger.warn(`文档检索失败，降级为空上下文：${toErrorMessage(error)}`);
      }
    }

    // 3) 拼接历史 + 本轮输入。
    //    为什么必须带上历史？用户本轮可能只说「帮我出份报告」，真正描述需求的内容在前几轮。
    //    而编排层是无状态的（不认识 conversationId、不会自己读库），不拼进去就会「答非所问」。
    const analysisInput = buildAnalysisInput(contextMessages, input);

    // 4) 多 Agent 分析。检索上下文作为独立参数传入，由编排层统一并入每个子 Agent 的输入，
    //    保证「分析与风控看到的是同一份参考文档」，而不是各拼各的。
    const retrievedContext = buildRetrievedContext(retrievedDocuments);

    const result = await this.orchestrator.orchestrate(
      analysisInput,
      retrievedContext,
      { stream: options.stream, onStep: options.onStep },
    );

    // 5) 把本轮对话事实写回 messages 表。
    //    为什么 human 侧写的是 input 原话，而不是上面拼好的 analysisInput？
    //    存储层记录的是「对话事实」；上下文副本只服务于本次请求，若也存下来，
    //    历史每轮都会重复携带前文，越滚越大。这与裁剪策略的分层思路一致。
    //
    //    为什么结论也用 addMessage(new AIMessage(...)) 而不重新调一次模型？
    //    报告已经在手上了，再让模型复述一遍纯属浪费 token，还可能改写出一份不一致的内容。
    const reply = buildConclusion(result);

    // 需要澄清时，把澄清追问升级为可交互组件（选择需求类型）。
    // 组件要随消息落库，才能刷新后回放，因此必须走 MessageService 直接写 metadata
    // （DbChatMessageHistory 只会写 response_metadata，装不下业务组件）。
    //
    // 例外：用户已经填过表单、被闸门打回后改为纯文本补充时，不再下发选择卡，
    // 只给一条「直接在输入框补充」的提示，避免重复收集同样的信息。
    const components: UIResponse[] =
      result.status === 'need_clarification'
        ? options.suppressClarificationComponents
          ? [
              {
                type: 'text',
                content:
                  '已保留此前填写的需求类型与详情。请直接在输入框补充上述信息后发送，无需重新选择类型或填写表单。',
              },
            ]
          : this.uiFlow.startResponse().components
        : [];

    await history.addUserMessage(input);
    if (components.length > 0) {
      await this.messageService.addMessage(
        conversationId,
        MessageRole.ASSISTANT,
        reply,
        { components } as unknown as Prisma.InputJsonValue,
      );
    } else {
      await history.addMessage(new AIMessage(reply));
    }

    // 6) 落审计记录（steps / status / error），再返回完整结果。
    //    只记录运行元数据，不复制用户原文与报告正文。
    await this.analysisRun.record({
      conversationId,
      userId,
      status: result.status,
      intent: result.intent,
      fallback: result.fallback,
      errorCode: result.error?.code,
      errorMessage: result.error?.message,
      steps: result.steps,
      durationMs: Date.now() - startedAt,
    });

    return {
      conversationId,
      ...result,
      reply,
      components,
      retrievedDocuments,
    };
  }

  /**
   * 把完整历史收敛到可控的上下文：先裁剪、再压缩。
   *
   * 顺序不能反：裁剪是零成本的「直接遗忘」，先砍掉过老的尾部，
   * 再让压缩只处理真正保留窗口里的早期消息，减少摘要调用与信息损失。
   */
  private async buildContextMessages(
    historyMessages: BaseMessage[],
  ): Promise<BaseMessage[]> {
    const trimmed = trimMessagesForContext(historyMessages, {
      maxMessages: CONTEXT_MAX_MESSAGES,
    });

    try {
      return await compressConversation(trimmed, createSummaryModel(this.model), {
        keepRecent: CONTEXT_KEEP_RECENT,
      });
    } catch (error) {
      // 压缩失败（模型超时/限流/返回异常）不应阻断主流程：
      // 退化为「只有裁剪」的上下文，仍然能继续本轮分析。
      this.logger.warn(`历史压缩失败，回退到裁剪结果：${toErrorMessage(error)}`);
      return trimmed;
    }
  }
}

/**
 * 把「会话历史 + 本轮指令」拼成编排层的输入。
 *
 * 产出格式刻意做成「先历史、后任务」的两段式：
 *   1. 历史部分按「用户 / 助手」标注发言人并保留原顺序，模型靠角色标记区分
 *      「是用户提的需求」还是「助手之前的回答」；
 *   2. 本轮任务用分隔线单独标出，避免指令被淹没在长历史里，
 *      否则模型容易把「帮我出报告」当成又一条需求内容去抽取。
 *
 * 历史为空时直接返回原输入，不做任何包裹：此时模板文字只会是噪音。
 */
function buildAnalysisInput(history: BaseMessage[], input: string): string {
  if (history.length === 0) {
    return input;
  }

  const transcript = history
    .map((message) => `${roleLabel(message.type)}：${messageText(message)}`)
    .join('\n\n');

  return [
    '以下是本次分析所依据的历史对话（按时间顺序）：',
    '',
    transcript,
    '',
    '--- 本轮任务 ---',
    input,
  ].join('\n');
}

/**
 * 把检索结果拼成一段带标注的参考文档文本。
 *
 * 标注包含文件名、分片序号、来源与余弦相似度：
 *   - 文件名/分片序号用于事后溯源；
 *   - 来源（vector/lexical/exact）说明这条证据是被哪条召回路线找到的；
 *   - 相似度可能为 null（混合检索补算失败时），此时明确写「未知」，
 *     不能用 0 或重排分数伪装成相似度。
 * 检索为空时返回空串，由编排层决定是否显示「无参考文档」。
 */
function buildRetrievedContext(results: SearchResult[]): string {
  if (results.length === 0) {
    return '';
  }

  return results
    .map((result, index) => {
      const location =
        result.filename && result.chunkIndex !== undefined
          ? `${result.filename} 第 ${result.chunkIndex + 1} 片`
          : result.filename;
      const score =
        typeof result.score === 'number'
          ? `相似度 ${result.score.toFixed(4)}`
          : '相似度未知';
      const sources =
        result.sources && result.sources.length > 0
          ? `来源 ${result.sources.join('+')}`
          : undefined;
      const meta = [location, score, sources].filter(Boolean).join('，');

      return `【文档片段 ${index + 1}（${meta}）】\n${result.content}`;
    })
    .join('\n\n');
}

/**
 * 把编排终态翻译成「写进消息表、并回传给前端」的结论文本。
 *
 * 三种状态各有对应话术：
 *   - completed：直接落报告全文（它就是本次分析的交付物）；
 *   - need_clarification：没有报告，落澄清问题清单，用户据此补充信息；
 *   - failed：落转人工提示，避免会话里出现「用户问了但没有任何回应」的空档。
 */
function buildConclusion(result: OrchestratorResult): string {
  if (result.status === 'completed' && result.report) {
    return result.report;
  }

  if (result.status === 'need_clarification') {
    // 明确告知「被澄清闸门打回」以及缺什么：
    // 只说「需要补充信息」会让用户误以为流程还在继续，不清楚为什么没有报告。
    return [
      '【澄清闸门】当前需求信息不足，本次未生成分析报告，已退回补充阶段。',
      '请确认/补充以下信息后重试：',
      ...result.clarificationQuestions.map(
        (question, index) => `${index + 1}. ${question}`,
      ),
    ].join('\n');
  }

  return '本次分析失败，已转入人工复核，请稍后重试或联系人工处理。';
}

/**
 * 把 LangChain 的消息类型映射成中文角色名。
 *
 * 提示词、中间产物与最终报告都是中文，混入 human/ai 这类框架术语会让模型在
 * 「谁提出了什么」上更容易出错；统一成中文角色名可让指代关系更稳定。
 * 未知类型原样返回，避免静默吞掉将来可能出现的角色（如 system、tool）。
 */
function roleLabel(role: string): string {
  switch (role) {
    case 'human':
      return '用户';
    case 'ai':
      return '助手';
    case 'system':
      // 压缩产物是一条 SystemMessage；用「摘要」而不是原始类型名，
      // 让模型明确知道这段不是用户原话，而是对更早对话的归纳。
      return '摘要';
    default:
      return role;
  }
}

/** 兼容 content 为字符串或多模态数组两种形态，统一转成可拼接的字符串。 */
function messageText(message: BaseMessage): string {
  return typeof message.content === 'string'
    ? message.content
    : JSON.stringify(message.content);
}

/**
 * 把 ChatOpenAI 适配成压缩器需要的窄接口。
 *
 * 压缩工具刻意只声明 invoke(messages: {role, content}[])，不依赖 LangChain 类型；
 * 这里负责把 OpenAI 风格的角色映射回 LangChain 消息，避免把框架细节泄漏进工具层。
 */
function createSummaryModel(model: ChatOpenAI): SummaryModel {
  return {
    async invoke(messages) {
      const response = await model.invoke(
        messages.map(({ role, content }) => {
          switch (role) {
            case 'assistant':
              return new AIMessage(content);
            case 'system':
              return new SystemMessage(content);
            default:
              return new HumanMessage(content);
          }
        }),
      );

      return { content: messageText(response) };
    },
  };
}

/** 把未知异常转成可读文案，供日志与降级分支使用。 */
function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
