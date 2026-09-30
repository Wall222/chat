import type { ChatOpenAI } from '@langchain/openai';
import { describe, expect, it, vi } from 'vitest';
import {
  RequirementResultSchema,
  type RequirementResult,
} from '@autix/contracts';
import { RequirementService } from '../src/llm/requirement.service.js';
import {
  REQUIREMENT_SYSTEM_PROMPT,
  REQUIREMENT_USER_TEMPLATE,
} from '../src/llm/prompts/requirement.prompt.js';

/**
 * RequirementService 的单元测试。
 *
 * 测试策略：不发起任何真实模型请求。
 * 做法是用一个「假的模型」替换 ChatOpenAI —— 只需要提供 service 真正用到的
 * 那一个方法 withStructuredOutput，并让它返回一个只有 invoke 的假 Runnable。
 * 这样测试可以稳定、离线地断言三件事：
 *   1) 提示词是否被正确渲染成 system + human 两条消息；
 *   2) 结构化输出是否用了正确的 schema 与 method；
 *   3) service 是否把 Runnable 的结果原样返回。
 */
describe('RequirementService', () => {
  it('渲染需求提示词，并以 functionCalling 方式请求结构化输出', async () => {
    // 模型「应该」返回的结构化结果（由测试构造，不依赖真实模型）。
    const expected: RequirementResult = {
      requirements: [
        {
          action: '用户注册',
          constraints: ['必须绑定手机号'],
          entities: ['手机号'],
        },
      ],
    };

    // 假 Runnable：invoke 直接返回上面构造的结果。
    const invoke = vi.fn().mockResolvedValue(expected);
    // 假模型：withStructuredOutput 记录入参，并返回假 Runnable。
    const withStructuredOutput = vi.fn().mockReturnValue({ invoke });
    // 通过 unknown 断言成 ChatOpenAI —— 因为真实类型上还要求一堆本用例不会用到的方法。
    const model = { withStructuredOutput } as unknown as ChatOpenAI;

    const service = new RequirementService(model);
    const input = '用户注册时必须绑定手机号，密码至少8位';

    // service 应当把假 Runnable 的结果原样返回。
    await expect(service.extract(input)).resolves.toEqual(expected);

    // 断言一：必须显式指定 functionCalling。
    // 否则 LangChain 会按「模型名不以 gpt- 开头即支持 json_schema」的启发式
    // 误判 deepseek-chat，发出服务端不支持的 response_format 而报 400。
    expect(withStructuredOutput).toHaveBeenCalledWith(RequirementResultSchema, {
      method: 'functionCalling',
    });

    // 断言二：传给模型的必须是模板渲染后的两条消息（system + human）。
    const messages = invoke.mock.calls[0][0] as Array<{
      type: string;
      content: unknown;
    }>;

    expect(messages).toHaveLength(2);
    expect(messages[0].type).toBe('system');
    expect(messages[0].content).toBe(REQUIREMENT_SYSTEM_PROMPT);
    expect(messages[1].type).toBe('human');
    // 这里用 replace 还原模板渲染结果，避免在测试里重复硬编码提示词文案。
    expect(messages[1].content).toBe(
      REQUIREMENT_USER_TEMPLATE.replace('{input}', input),
    );
  });
});
