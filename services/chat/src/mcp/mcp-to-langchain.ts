import { DynamicStructuredTool } from '@langchain/core/tools';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { MCPClientService, type JsonSchema } from './mcp-client.service.js';

/**
 * MCP → LangChain 的桥接层。
 *
 * 为什么需要桥接：
 *   MCP 与 LangChain 都描述「可被模型调用的函数」，但用的是两套结构：
 *     - MCP：JSON-RPC + JSON Schema（listTools 返回 inputSchema）
 *     - LangChain：DynamicStructuredTool + zod schema（既要生成 JSON Schema 发给模型，
 *       又要在本地做一次运行时参数校验）
 *   所以这里做两件事：把 JSON Schema 翻译成 zod；把 MCP 的 content[] 压成纯文本。
 *
 * 设计取向：宁可校验得松一点，也不要因为转换不完整而把合法调用挡在门外。
 * 因此遇到无法识别的 schema 一律退化成 z.unknown()，把「语义校验」交回给 MCP Server 自己。
 */

/** 取 MCP 返回的内容块类型，避免手写一份容易和 SDK 走样的联合类型。 */
type MCPContentBlock = CallToolResult['content'][number];

/**
 * 把 MCP 的 JSON Schema 转成 zod 对象。
 *
 * 只覆盖实际会遇到的子集：string / number / integer / boolean / array / object / enum / optional。
 * 其余关键字（default、minLength、format…）不参与转换：它们影响的是「给模型的提示」，
 * 而 MCP Server 自己会用真正的 zod schema 再校验一次，我们重复实现只会引入偏差。
 */
export function jsonSchemaToZod(schema: JsonSchema): z.ZodObject<z.ZodRawShape> {
  const properties = schema.properties ?? {};
  // JSON Schema 的默认语义是「未列进 required 即为选填」，所以用一个 Set 来对照。
  const required = new Set(schema.required ?? []);

  const shape: z.ZodRawShape = {};

  for (const [key, property] of Object.entries(properties)) {
    let field = convertSchema(property);

    // .describe() 会写进给模型的 JSON Schema，等于把 MCP 侧写的字段说明原样带过去。
    if (property.description) {
      field = field.describe(property.description);
    }

    shape[key] = required.has(key) ? field : field.optional();
  }

  return z.object(shape);
}

/** 单个 schema 节点 → zod 类型。 */
function convertSchema(schema: JsonSchema): z.ZodTypeAny {
  const enumValues = Array.isArray(schema.enum) ? schema.enum : [];

  // z.enum 只接受字符串字面量元组。MCP 里的 enum 实际上都是字符串，
  // 遇到非字符串（数字/布尔）就退回基础类型，避免为了极少数情况把类型写成一团断言。
  if (enumValues.length > 0 && enumValues.every((value) => typeof value === 'string')) {
    return z.enum(enumValues as [string, ...string[]]);
  }

  switch (schema.type) {
    case 'string':
      return z.string();
    case 'number':
      return z.number();
    // integer 单独处理：MCP Server 里 `z.number().int()` 就会生成 type: 'integer'，
    // 映射成 z.number() 也能过，但 .int() 能把「传了小数」的错误拦在本地，反馈更早。
    case 'integer':
      return z.number().int();
    case 'boolean':
      return z.boolean();
    case 'array':
      // items 缺省时用 z.unknown()：不知道元素类型就放行，别猜成 string 把合法输入拒掉。
      return z.array(schema.items ? convertSchema(schema.items) : z.unknown());
    case 'object':
      return jsonSchemaToZod(schema);
    default:
      // type 缺失或未识别（JSON Schema 允许不声明类型）→ z.unknown()，交给 MCP Server 校验。
      return z.unknown();
  }
}

/**
 * MCP 的工具名允许的字符比 LangChain / 模型侧宽松（可能出现空格、斜杠、点），
 * 这里统一清洗成 [a-zA-Z0-9_-]，否则模型生成的 tool_call 可能对不上名字。
 */
function toLangChainToolName(prefix: string, mcpToolName: string): string {
  return `${prefix}${mcpToolName}`.replace(/[^a-zA-Z0-9_-]/g, '_');
}

/**
 * 把 content 数组压成一段纯文本。
 *
 * 为什么必须压平：LangChain 的 ToolMessage 内容需要是文字，
 * 而 MCP 返回的是结构化内容块数组。图片没法内联进纯文本，
 * 就退化成 `[image: mimeType]`——只丢失像素，不丢失「这里有一张图」这个事实。
 */
function serializeMCPContent(content: readonly MCPContentBlock[]): string {
  return content.map(serializeMCPContentBlock).join('\n');
}

function serializeMCPContentBlock(block: MCPContentBlock): string {
  switch (block.type) {
    case 'text':
      return block.text;
    case 'image':
      return `[image: ${block.mimeType}]`;
    default:
      // 其余类型（audio / resource_link / embedded resource 等）保留类型名，
      // 让模型知道返回里有它读不到的内容，而不是静默丢弃。
      return `[${block.type}]`;
  }
}

/**
 * 把一个 MCP Server 的全部工具桥接成 LangChain 工具数组。
 *
 * prefix 用于隔离多个 MCP Server 的同名工具（例如两个 Server 都有 search）。
 * 注意本函数是同步的：它读的是 connect() 时缓存的工具列表，不会产生网络/进程往返。
 */
export function bridgeMCPToLangChain(
  client: MCPClientService,
  prefix = '',
): DynamicStructuredTool[] {
  return client.getTools().map((mcpTool) => {
    const name = toLangChainToolName(prefix, mcpTool.name);

    return new DynamicStructuredTool({
      name,
      description: mcpTool.description,
      schema: jsonSchemaToZod(mcpTool.inputSchema),
      // func 收到的 input 已经被 LangChain 用上面的 zod schema 校验过，
      // 这里可以直接透传给 MCP；服务端还会用它自己的 schema 再校验一次（双重校验，各管一层）。
      func: async (input: Record<string, unknown>): Promise<string> => {
        const result = await client.callTool(mcpTool.name, input);
        const text = serializeMCPContent(result.content);

        // isError 表示「调用通了，但业务上失败」（如参数不合法），不是协议错误。
        // 这里仍然把它当普通文本回填给模型，而不是抛异常——模型看到错误信息才有机会自我纠正。
        return result.isError ? `[MCP 工具返回错误] ${text}` : text;
      },
    });
  });
}
