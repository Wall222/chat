import { Inject, Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

/**
 * MCPClientService —— 把「一个 MCP Server 进程」封装成可注入的服务。
 *
 * 它在链路中的位置：
 *   NestJS 业务代码（Agent）
 *     → LangChain DynamicStructuredTool   ← mcp-to-langchain.ts 桥接
 *       → MCPClientService.callTool()     ← 本文件
 *         → Client（MCP SDK）stdin/stdout JSON-RPC
 *           → 子进程里的 MCP Server
 *
 * 几个必须知道的机制：
 * 1. stdio 传输是「客户端拉起子进程」：connect() 会 spawn 出 command/args 指定的进程，
 *    因此它的生命周期归我们管，必须在 close()（或进程退出）时收掉，否则会留下孤儿进程。
 * 2. 工具列表在会话内基本不变，所以 connect() 时 listTools 一次并缓存，
 *    让 getTools() / 桥接层变成同步调用，省掉每次绑定工具时的往返。
 * 3. env 不需要手动补 PATH：SDK 会先铺一层 getDefaultEnvironment()（PATH/HOME 等白名单）再合并 config.env。
 */
export interface MCPClientConfig {
  /** 要启动的可执行文件，如 'node'、'bun'、'npx'、'python' */
  command: string;
  /** 传给可执行文件的参数，如 ['dist/index.js'] */
  args?: string[];
  /** 追加给子进程的环境变量（通常用于传 API Key），会与 SDK 的默认白名单环境合并 */
  env?: Record<string, string>;
  /** 单次请求超时（毫秒）；不传则由 SDK 使用默认值（DEFAULT_REQUEST_TIMEOUT_MSEC） */
  timeout?: number;
}

/**
 * MCP 工具的入参 JSON Schema。
 *
 * 只声明我们真正会用到的一小部分关键字：客户端 listTools 拿到的是任意 JSON Schema，
 * 完整实现它没有意义。未列出的关键字（default/minLength/format…）只影响给模型的提示，
 * 不影响「JSON Schema → zod」的转换结果。
 */
export interface JsonSchema {
  type?: string;
  description?: string;
  enum?: unknown[];
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  additionalProperties?: boolean | JsonSchema;
}

/** 缓存下来的工具定义：从 MCP 的 Tool 里挑出桥接层真正需要的字段。 */
export interface MCPToolDefinition {
  name: string;
  description: string;
  inputSchema: JsonSchema;
}

/** 依赖注入令牌：让 NestJS 知道构造函数里的 MCPClientConfig 该从哪里来。 */
export const MCP_CLIENT_CONFIG = Symbol('MCP_CLIENT_CONFIG');

/**
 * 用法（在某个 NestJS Module 中注册，本文件不创建 module 以免越界）：
 *
 *   providers: [
 *     {
 *       provide: MCP_CLIENT_CONFIG,
 *       useValue: { command: 'node', args: ['services/mcp-requirement/dist/index.js'] },
 *     },
 *     MCPClientService,
 *   ]
 *
 * 然后在 onModuleInit 里 await connect()：连不上就让应用启动失败，
 * 比等到第一次工具调用才报错更容易定位（与 PrismaService 的做法一致）。
 */
@Injectable()
export class MCPClientService implements OnModuleDestroy {
  private readonly logger = new Logger(MCPClientService.name);

  /** SDK 客户端。未连接时为 null，是「有没有连过」的事实来源。 */
  private client: Client | null = null;

  /** connect() 时 listTools 的缓存，getTools() 直接读它。 */
  private tools: MCPToolDefinition[] = [];

  constructor(
    @Inject(MCP_CLIENT_CONFIG) private readonly config: MCPClientConfig,
  ) {}

  /**
   * 启动 MCP Server 子进程并完成 initialize 握手，随后缓存工具列表。
   * 幂等：已连接时直接返回，避免重复 spawn。
   */
  async connect(): Promise<void> {
    if (this.isConnected()) {
      this.logger.warn('MCP 客户端已连接，忽略重复的 connect()');
      return;
    }

    // stderr: 'pipe' 把子进程日志接过来自己转发；默认的 'inherit' 会直接打到父进程 stderr，
    // 无法区分是哪个 Server 说的（项目里可能同时挂多个 MCP Server）。
    const transport = new StdioClientTransport({
      command: this.config.command,
      args: this.config.args,
      env: this.config.env,
      stderr: 'pipe',
    });

    // 子进程的 stderr 只能当「日志」看：MCP 协议本身只走 stdout。
    transport.stderr?.on('data', (chunk: Buffer) => {
      this.logger.debug(
        `[mcp:${this.config.command}] ${chunk.toString().trim()}`,
      );
    });

    const client = new Client({ name: 'autix-chat', version: '0.0.1' });

    try {
      // connect() 内部会发送 initialize 请求、返回后自动发送 initialized 通知。
      await client.connect(transport);

      const { tools } = await client.listTools(undefined, {
        timeout: this.config.timeout,
      });

      this.client = client;
      this.tools = tools.map((tool) => ({
        name: tool.name,
        // description 可能缺失：模型靠它判断何时调用，所以给一个兜底文案而不是留空。
        description: tool.description ?? `MCP 工具 ${tool.name}`,
        // SDK 给的是宽松的 JSON Schema 结构，这里按我们声明的子集断言；
        // 转换函数对各字段都做了防御性判断，所以不会因为缺字段而崩。
        inputSchema: tool.inputSchema as JsonSchema,
      }));
    } catch (error) {
      // 握手/列举失败时必须把已经 spawn 出来的子进程收掉，否则它就成了孤儿进程。
      await client.close().catch(() => undefined);
      throw error;
    }

    this.logger.log(
      `MCP 客户端已连接（${this.config.command}），缓存 ${this.tools.length} 个工具`,
    );
  }

  /**
   * 返回 connect() 时缓存的工具列表。
   * 未连接就调用属于编程错误，直接抛错，比返回空数组更容易发现（空数组会静默地「什么工具都没有」）。
   */
  getTools(): readonly MCPToolDefinition[] {
    this.ensureClient();
    return this.tools;
  }

  /**
   * 调用远端工具。
   * 注意返回值是原始的 CallToolResult（content 数组），不做序列化——
   * 「content[] → 字符串」是给 LangChain 用的表示，放在桥接层做，保持本服务与框架无关。
   */
  async callTool(
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<CallToolResult> {
    const client = this.ensureClient();

    // 第二个参数 resultSchema 传 undefined：让 SDK 用默认的 CallToolResultSchema 校验返回结构。
    // 第三个参数是请求级超时，超时会抛 McpError(RequestTimeout)。
    const result = await client.callTool({ name, arguments: args }, undefined, {
      timeout: this.config.timeout,
    });

    // SDK 的静态返回类型是个联合类型：常规调用给出 content 数组，
    // 而任务化调用（experimental tasks，本服务未启用）只给出 { toolResult }。
    // 我们从未传 task 参数，这里断言成自己的窄类型，避免把 SDK 的实验分支泄漏给上层。
    return result as CallToolResult;
  }

  /** 关闭连接并回收子进程；可重复调用。 */
  async close(): Promise<void> {
    if (!this.client) return;

    // close() 会关掉 transport（进而 kill 子进程），并把内部 transport 置空，
    // 所以之后 isConnected() 自然变成 false。这里显式清引用，让对象可被 GC。
    await this.client.close();
    this.client = null;
    this.tools = [];

    this.logger.log('MCP 客户端已关闭');
  }

  /** NestJS 生命周期钩子：应用优雅关闭时自动断开，避免留下孤儿进程。 */
  async onModuleDestroy(): Promise<void> {
    await this.close();
  }

  /**
   * 连接状态。
   * Protocol 暴露了 transport 的 getter：未连接、或 close() 之后都是 undefined，
   * 所以直接用它判断，不需要自己维护一个布尔标志（少一处可能与真实状态不一致的地方）。
   */
  isConnected(): boolean {
    return this.client?.transport !== undefined;
  }

  /** 未连接就调用时给出明确上下文，而不是后续报 TypeError: Cannot read properties of null。 */
  private ensureClient(): Client {
    if (!this.client || !this.isConnected()) {
      throw new Error(
        'MCP 客户端尚未连接：请先 await MCPClientService.connect()',
      );
    }
    return this.client;
  }
}
