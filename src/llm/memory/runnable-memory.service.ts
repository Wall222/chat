import {
  AIMessage,
  HumanMessage,
  SystemMessage,
  trimMessages,
  type BaseMessage,
  type MessageContent,
} from '@langchain/core/messages';
import {
  MemorySaver,
  MessagesAnnotation,
  START,
  StateGraph,
} from '@langchain/langgraph';
import type { ChatOpenAI } from '@langchain/openai';
import { Inject, Injectable } from '@nestjs/common';
import { CHAT_MODEL } from '../llm.service.js';

/**
 * 「记忆（Memory）」服务：在 LangChain 层为多轮对话提供会话级消息历史。
 *
 * 背景问题：LLM 本身是无状态的——每次 invoke 都是「一锤子买卖」，它并不会记得
 * 上一轮说过什么。所谓「记忆」，本质上是**我们自己**把历史消息重新拼进上下文，
 * 再把模型的新回复写回历史，从而在应用层模拟出「连续对话」。
 *
 * 为什么不用 RunnableWithMessageHistory？
 * 它已被官方标记为 @deprecated（"Use LangGraph's built-in persistence instead."）。
 * 替代方案是 LangGraph 的**持久化（persistence / checkpointer）**：
 *   - 用一个「状态图」（StateGraph）描述「读状态 → 调模型 → 写回状态」的流程；
 *   - 把 checkpointer（这里是 MemorySaver）挂在图上，图每执行一步就会自动
 *     把状态存成 checkpoint；
 *   - 用 `configurable.thread_id` 区分会话——同一个 thread_id 就是同一段对话。
 * 于是「历史管理」从「自己维护一个 Map<sessionId, history>」升级为
 * 「框架按 thread 自动读写状态」，我们只关心节点里做什么。
 *
 * 两个版本共享同一个 checkpointer（因而共享同一份按 thread_id 隔离的历史）：
 *   1) full 版本   ：把完整历史发给模型；
 *   2) trimmed 版本：发送前用 trimMessages 把历史裁到 token 上限内，
 *                    避免长对话把上下文窗口撑爆。
 *
 * 为什么 token 裁剪只影响「发给模型的那一份」，而不影响存储的历史？
 * 因为历史是「事实记录」，裁剪是「本次请求的上下文预算」——两者职责不同。
 * 全量历史仍留在 checkpoint 里（getHistory 能取到完整记录），
 * 只有本次拼给模型的那一份被截断。换成数据库版 checkpointer 时同样遵循这个分层。
 */

/** 对外暴露的记忆版本：full = 全量历史；trimmed = 裁剪后历史。 */
export type MemoryMode = 'full' | 'trimmed';

/** 历史中单条消息的对外序列化结构（把 LangChain 的 BaseMessage 拍平成纯 JSON）。 */
export interface MemoryMessageRecord {
  role: string;
  content: string;
}

/**
 * token 裁剪上限。需求指定 2000：约等于「最近若干轮对话 + 系统指令」的预算，
 * 超出部分会被丢弃——丢的是最早的对话，保证最新上下文始终在场。
 */
const MAX_HISTORY_TOKENS = 2000;

/**
 * 需求分析助手的系统指令。
 * 为什么系统消息不放进图的状态里，而是每次调用时临时拼在第一段？
 * 因为状态会被 checkpointer 持久化：若把 system 也写进状态，每轮都会追加一条，
 * 历史会不断膨胀。系统指令是「恒定不变的前缀」，属于每次请求的即时拼装，
 * 不属于会增长的对话记录。
 */
const SYSTEM_PROMPT = [
  '你是一名需求分析助手，负责帮助用户梳理、补全与评审软件需求。',
  '请结合上下文记住用户此前提供的信息（如需求单号、业务背景、约束条件），',
  '后续回答必须与之保持一致，不要重复追问已经提供过的信息。',
].join('\n');

/**
 * 构建一张「单节点」的状态图：输入消息 → （可选裁剪）→ 调模型 → 追加回复。
 *
 * @param model        由 DI 注入的 ChatOpenAI 单例。
 * @param checkpointer 会话持久化器；同一实例意味着多个图共享同一份历史。
 * @param trim         是否在发送前裁剪历史。
 */
function createMemoryGraph(
  model: ChatOpenAI,
  checkpointer: MemorySaver,
  trim: boolean,
) {
  /**
   * 裁剪器：一个可复用的 Runnable。
   * 注意 trimMessages 是**无状态**的——它只负责「把给它的消息数组裁到 token 上限」，
   * 不接触任何存储，所以可以安全地在多次调用间复用同一个实例。
   *
   * tokenCounter 没有传模型本身（虽然官方示例常这么做）：model.getNumTokens 会拿模型名去
   * 查 tiktoken 的编码表，而 DeepSeek 的模型名不在表里，于是每次都抛错再退回近似计数，
   * 既刷警告又不稳定。这里改成显式传入本地的 approximateTokenCount，结果确定、零额外依赖。
   *
   * startOn: 'human'：保证裁剪后的历史以 human 消息开头，避免出现
   * 「system 后紧跟 ai」这种对多数对话模型不友好的非法序列。
   */
  const trimmer = trimMessages({
    maxTokens: MAX_HISTORY_TOKENS,
    strategy: 'last',
    tokenCounter: approximateTokenCount,
    startOn: 'human',
  });

  /**
   * 图里唯一的节点：与模型对话。
   * 参数 state 就是图的状态，MessagesAnnotation 规定它的形状为 { messages: BaseMessage[] }。
   * 用 typeof MessagesAnnotation.State 取类型，可以避免手写一遍状态结构导致两边不一致。
   */
  const assistant = async (state: typeof MessagesAnnotation.State) => {
    // 需要发给模型的消息 = 系统指令（恒定前缀） + 历史（可能需要裁剪）
    const history = trim
      ? await trimmer.invoke(state.messages)
      : state.messages;

    const response = await model.invoke([
      new SystemMessage(SYSTEM_PROMPT),
      ...history,
    ]);

    // 关键：只返回「本条新回复」，而不是整段历史。
    // MessagesAnnotation 内置的 reducer 会把返回值**追加**到已有 messages 后面；
    // 若这里返回完整历史，历史就会被重复叠加（每次翻倍），几轮后必然爆掉。
    return { messages: [response] };
  };

  return (
    new StateGraph(MessagesAnnotation)
      .addNode('assistant', assistant)
      .addEdge(START, 'assistant')
      // compile 时挂上 checkpointer：之后每次 invoke 都会按 thread_id 自动存取状态。
      .compile({ checkpointer })
  );
}

/**
 * 从工厂函数反推编译后图的类型，避免手写一长串 LangGraph 泛型参数，
 * 也让以后调整图结构时类型自动跟着变。
 */
type MemoryGraph = ReturnType<typeof createMemoryGraph>;

@Injectable()
export class RunnableMemoryService {
  /**
   * 会话持久化器。MemorySaver 把 checkpoint 存在进程内存里：服务重启即丢失，
   * 教学阶段够用；生产环境应换成数据库版 checkpointer（接口一致，替换实现即可）。
   *
   * 两个图共用这一个实例，因此不同 mode 看到的是同一段对话历史，
   * 会话隔离由 `configurable.thread_id`（即我们的 sessionId）保证。
   */
  private readonly checkpointer = new MemorySaver();

  /** 不裁剪的全量历史版本。 */
  private readonly fullGraph: MemoryGraph;

  /** 发送前按 token 裁剪的版本。 */
  private readonly trimmedGraph: MemoryGraph;

  constructor(@Inject(CHAT_MODEL) private readonly model: ChatOpenAI) {
    this.fullGraph = createMemoryGraph(this.model, this.checkpointer, false);
    this.trimmedGraph = createMemoryGraph(this.model, this.checkpointer, true);
  }

  /**
   * 对外主入口：发送一轮对话，返回模型的回复文本。
   *
   * @param sessionId 会话标识，映射为 LangGraph 的 thread_id。相同 thread_id 共享历史，
   *                  不同 thread_id 天然隔离。
   * @param input     本轮用户输入。
   * @param mode      使用哪个版本（默认 trimmed，长对话更安全）。
   */
  async chat(
    sessionId: string,
    input: string,
    mode: MemoryMode = 'trimmed',
  ): Promise<string> {
    const graph = mode === 'full' ? this.fullGraph : this.trimmedGraph;

    // invoke 的第二个参数就是运行时配置：thread_id 决定「读写哪个会话的 checkpoint」。
    // 图的 reducer 会把本轮 HumanMessage 与模型回复一起追加进状态，
    // 所以返回的 result.messages 是「本轮之后的完整历史」。
    const result = await graph.invoke(
      { messages: [new HumanMessage(input)] },
      { configurable: { thread_id: sessionId } },
    );

    // 最后一条即本轮模型回复（节点刚追加的 AIMessage）。
    return messageText(result.messages[result.messages.length - 1]);
  }

  /** 读取某个会话当前存储的全部历史消息（只读）。 */
  async getHistory(sessionId: string): Promise<MemoryMessageRecord[]> {
    // getState 直接读取该 thread 最新 checkpoint 里的状态，不会触发任何模型调用。
    const snapshot = await this.trimmedGraph.getState({
      configurable: { thread_id: sessionId },
    });

    const messages = (snapshot.values.messages ?? []) as BaseMessage[];
    return messages.map(toMessageRecord);
  }

  /**
   * 手动追加一轮「用户消息 + 助手回复」到指定会话。
   *
   * 用途：当某轮对话并非由图调用模型产生时（例如后台批量导入、人工修正），
   * 也能把内容补进记忆里，使后续对话的上下文保持完整。
   *
   * updateState 相当于「人为制造一次状态更新」：它会按 reducer 把这两条消息
   * 追加进该 thread 的状态并写入新的 checkpoint（即使该 thread 还不存在也能创建）。
   */
  async appendMessage(
    sessionId: string,
    human: string,
    ai: string,
  ): Promise<void> {
    await this.fullGraph.updateState(
      { configurable: { thread_id: sessionId } },
      { messages: [new HumanMessage(human), new AIMessage(ai)] },
    );
  }

  /** 清除某个会话的记忆：直接删掉该 thread 的所有 checkpoint。 */
  async clearSession(sessionId: string): Promise<void> {
    await this.checkpointer.deleteThread(sessionId);
  }
}

/** 把 BaseMessage 拍平成可 JSON 序列化的 { role, content }。 */
function toMessageRecord(message: BaseMessage): MemoryMessageRecord {
  return {
    role: message.type,
    content: messageText(message),
  };
}

/** 兼容 content 为字符串或多模态数组两种形态，统一成字符串。 */
function messageText(message: { content: MessageContent }): string {
  return typeof message.content === 'string'
    ? message.content
    : JSON.stringify(message.content);
}

/**
 * 本地 token 估算：给 trimMessages 一个确定性的「预算尺」。
 *
 * 粗略规则（够用即可，目标只是把超长历史稳定地截断到安全区间，不必和真实 tokenizer 逐字对齐）：
 *   - CJK 字符（中文/全角标点）：约 1 字符 = 1 token；
 *   - 其余字符（ASCII 等）：约 4 字符 = 1 token。
 *
 * 中文场景下若沿用「字符数 / 4」会严重低估 token 数，导致裁剪失效，因此单独把 CJK 拎出来计数。
 */
function approximateTokenCount(messages: BaseMessage[]): number {
  return messages.reduce((total, message) => {
    const text = messageText(message);
    const cjkCount = (
      text.match(/[\u3000-\u303f\u4e00-\u9fff\uff00-\uffef]/g) ?? []
    ).length;
    const otherCount = text.length - cjkCount;

    return total + cjkCount + Math.ceil(otherCount / 4);
  }, 0);
}
