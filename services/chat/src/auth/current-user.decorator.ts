import {
  createParamDecorator,
  ExecutionContext,
  UnauthorizedException,
} from '@nestjs/common';
import type { AuthenticatedRequest } from './jwt-auth.guard.js';

/**
 * @CurrentUser() —— 参数装饰器，直接从请求上下文里取出当前登录用户的 userId。
 *
 * 为什么需要它？
 * 如果每个 handler 都写一遍 `@Req() req: AuthenticatedRequest` 再 `req.user.userId`，
 * 会出现两类问题：一是样板代码重复，二是 `user` 是可选的（类型上是 `user?`），
 * 每次都要处理 undefined。封装成装饰器后，业务签名变成 `@CurrentUser() userId: string`，
 * 意图一目了然，且取值失败时统一在这里抛 401。
 *
 * 前置条件：必须与 JwtAuthGuard 搭配使用（守卫负责填充 request.user）。
 * 若某个接口忘了加守卫，这里会因为取不到 user 而抛 401 —— 这正是我们希望的行为：
 * 宁可拒绝请求，也不要用一个空的 userId 去查全部数据。
 */
export const CurrentUser = createParamDecorator(
  (_data: unknown, context: ExecutionContext): string => {
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const userId = request.user?.userId;

    if (!userId) {
      throw new UnauthorizedException('当前请求未通过认证');
    }

    return userId;
  },
);
