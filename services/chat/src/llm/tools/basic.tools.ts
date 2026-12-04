import { tool } from '@langchain/core/tools';
import { z } from 'zod';

/**
 * 工具（Tool）= 暴露给模型调用的「函数」。
 *
 * 关键认知：模型本身不会执行任何代码。它能做的只是根据工具的
 * name / description / schema 判断「要不要调、调哪个、传什么参数」，
 * 真正的执行发生在我们这边（见文件底部的 runBasicTool）。
 * 所以 description 写得好不好，直接决定模型会不会在正确的时机选中这个工具。
 */

// 约束校验用的规则表：命中即认为该约束属于某个已知类别。
// 这是教学用的简化实现，真实项目里应替换为规则引擎或数据库查询。
const CONSTRAINT_RULES = [
  { pattern: /至少\s*\d+\s*(位|个|字符)/, category: '长度约束' },
  { pattern: /必须/, category: '强制性约束' },
  { pattern: /(不能|不得|禁止)/, category: '禁止性约束' },
];

// 实体定义字典：模拟一张「业务术语表」，真实项目中通常来自数据库或知识库。
const ENTITY_DEFINITIONS: Record<string, string> = {
  手机号: '用户在系统中用于登录、找回密码的唯一联系方式',
  密码: '用户账号的登录凭证，需要满足复杂度与长度要求',
  用户名: '用户在系统中的展示名称，不可为空',
};

/**
 * tool() 有两个参数：
 *   1) 第一个参数是「实际执行的函数」，入参会先经过 schema 校验，所以可以直接使用；
 *   2) 第二个参数是「给模型看的元信息」：name（调用时回传的工具名）、
 *      description（模型据此判断何时调用）、schema（参数结构，会被转成 JSON Schema 发给模型）。
 */
export const checkConstraintValidityTool = tool(
  async ({ constraint }) => {
    const text = constraint.trim();
    const matched = CONSTRAINT_RULES.find((rule) => rule.pattern.test(text));

    // 工具返回值最终会作为 ToolMessage 回填给模型，
    // 因此统一序列化成字符串，避免模型拿到难以理解的对象结构。
    return JSON.stringify({
      constraint: text,
      valid: matched !== undefined,
      category: matched?.category ?? '未知',
      reason: matched
        ? `命中「${matched.category}」规则`
        : '未命中任何已知约束规则',
    });
  },
  {
    name: 'check_constraint_validity',
    description:
      '校验一条需求约束是否合法，返回是否通过、约束类别与原因。需要判断某条约束能否被系统接受时调用。',
    schema: z.object({
      // .describe() 的内容会写进 JSON Schema，相当于告诉模型这个字段该填什么。
      constraint: z.string().describe('待校验的单条约束文本'),
    }),
  },
);

/**
 * 第二个工具：查询实体在系统中的标准定义。
 * 结构与上一个完全对称——tool(执行函数, 元信息)。
 */
export const lookupEntityDefinitionTool = tool(
  async ({ entity }) => {
    const name = entity.trim();
    const definition = ENTITY_DEFINITIONS[name];

    return JSON.stringify({
      entity: name,
      found: definition !== undefined,
      definition: definition ?? null,
    });
  },
  {
    name: 'lookup_entity_definition',
    description:
      '查询业务实体的标准定义。需要确认某个实体（如手机号、密码）在系统中的含义时调用。',
    schema: z.object({
      entity: z.string().describe('要查询定义的实体名称'),
    }),
  },
);

/**
 * 汇总所有工具，供 model.bindTools(basicTools) 一次性绑定。
 * 注意 bindTools 只是把工具定义「挂」到请求上，并不会执行工具。
 */
export const basicTools = [
  checkConstraintValidityTool,
  lookupEntityDefinitionTool,
];

/**
 * 统一的工具执行入口（把「模型说出的工具名 + 参数」变成「真实返回值」）。
 *
 * 为什么不写成 toolsByName.get(name).invoke(args)？
 * 因为 basicTools 是由两个不同泛型参数的 DynamicStructuredTool 组成的联合类型，
 * 在联合类型上直接调用 invoke，会因两套函数签名不兼容而类型报错。
 * 这里改用 switch 按名字分发，既绕开了这个类型问题，
 * 也让「哪些工具可被调用」一眼可见，新增工具时必须显式加一个分支。
 *
 * 注意：args 来自模型输出，属于系统边界上的外部输入，
 * 所以这里按各工具自己的入参结构做窄化断言后再交给 invoke，
 * invoke 内部会再依据 zod schema 做一次真实校验。
 */
export async function runBasicTool(
  name: string,
  args: Record<string, unknown>,
): Promise<string> {
  switch (name) {
    case checkConstraintValidityTool.name:
      return checkConstraintValidityTool.invoke(args as { constraint: string });
    case lookupEntityDefinitionTool.name:
      return lookupEntityDefinitionTool.invoke(args as { entity: string });
    default:
      // 模型偶尔会「幻觉」出不存在的工具名，这里兜底返回错误信息而不是抛异常，
      // 让它作为工具结果回填给模型，模型就有机会自我纠正。
      return JSON.stringify({ error: `未找到工具：${name}` });
  }
}
