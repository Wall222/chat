import {
  HumanMessage,
  SystemMessage,
  ToolMessage,
  type BaseMessage,
} from '@langchain/core/messages';
import { ConflictException, Inject, Injectable } from '@nestjs/common';
import type { ChatOpenAI } from '@langchain/openai';
import type { LangChainConfig } from '../config/load-langchain-config.js';
import {
  REQUIREMENT_CHAIN,
  type RequirementChain,
} from './requirement.chain.js';
import { requirementPromptTemplate } from './requirement.prompt-builder.js';
import { basicTools, runBasicTool } from './tools/basic.tools.js';

export const CHAT_MODEL = Symbol('CHAT_MODEL');
export const LANGCHAIN_CONFIG = Symbol('LANGCHAIN_CONFIG');

/**
 * LlmService 实际用到的模型能力子集。
 * 刻意只 Pick 这几个方法（而不是直接用整个 ChatOpenAI），是为了让单元测试
 * 可以用一个只含这几个方法的对象冒充模型，无需构造真实的 ChatOpenAI。
 * bindTools 是因为工具调用相关方法要用，所以也纳入进来。
 */
export type ChatModel = Pick<
  ChatOpenAI,
  'invoke' | 'batch' | 'stream' | 'bindTools'
>;

const SYSTEM_PROMPT = '需求结构化抽取助手';
const REQUIREMENT_TEXT = '用户注册时必须绑定手机号，密码至少8位';

// 工具调用循环的步数上限：纯属兜底，防止模型反复要求调用工具导致死循环、持续消耗 token。
const MAX_TOOL_STEPS = 5;

@Injectable()
export class LlmService {
  constructor(
    @Inject(CHAT_MODEL) private readonly model: ChatModel,
    @Inject(LANGCHAIN_CONFIG) private readonly config: LangChainConfig,
    @Inject(REQUIREMENT_CHAIN)
    private readonly requirementChain: RequirementChain,
  ) {}

  async invoke(): Promise<string> {
    const response = await this.model.invoke(this.messages());
    return messageText(response);
  }
  async invokeDemo(input: string): Promise<string> {
    const systemMessage = new SystemMessage('你是一名需求结构化抽取助手');
    const humanMessage = new HumanMessage(
      `请从下面文本中抽取 action、constraints、entities：\n${input}`,
    );
    const messages: BaseMessage[] = [systemMessage, humanMessage];
    const response = await this.model.invoke(messages);
    return response.content.toString();
  }

  async previewRequirementPrompt(input: string) {
    const messages = await requirementPromptTemplate.formatMessages({ input });

    return messages.map((message) => ({
      role: message.type,
      content: messageText(message),
    }));
  }

  async invokeRequirementPrompt(input: string): Promise<string> {
    const messages = await requirementPromptTemplate.formatMessages({ input });
    const response = await this.model.invoke(messages);
    return messageText(response);
  }

  async chainInvoke(input: string): Promise<string> {
    return this.requirementChain.invoke({ input });
  }

  chainStream(input: string) {
    return this.requirementChain.stream({ input });
  }

  chainBatch(inputs: string[]) {
    return this.requirementChain.batch(inputs.map((input) => ({ input })));
  }

  /**
   * 只「绑定」工具、不执行：调用一次模型，返回它想调用哪些工具。
   *
   * 用途是观察模型的决策过程（选了哪个工具、抽出了什么参数），
   * 是理解工具调用的第一步——此时工具还只是「声明」，没有任何副作用。
   */
  async toolBind(input: string) {
    // bindTools 把工具定义附加到后续每次请求上，并返回一个「绑定了工具的模型」新 Runnable。
    // 它不会修改 this.model，也不会执行任何工具。
    const model = this.model.bindTools(basicTools);
    const response = await model.invoke(this.toolMessages(input));

    // tool_calls 是模型给出的「调用意图」列表，这里原样透出，不做执行。
    return (response.tool_calls ?? []).map((call) => ({
      id: call.id,
      name: call.name,
      args: call.args,
    }));
  }

  /**
   * 完整的「工具调用循环」（ReAct 式）：
   *   调用模型 → 若模型要求调用工具，则执行并把结果以 ToolMessage 回填 → 再次调用模型 → ……
   *   直到模型不再要求调用工具（此时它给出的是最终自然语言答案）为止。
   */
  async toolLoop(input: string) {
    const model = this.model.bindTools(basicTools);

    // messages 会随循环不断增长：初始问题 + 每轮的 AIMessage(含 tool_calls) + 每个工具的 ToolMessage。
    // 把「模型说要调什么」和「工具实际返回什么」都留在上下文里，模型才能基于真实结果作答。
    const messages: BaseMessage[] = this.toolMessages(input);

    // 记录本次实际执行过的工具，便于返回给调用方做可观测与调试。
    const executed: Array<{ name: string; args: unknown; output: string }> = [];

    for (let step = 1; step <= MAX_TOOL_STEPS; step++) {
      const response = await model.invoke(messages);

      // 模型这一轮的回复必须入栈：其中的 tool_calls 是后续 ToolMessage 建立「对应关系」的依据。
      messages.push(response);

      const toolCalls = response.tool_calls ?? [];

      // 没有任何工具调用请求 = 模型已给出最终答案，循环结束。
      if (toolCalls.length === 0) {
        return { answer: messageText(response), steps: step, executed };
      }

      for (const call of toolCalls) {
        // 真正执行工具：模型只负责「说要调」，执行权始终在我们手里。
        const output = await runBasicTool(call.name, call.args);

        // ToolMessage 把执行结果回填给模型。
        // tool_call_id 必须与对应的那次 tool_call 一一对应，
        // 否则模型无法把「这次的结果」和「它刚才的请求」关联起来。
        messages.push(
          new ToolMessage({
            content: output,
            tool_call_id: call.id ?? call.name,
            name: call.name,
          }),
        );
        executed.push({ name: call.name, args: call.args, output });
      }
    }

    // 超过步数上限仍未收敛，说明模型陷入了工具循环，直接报错而不是继续烧 token。
    throw new ConflictException(`工具调用步数超过上限 ${MAX_TOOL_STEPS}`);
  }

  async promptPreview(input: string) {
    const promptValue = await requirementPromptTemplate.invoke({ input });
    return { rendered: promptValue.toString() };
  }

  async streamDemo(input: string) {
    return this.model.stream([
      new SystemMessage('你是一名需求结构化抽取助手'),
      new HumanMessage(`请逐步分析并输出结构化抽取结果：\n${input}`),
    ]);
  }

  async batch(): Promise<string[]> {
    if (!this.config.features.batch) {
      throw new ConflictException('批量调用功能未启用');
    }

    const responses = await this.model.batch([this.messages()]);
    return responses.map(messageText);
  }
  async batchDemo(inputs: string[]) {
    const messageGroups = inputs.map((input) => [
      new SystemMessage('你是一名需求结构化抽取助手'),
      new HumanMessage(`请抽取 action、constraints、entities：\n${input}`),
    ]);

    const responses = await this.model.batch(messageGroups);
    return responses.map((item) => item.content.toString());
  }

  async *stream(): AsyncGenerator<string> {
    if (!this.config.features.stream) {
      throw new ConflictException('流式调用功能未启用');
    }

    const chunks = await this.model.stream(this.messages());

    for await (const chunk of chunks) {
      const text = messageText(chunk);

      if (text) {
        yield text;
      }
    }
  }

  /**
   * 构造工具调用场景的初始消息（需求抽取场景）。
   *
   * system 消息里显式说明「可以调用工具」，是在给出行为引导：
   * 工具定义本身只告诉了模型「有哪些能力可用」，但用不用、什么时候用，
   * 很大程度上还依赖提示词的语气与指令。
   */
  private toolMessages(input: string): BaseMessage[] {
    return [
      new SystemMessage(
        '你是一名需求结构化抽取助手，可以调用工具校验约束与查询实体定义',
      ),
      new HumanMessage(input),
    ];
  }

  private messages(): BaseMessage[] {
    return [
      new SystemMessage(SYSTEM_PROMPT),
      new HumanMessage(REQUIREMENT_TEXT),
    ];
  }
}

function messageText(message: BaseMessage): string {
  return typeof message.content === 'string'
    ? message.content
    : JSON.stringify(message.content);
}
