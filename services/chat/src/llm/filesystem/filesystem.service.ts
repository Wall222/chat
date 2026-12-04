import {
  HumanMessage,
  SystemMessage,
  ToolMessage,
  type BaseMessage,
  type MessageContent,
} from '@langchain/core/messages';
import type { ChatOpenAI } from '@langchain/openai';
import { ConflictException, Inject, Injectable } from '@nestjs/common';
import { CHAT_MODEL } from '../llm.service.js';
import { businessTools, runBusinessTool } from '../tools/business.tools.js';

/**
 * 「文件系统 / 业务查询」能力的服务。
 *
 * 它把第三章 3.8 的 **tool-loop（工具调用闭环）** 模式落到了一个真实业务上：
 * 需求分析助手需要「读需求单 → 读规范 → 写分析报告」，这些都是有副作用的磁盘操作，
 * 由本服务绑定工具并按循环执行。
 *
 * 工具闭环的骨架（与 llm.service.toolLoop 完全一致）：
 *   调模型 → 若模型要求调用工具，就执行并把结果以 ToolMessage 回填 → 再调模型 → …
 *   直到模型不再要求调用工具（给出最终自然语言答案）为止。
 *
 * 为什么必须有「步数上限」？
 * 模型有可能陷入「反复调用同一个工具」的循环（比如一直查不到单号却不断重试），
 * 上限是兜底，避免持续烧 token。正常业务 2~3 步就能收敛。
 */
const MAX_TOOL_STEPS = 6;

/**
 * 系统指令。工具能不能被正确使用，很大程度取决于这里把「什么时候该用哪个工具」讲清楚：
 * 工具定义只告诉模型「有哪些能力」，而调度策略要靠提示词引导。
 */
const SYSTEM_PROMPT = [
  '你是一名需求分析助手，可以调用工具读取需求单与规范文件，并把结论写入文件。',
  '工作方式：',
  '1) 用户提到具体需求单号时，先用 query_requirement 读取该需求单详情；',
  '2) 判断需求是否完整/合规前，如需参考标准，用 read_file 读取相关规范（如 standards/ 下的文件）；',
  '3) 需要产出报告或结论时，用 write_file 写入 workspace 下的目标路径；',
  '4) 路径一律使用 workspace 下的相对路径（不要带 workspace/ 前缀）。',
  '不要在未读取需求单的情况下臆测其内容。',
].join('\n');

/** 一轮对话中实际执行过的工具调用（用于可观测与调试）。 */
interface ExecutedToolCall {
  name: string;
  args: unknown;
  output: string;
}

/** 工具闭环的最终产物。 */
export interface FilesystemChatResult {
  answer: string;
  steps: number;
  executed: ExecutedToolCall[];
}

@Injectable()
export class FilesystemService {
  /**
   * @param model 由 DI 注入的 ChatOpenAI 单例。
   * 这里用完整类型，是因为要调用 bindTools —— 它定义在 BaseChatModel 上，
   * 不在 LlmService 里那个 Pick 出的精简类型子集里。
   */
  constructor(@Inject(CHAT_MODEL) private readonly model: ChatOpenAI) {}

  /**
   * 处理一条用户输入，返回模型最终答案以及本轮用过的工具。
   */
  async chat(input: string): Promise<FilesystemChatResult> {
    // bindTools 只是把工具定义附加到后续每次请求上，返回一个「绑定了工具的模型」新 Runnable；
    // 它不会修改 this.model，也不会执行任何工具。
    const model = this.model.bindTools(businessTools);

    // messages 会随循环增长：初始问题 + 每轮的 AIMessage（含 tool_calls）+ 每个工具的 ToolMessage。
    // 把「模型说要调什么」和「工具实际返回什么」都留在上下文里，模型才能基于真实结果作答。
    const messages: BaseMessage[] = [
      new SystemMessage(SYSTEM_PROMPT),
      new HumanMessage(input),
    ];

    const executed: ExecutedToolCall[] = [];

    for (let step = 1; step <= MAX_TOOL_STEPS; step++) {
      const response = await model.invoke(messages);

      // 模型这一轮的回复必须入栈：其中的 tool_calls 是后续 ToolMessage 建立对应关系的依据。
      messages.push(response);

      const toolCalls = response.tool_calls ?? [];

      // 没有任何工具调用请求 = 模型已给出最终答案，循环结束。
      if (toolCalls.length === 0) {
        return { answer: messageText(response), steps: step, executed };
      }

      for (const call of toolCalls) {
        // 真正执行工具：模型只负责「说要调」，执行权始终在我们手里（也因此必须做沙箱校验）。
        const output = await runBusinessTool(call.name, call.args);

        // ToolMessage 把执行结果回填给模型。
        // tool_call_id 必须与对应的那次 tool_call 一一对应，否则模型无法把
        // 「这次的结果」和「它刚才的请求」关联起来。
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
}

/** 兼容 content 为字符串或多模态数组两种形态，统一成字符串。 */
function messageText(message: { content: MessageContent }): string {
  return typeof message.content === 'string'
    ? message.content
    : JSON.stringify(message.content);
}
