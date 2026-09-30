import { StringOutputParser } from '@langchain/core/output_parsers';
import type { ChatOpenAI } from '@langchain/openai';
import { requirementPromptTemplate } from './requirement.prompt-builder.js';

/**
 * NestJS 依赖注入令牌（DI token）。
 * 用 Symbol 而不是字符串，是为了保证唯一性、避免和其它 provider 的字符串名冲突。
 * 它只是「取用这条链的钥匙」，真正的链实例由 LlmModule 的 useFactory 构建后挂在这个 key 下。
 */
export const REQUIREMENT_CHAIN = Symbol('REQUIREMENT_CHAIN');

/**
 * 链的类型，通过 ReturnType 从工厂函数反推，等价于
 * RunnableSequence<{ input: string }, string>。
 * 好处：以后调整链的结构（增删 pipe 环节），这个类型会自动跟着变，
 * 不需要手写一长串泛型参数，也不会出现「类型和实现对不上」的问题。
 */
export type RequirementChain = ReturnType<typeof createRequirementChain>;

/**
 * 用 pipe() 把「提示词模板 → 模型 → 输出解析器」串成一条调用链（LCEL 风格）。
 *
 * pipe 的规则是「上一环的输出 = 下一环的输入」，所以三段的类型必须首尾相接：
 *   { input: string }   --(模板渲染)-->  消息数组  --(模型)-->  AIMessage  --(解析器)-->  string
 *
 * 为什么参数类型用完整的 ChatOpenAI，而不是 LlmService 里那个
 * Pick<ChatOpenAI, 'invoke' | 'batch' | 'stream'>？
 * 因为 pipe() 的入参要求是完整的 RunnableInterface（含 lc_serializable、transform、
 * getName、lc_id 等成员），只 Pick 几个方法会因缺少这些成员而通不过类型检查。
 */
export function createRequirementChain(model: ChatOpenAI) {
  console.log(model);

  return requirementPromptTemplate.pipe(model).pipe(new StringOutputParser());
}
