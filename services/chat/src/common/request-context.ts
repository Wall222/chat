import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';

/**
 * 单次 HTTP 请求的上下文。
 *
 * 为什么用 AsyncLocalStorage 而不是把 requestId 逐层传参？
 * 请求标识需要出现在日志、异常过滤器、SSE 错误帧里，但这些位置分散在
 * controller / service / graph 等不同层。逐层透传会污染所有函数签名；
 * AsyncLocalStorage 让同一条异步调用链上的任意代码都能按需读取，
 * 且不会在并发请求之间串号。
 */
export interface RequestContextStore {
  requestId: string;
}

export const requestContext = new AsyncLocalStorage<RequestContextStore>();

/** 读取当前请求的 requestId；不在请求上下文里（如启动阶段）时返回 undefined。 */
export function currentRequestId(): string | undefined {
  return requestContext.getStore()?.requestId;
}

/** 允许客户端透传的 requestId 长度上限，避免超长 header 污染日志与响应。 */
const MAX_REQUEST_ID_LENGTH = 128;

/**
 * 请求上下文中间件：为每个请求生成/透传 requestId，并写入响应头。
 *
 * 优先使用客户端传入的 X-Request-Id（便于网关/前端串联链路），
 * 但要做长度校验；缺失或非法时生成 UUID，保证服务端始终有可追踪的标识。
 */
export function requestContextMiddleware(
  request: Request,
  response: Response,
  next: NextFunction,
): void {
  const incoming = request.header('x-request-id')?.trim();
  const requestId =
    incoming && incoming.length <= MAX_REQUEST_ID_LENGTH
      ? incoming
      : randomUUID();

  response.setHeader('X-Request-Id', requestId);
  requestContext.run({ requestId }, () => next());
}
