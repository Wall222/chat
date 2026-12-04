import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service.js';
import { Prisma } from '../../generated/prisma/client.js';
import type { OrchestratorStep } from '../agents/orchestrator.service.js';

/** 一次分析运行的落库输入：只包含元数据与步骤轨迹，不含用户原文。 */
export interface AnalysisRunRecordInput {
  conversationId: string;
  userId: string;
  status: string;
  intent?: string;
  fallback?: string | null;
  errorCode?: string;
  errorMessage?: string;
  steps: OrchestratorStep[];
  durationMs: number;
}

/**
 * 分析运行记录服务（P2：运营与审计）。
 *
 * 设计原则：**best-effort**。审计落库失败绝不能影响用户本轮对话，
 * 因此所有写操作都内部 catch 并记 warning；读接口沿用控制器的归属校验，
 * 只允许查看自己的会话记录。
 */
@Injectable()
export class AnalysisRunService {
  private readonly logger = new Logger(AnalysisRunService.name);

  constructor(private readonly prisma: PrismaService) {}

  /** 写入一次运行记录；失败只记日志，不向上抛。 */
  async record(input: AnalysisRunRecordInput): Promise<void> {
    try {
      await this.prisma.analysisRun.create({
        data: {
          conversationId: input.conversationId,
          userId: input.userId,
          status: input.status,
          intent: input.intent ?? null,
          fallback: input.fallback ?? null,
          errorCode: input.errorCode ?? null,
          errorMessage: input.errorMessage ?? null,
          steps: input.steps as unknown as Prisma.InputJsonValue,
          durationMs: input.durationMs,
        },
      });
    } catch (error) {
      this.logger.warn(
        `分析记录落库失败（不影响主流程）：${toErrorMessage(error)}`,
      );
    }
  }

  /**
   * 读取某会话最近 50 次运行记录。
   * userId 由调用方从 JWT 传入并作为查询条件，避免跨用户查看审计数据。
   */
  async listByConversation(conversationId: string, userId: string) {
    return this.prisma.analysisRun.findMany({
      where: { conversationId, userId },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
  }
}

function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
