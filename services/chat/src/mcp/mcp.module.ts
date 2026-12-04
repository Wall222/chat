import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import type { StructuredToolInterface } from '@langchain/core/tools';
import { Logger, Module } from '@nestjs/common';
import {
  MCP_CLIENT_CONFIG,
  MCPClientService,
  type MCPClientConfig,
} from './mcp-client.service.js';
import { bridgeMCPToLangChain } from './mcp-to-langchain.js';

/**
 * McpModule —— 把外部 MCP Server 接进 NestJS / LangChain 的唯一装配点。
 *
 * 数据流向（启动期只发生一次）：
 *   Nest 启动 → MCPClientService.connect() 拉起子进程并握手
 *     → listTools 拿到工具清单（缓存在客户端里）
 *     → bridgeMCPToLangChain() 转成 DynamicStructuredTool[]
 *     → 通过 MCP_TOOLS 令牌交给 OrchestratorService
 *     → 分析子图 bindTools / ToolNode 时把 MCP 工具与内置工具一起挂上
 *
 * 为什么 MCP 连接失败只告警、不阻断启动？
 * MCP 是「增强能力」而非系统地基：连不上时内置的 search_requirement / check_conflicts
 * 仍能完成分析。若这里直接抛错，一个可选的外部进程会让整个聊天服务不可用，
 * 可用性收益远小于排查成本。真正的协议错误仍会由 MCPClientService 打日志。
 */

/** 依赖注入令牌：分析链要挂载的 MCP 工具数组。 */
export const MCP_TOOLS = Symbol('MCP_TOOLS');

/** MCP Server 的单次请求超时：握手异常时不要无限等待，尽快降级。 */
const MCP_REQUEST_TIMEOUT_MS = 10_000;

/**
 * 在常见的几种运行布局里找 MCP Server 入口：
 *   1) 显式环境变量（部署时最可控，优先级最高）；
 *   2) Docker 生产布局：WORKDIR=/app，构建产物在 services/mcp-requirement/dist；
 *   3) 本地开发：cwd=services/chat，入口在 ../mcp-requirement。
 *
 * 找不到时仍返回「源码入口」这个最可能的位置：让 spawn 的报错信息里带上完整路径，
 * 比在配置阶段抛一个「找不到文件」更容易定位到底是哪一层布局不对。
 */
function resolveMcpEntry(): string {
  const fromEnv = process.env.MCP_REQUIREMENT_ENTRY?.trim();
  if (fromEnv) {
    return resolve(fromEnv);
  }

  const candidates = [
    resolve(process.cwd(), 'services/mcp-requirement/dist/index.js'),
    resolve(process.cwd(), '../mcp-requirement/dist/index.js'),
    resolve(process.cwd(), 'services/mcp-requirement/src/index.ts'),
    resolve(process.cwd(), '../mcp-requirement/src/index.ts'),
  ];

  return candidates.find((candidate) => existsSync(candidate)) ?? candidates[3];
}

/**
 * 构造 MCP 客户端配置。
 *
 * 生产环境跑编译后的 index.js：用当前进程的可执行文件（bun / node）即可。
 * 本地开发常常还没构建 dist，此时退化为用 bun 直接跑 TypeScript 源码——
 * 这正是 services/mcp-requirement 的 `dev` 脚本所用的方式。
 */
function resolveMcpClientConfig(): MCPClientConfig {
  const entry = resolveMcpEntry();
  const command =
    process.env.MCP_REQUIREMENT_COMMAND?.trim() ||
    (entry.endsWith('.ts') ? 'bun' : process.execPath);

  return {
    command,
    args: [entry],
    timeout: MCP_REQUEST_TIMEOUT_MS,
  };
}

@Module({
  providers: [
    {
      provide: MCP_CLIENT_CONFIG,
      useFactory: resolveMcpClientConfig,
    },
    MCPClientService,
    {
      // 用 async factory 完成「启动即连接」：Nest 会在应用开始监听前等待这个 Promise，
      // 因此第一次聊天请求到来时工具清单已经就绪，不需要在请求路径上做懒初始化。
      provide: MCP_TOOLS,
      inject: [MCPClientService],
      useFactory: async (
        client: MCPClientService,
      ): Promise<StructuredToolInterface[]> => {
        const logger = new Logger('McpModule');

        try {
          await client.connect();
          const tools = bridgeMCPToLangChain(client, 'mcp_');
          logger.log(`MCP 工具已挂载：${tools.map((tool) => tool.name).join(', ')}`);
          return tools;
        } catch (error) {
          logger.warn(
            `MCP Server 连接失败，Agent 将仅使用内置工具继续运行：${toErrorMessage(error)}`,
          );
          return [];
        }
      },
    },
  ],
  exports: [MCPClientService, MCP_TOOLS],
})
export class McpModule {}

function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
