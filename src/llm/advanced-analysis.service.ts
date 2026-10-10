import { Injectable } from '@nestjs/common';
import { AIMessage, type BaseMessage } from '@langchain/core/messages';
import {
  OrchestratorService,
  type AgentName,
  type OrchestratorFallback,
  type OrchestratorResult,
  type OrchestratorStatus,
  type OrchestratorStep,
} from './agents/orchestrator.service.js';
import {
  SearchService,
  type SearchResult,
} from '../document/search.service.js';
import type { AnalysisIntent } from './graph/requirement-analysis-graph.js';
import { DbChatMessageHistory } from '../message/db-chat-history.js';
import { MessageService } from '../message/message.service.js';

/**
 * 默认检索条数。
 *
 * 为什么是 3 而不是「多一点更保险」？检索上下文会原样拼进每一次 Agent 调用，
 * 条数越多 token 越贵，还会把不相关的片段当成噪声喂给模型。
 * topK=3 是「够用且可控」的工程折中，需要时可再调。
 */
const RETRIEVAL_TOP_K = 3;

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
  /** 本次参与分析的检索片段（来自当前用户自己的文档）。 */
  retrievedDocuments: SearchResult[];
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
  constructor(
    private readonly orchestrator: OrchestratorService,
    private readonly search: SearchService,
    private readonly messageService: MessageService,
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
   */
  async analyze(
    userId: string,
    conversationId: string,
    input: string,
  ): Promise<AdvancedAnalysisResult> {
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

    // 2) 语义检索当前用户的文档。
    //    userId 来自 JWT 而非请求体，用户无法通过参数读到别人的文档；
    //    query 直接用本轮输入：它通常就是本次分析要回答/扩展的核心诉求。
    const retrievedDocuments = await this.search.similaritySearch(
      input,
      userId,
      RETRIEVAL_TOP_K,
    );

    // 3) 拼接历史 + 本轮输入。
    //    为什么必须带上历史？用户本轮可能只说「帮我出份报告」，真正描述需求的内容在前几轮。
    //    而编排层是无状态的（不认识 conversationId、不会自己读库），不拼进去就会「答非所问」。
    const analysisInput = buildAnalysisInput(historyMessages, input);

    // 4) 多 Agent 分析。检索上下文作为独立参数传入，由编排层统一并入每个子 Agent 的输入，
    //    保证「分析与风控看到的是同一份参考文档」，而不是各拼各的。
    const retrievedContext = buildRetrievedContext(retrievedDocuments);

    const result = await this.orchestrator.orchestrate(
      analysisInput,
      retrievedContext,
    );

    // 5) 把本轮对话事实写回 messages 表。
    //    为什么 human 侧写的是 input 原话，而不是上面拼好的 analysisInput？
    //    存储层记录的是「对话事实」；上下文副本只服务于本次请求，若也存下来，
    //    历史每轮都会重复携带前文，越滚越大。这与裁剪策略的分层思路一致。
    //
    //    为什么结论也用 addMessage(new AIMessage(...)) 而不重新调一次模型？
    //    报告已经在手上了，再让模型复述一遍纯属浪费 token，还可能改写出一份不一致的内容。
    const reply = buildConclusion(result);
    await history.addUserMessage(input);
    await history.addMessage(new AIMessage(reply));

    // 6) 返回完整结果。
    return {
      conversationId,
      ...result,
      reply,
      retrievedDocuments,
    };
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
 * 为什么要标相似度？它让模型（以及事后排查的人）能判断某条片段是否值得采信：
 * 相似度很低的片段更容易是噪声，模型可以据此弱化其权重。
 * 检索为空时返回空串，由编排层决定是否显示「无参考文档」。
 */
function buildRetrievedContext(results: SearchResult[]): string {
  if (results.length === 0) {
    return '';
  }

  return results
    .map(
      (result, index) =>
        `【文档片段 ${index + 1}（相似度 ${result.score.toFixed(4)}）】\n${
          result.content
        }`,
    )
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
    return [
      '需要补充以下信息后才能继续分析：',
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
