import { describe, expect, it } from 'vitest';
import type { NextFunction, Request, Response } from 'express';
import {
  currentRequestId,
  requestContextMiddleware,
} from './request-context.js';

function createResponse() {
  const headers = new Map<string, string>();
  return {
    setHeader: (name: string, value: string) => headers.set(name, value),
    headers,
  };
}

describe('requestContextMiddleware', () => {
  it('缺省时生成 requestId，并在异步回调内可读取', () => {
    const response = createResponse();
    let observed: string | undefined;

    requestContextMiddleware(
      { header: () => undefined } as unknown as Request,
      response as unknown as Response,
      (() => {
        observed = currentRequestId();
      }) as NextFunction,
    );

    expect(observed).toBeTruthy();
    expect(response.headers.get('X-Request-Id')).toBe(observed);
  });

  it('透传合法的 X-Request-Id，超长值则重新生成', () => {
    const response = createResponse();
    let observed: string | undefined;

    requestContextMiddleware(
      { header: () => 'gateway-123' } as unknown as Request,
      response as unknown as Response,
      (() => {
        observed = currentRequestId();
      }) as NextFunction,
    );

    expect(observed).toBe('gateway-123');

    const longResponse = createResponse();
    requestContextMiddleware(
      { header: () => 'x'.repeat(200) } as unknown as Request,
      longResponse as unknown as Response,
      (() => {
        observed = currentRequestId();
      }) as NextFunction,
    );

    expect(observed).not.toBe('x'.repeat(200));
    expect(observed).toBeTruthy();
  });
});
