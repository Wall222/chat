import {
  Catch,
  HttpException,
  HttpStatus,
  Logger,
  type ArgumentsHost,
  type ExceptionFilter,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { currentRequestId } from './request-context.js';

/** 统一错误响应体：所有非 SSE 接口异常都收敛成这一份结构。 */
export interface ErrorPayload {
  code: string;
  message: string;
  retryable: boolean;
  requestId: string;
}

/**
 * 全局异常过滤器。
 *
 * 现状问题：没有过滤器时，非 HttpException 会被 Nest 默认处理成 500，
 * 响应体只有一句 Internal server error，既没有 requestId，也不区分可重试性，
 * 服务端日志与前端看到的错误无法对应。
 *
 * 本过滤器的边界职责只有三件：
 *   1) HttpException 保留原状态码；其余一律 500；
 *   2) 500 不把内部异常细节回传给客户端（只记日志），避免泄漏实现信息；
 *   3) 统一附带 requestId / retryable，方便前端按 code 分支、服务端按 id 检索。
 *
 * SSE 场景特殊：响应头已经发出，不能再改状态码或写 JSON，
 * 这里只负责结束响应；具体错误由控制器以 error 事件下发。
 */
@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger(AllExceptionsFilter.name);

  catch(exception: unknown, host: ArgumentsHost): void {
    const context = host.switchToHttp();
    const response = context.getResponse<Response>();
    const request = context.getRequest<Request>();
    const requestId = currentRequestId() ?? 'unknown';
    const status = resolveStatus(exception);
    const serverError = status >= HttpStatus.INTERNAL_SERVER_ERROR;

    const payload: ErrorPayload = {
      code: resolveErrorCode(status, exception),
      message: serverError ? '服务器内部错误' : extractMessage(exception),
      retryable: serverError,
      requestId,
    };

    if (serverError) {
      this.logger.error(
        `[${requestId}] ${request.method} ${request.url} -> ${status}: ${toErrorMessage(exception)}`,
        exception instanceof Error ? exception.stack : undefined,
      );
    }

    // 响应头已发出（SSE / 流式下载）时不能重新写状态码与 JSON。
    if (response.headersSent) {
      if (!response.writableEnded) {
        response.end();
      }
      return;
    }

    response.status(status).json({ error: payload, requestId });
  }
}

function resolveStatus(exception: unknown): number {
  return exception instanceof HttpException
    ? exception.getStatus()
    : HttpStatus.INTERNAL_SERVER_ERROR;
}

function resolveErrorCode(status: number, exception: unknown): string {
  switch (status) {
    case HttpStatus.BAD_REQUEST:
      return 'BAD_REQUEST';
    case HttpStatus.UNAUTHORIZED:
      return 'UNAUTHORIZED';
    case HttpStatus.FORBIDDEN:
      return 'FORBIDDEN';
    case HttpStatus.NOT_FOUND:
      return 'NOT_FOUND';
    case HttpStatus.REQUEST_TIMEOUT:
      return 'TIMEOUT';
    case HttpStatus.TOO_MANY_REQUESTS:
      return 'RATE_LIMITED';
    default:
      return exception instanceof HttpException ? 'HTTP_ERROR' : 'INTERNAL_ERROR';
  }
}

/**
 * 提取可安全展示的客户端错误文案。
 * HttpException 的 getResponse() 可能是字符串，也可能是 { message: string | string[] }，
 * 统一拼成一条字符串，避免前端拿到嵌套对象后无法直接展示。
 */
function extractMessage(exception: unknown): string {
  if (!(exception instanceof HttpException)) {
    return '请求处理失败';
  }

  const response = exception.getResponse();

  if (typeof response === 'string') {
    return response;
  }

  if (response !== null && typeof response === 'object' && 'message' in response) {
    const message = (response as { message?: unknown }).message;
    if (Array.isArray(message)) {
      return message.map(String).join('；');
    }
    if (typeof message === 'string' && message.trim().length > 0) {
      return message;
    }
  }

  return exception.message;
}

function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
