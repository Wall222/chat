import { ChatPromptTemplate } from '@langchain/core/prompts';
import type { ChatOpenAI } from '@langchain/openai';
import { Inject, Injectable } from '@nestjs/common';
import {
  RequirementResultSchema,
  type RequirementResult,
} from '@autix/contracts';
import { CHAT_MODEL } from './llm.service.js';
import {
  REQUIREMENT_SYSTEM_PROMPT,
  REQUIREMENT_USER_TEMPLATE,
} from './prompts/requirement.prompt.js';

/**
 * 「需求结构化抽取」这项业务能力的服务。
 *
 * 与 LlmService 的职责区分：LlmService 演示「怎么调用模型」（invoke/stream/batch/chain/tool），
 * 本服务负责「用模型完成什么业务」——把一段自然语言需求抽成固定字段的结构化对象。
 * 它被 LlmModule 注册为 provider 并 export，因此其它模块可以直接注入复用，
 * 无需重复编写提示词与 schema。
 */
@Injectable()
export class RequirementService {
  /**
   * @param model 由 DI 注入的 ChatOpenAI 单例（全项目只在 model.factory.ts 里创建一次）。
   *
   * 这里类型写成完整的 ChatOpenAI 而不是 LlmService 用的精简类型，
   * 是因为下面要用 withStructuredOutput —— 它定义在 BaseChatModel 上，
   * 不在 Pick<ChatOpenAI, 'invoke' | 'batch' | 'stream'> 这个子集里。
   */
  constructor(@Inject(CHAT_MODEL) private readonly model: ChatOpenAI) {}

  /**
   * 把一段自然语言需求文本，抽成固定字段的结构化对象。
   *
   * 整体流程：组装提示模板 → 渲染出真实消息 → 绑定「结构化输出」→ 调用模型并返回已解析结果。
   */
  async extract(input: string): Promise<RequirementResult> {
    // 1) 声明式地拼出 system + human 两段消息模板。
    //    模板里的 {input} 是占位符，此刻还没有被替换。
    const prompt = ChatPromptTemplate.fromMessages([
      ['system', REQUIREMENT_SYSTEM_PROMPT],
      ['human', REQUIREMENT_USER_TEMPLATE],
    ]);

    // 2) 用真实文本填充占位符，得到可直接发给模型的消息数组：
    //    [ SystemMessage('你是一名需求结构化抽取助手'),
    //      HumanMessage('请从下面文本中抽取 action、constraints、entities：\n{真实输入}') ]
    const messages = await prompt.formatMessages({ input });

    // 3) withStructuredOutput 并不会修改 model，而是返回一个新的 Runnable：
    //    - 把 zod 的 RequirementResultSchema 转成 JSON Schema，作为「工具/参数定义」告诉模型必须按此格式返回；
    //    - 模型回包后再用同一份 schema 解析并校验，最终产出「已解析的对象」而不是纯文本。
    //
    //    必须显式指定 method: 'functionCalling'。因为 LangChain 默认的选法是一条启发式规则：
    //    「模型名不以 gpt- 开头就当作支持 json_schema」，会对 deepseek-chat 误判并发出
    //    DeepSeek 不支持的 response_format: { type: 'json_schema' }，从而返回 400 错误。
    const structured = this.model.withStructuredOutput(
      RequirementResultSchema,
      {
        method: 'functionCalling',
      },
    );

    // 4) 发起一次完整请求。
    //    返回类型 RequirementResult 由 z.infer 从 schema 推导而来，因此与 schema 天然保持一致。
    return structured.invoke(messages);
  }
}
