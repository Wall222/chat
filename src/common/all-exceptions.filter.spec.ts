import { describe, expect, it, vi } from 'vitest';
import { BadRequestException } from '@nestjs/common';
import type { ArgumentsHost } from '@nestjs/common';
import { AllExceptionsFilter } from './all-exceptions.filter.js';

/** 构造一个足够轻的 ArgumentsHost：只关心 status/json 与请求信息。 */
function createHost(headersSent = false) {
  const json = vi.fn();
  const status = vi.fn(() => ({ json }));
  const response = {
    headersSent,
    writableEnded: false,
    status,
    json,
    end: vi.fn(),
  };
  const request = { method: 'POST', url: '/api/conversations/c1/chat' };
  const host = {
    switchToHttp: () => ({
      getResponse: () => response,
      getRequest: () => request,
    }),
  } as unknown as ArgumentsHost;

  return { host, status, json };
}

describe('AllExceptionsFilter', () => {
  it('HttpException 保留状态码并返回可分类错误体', () => {
    const filter = new AllExceptionsFilter();
    const { host, status, json } = createHost();

    filter.catch(new BadRequestException('input 不能为空'), host);

    expect(status).toHaveBeenCalledWith(400);
    expect(json).toHaveBeenCalledWith({
      error: {
        code: 'BAD_REQUEST',
        message: 'input 不能为空',
        retryable: false,
        requestId: 'unknown',
      },
      requestId: 'unknown',
    });
  });

  it('未知异常统一 500，不把内部错误细节回传客户端', () => {
    const filter = new AllExceptionsFilter();
    const { host, status, json } = createHost();

    filter.catch(new Error('数据库连接串 secret'), host);

    expect(status).toHaveBeenCalledWith(500);
    const body = json.mock.calls[0]?.[0] as {
      error: { code: string; message: string; retryable: boolean };
    };
    expect(body.error.code).toBe('INTERNAL_ERROR');
    expect(body.error.message).toBe('服务器内部错误');
    expect(body.error.message).not.toContain('secret');
    expect(body.error.retryable).toBe(true);
  });

  it('响应头已发出时只结束响应，不重复写 JSON', () => {
    const filter = new AllExceptionsFilter();
    const { host, status, json } = createHost(true);
    const response = (host.switchToHttp() as { getResponse: () => { end: unknown } })
      .getResponse();

    filter.catch(new Error('stream failed'), host);

    expect(status).not.toHaveBeenCalled();
    expect(json).not.toHaveBeenCalled();
    expect(response.end).toHaveBeenCalled();
  });
});
