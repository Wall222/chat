import {
  CanActivate,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import type { Request } from 'express';
import { UserService } from '../user/user.service.js';
import { getAdminUsername, isDevAuthBypassEnabled } from './dev-auth.js';

/**
 * JWT 载荷中我们关心的字段。
 *
 * 为什么同时兼容 userId 与 sub？
 * `sub`（subject）是 JWT 规范里预定义的「主体」声明，很多签发方习惯把用户 ID 放在这里；
 * 而业务自建的签发逻辑更倾向用语义明确的 `userId`。两种都接受，
 * 可以让本服务同时对接「标准 JWT」与「内部自签 JWT」，而不必改客户端。
 */
export interface JwtPayload {
  userId?: string;
  sub?: string;
  [key: string]: unknown;
}

/** 认证成功后挂到请求对象上的用户信息。 */
export interface AuthenticatedUser {
  userId: string;
}

/**
 * 给 express 的 Request 补上 `user` 字段。
 *
 * Passport 之类的库会通过类型合并（declaration merging）往 Request 上加 user，
 * 本项目没引 Passport，因此用一个显式的扩展接口来描述——好处是类型收窄点只有一个，
 * 不会在业务代码里到处出现 `as any`。
 */
export interface AuthenticatedRequest extends Request {
  user?: AuthenticatedUser;
}

/**
 * JwtAuthGuard —— 基于 Bearer Token 的认证守卫。
 *
 * 为什么用 Guard 而不是中间件？
 * Guard 能拿到 NestJS 的依赖注入容器（这里需要 JwtService）以及执行上下文
 * （可以精确知道要调用哪个 controller/handler），并且返回值直接决定能否放行，
 * 是 Nest 里做「认证/授权」的标准位置。中间件拿不到 handler 元数据，表达能力更弱。
 *
 * 校验流程：
 *   1. 从 `Authorization: Bearer <token>` 中取出 token；
 *      取不到时再尝试查询串 `?token=`（仅用于浏览器原生 EventSource 这类
 *      「无法自定义请求头」的场景，见下方 extractQueryToken 说明）；
 *   2. 用 JwtService 验签 + 检查过期时间；失败 → 401；
 *   3. 把 payload 里的用户标识挂到 `request.user`，供 @CurrentUser() 读取。
 *
 * 开发期免登录（Dev Auth Bypass）：
 *   当「NODE_ENV !== 'production' 且 AUTH_DEV_BYPASS=true」时，
 *   **没有携带 Token** 的请求会自动以 admin 身份放行，方便本地调试不用每次签发 token。
 *   注意生效条件里「没有携带 Token」是硬约束：只要带了 Token 就一定走正常验签流程，
 *   所以调试多用户场景时，带上真实 token 依然能精确模拟不同用户。
 *
 * 注意：这里只解决「你是谁」（认证 Authentication）。
 * 「你能不能操作这个资源」（授权 Authorization）由服务层承担——
 * 例如 ConversationService 会校验会话归属，两者职责不重叠。
 */
@Injectable()
export class JwtAuthGuard implements CanActivate {
  /** 免登录时解析出的 admin userId，缓存起来避免每个请求都查一次库。 */
  private devUserId?: string;

  constructor(
    private readonly jwtService: JwtService,
    private readonly userService: UserService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const token =
      extractBearerToken(request.headers.authorization) ??
      extractQueryToken(request.query);

    if (!token) {
      const devUserId = await this.resolveDevUserId();

      if (devUserId) {
        request.user = { userId: devUserId };
        return true;
      }

      throw new UnauthorizedException(
        '缺少 Authorization: Bearer <token> 请求头',
      );
    }

    // verifyAsync 会同时完成「签名是否正确」与「是否过期」两项检查，
    // 任一不满足都会抛错，因此这里统一兜底成 401，不把内部错误细节暴露给调用方。
    let payload: JwtPayload;
    try {
      payload = await this.jwtService.verifyAsync<JwtPayload>(token);
    } catch {
      throw new UnauthorizedException('Token 无效或已过期');
    }

    const userId = payload.userId ?? payload.sub;

    if (typeof userId !== 'string' || !userId) {
      // 签名有效但缺少主体标识：属于签发方的数据缺陷，同样按未认证处理，
      // 避免后续业务拿着空 userId 去查库、产生「看起来成功实则越权」的结果。
      throw new UnauthorizedException('Token 中缺少 userId/sub 声明');
    }

    request.user = { userId };
    return true;
  }

  /**
   * 尝试走「开发期免登录」：返回 admin 的 userId；未启用则返回 undefined。
   *
   * 为什么要查一次数据库拿 admin 的 id，而不是硬编码一个固定值？
   * 因为 userId 必须与 users 表里的真实主键一致，否则
   * ConversationService 的归属校验会把「自己创建的会话」判定为他人资源（403）。
   * 查到的结果缓存在字段里，因此整个进程生命周期内只会查一次。
   */
  private async resolveDevUserId(): Promise<string | undefined> {
    if (!isDevAuthBypassEnabled()) {
      return undefined;
    }

    if (this.devUserId) {
      return this.devUserId;
    }

    const username = getAdminUsername();
    const admin = await this.userService.findByUsername(username);

    if (!admin) {
      // 开关打开了却没有 admin 账号：这是配置不一致，明确报错比静默返回 401 更容易排查。
      throw new UnauthorizedException(
        `AUTH_DEV_BYPASS 已开启，但 admin 账号 "${username}" 不存在，请检查 ADMIN_USERNAME`,
      );
    }

    this.devUserId = admin.id;

    return this.devUserId;
  }
}

/**
 * 从 Authorization 头里抽取 Bearer Token。
 *
 * 为什么不直接 split(' ')[1]？
 * HTTP 规范里 scheme 是大小写不敏感的（Bearer/bearer 都合法），
 * 且头值可能有多个空格。用正则一次性匹配并忽略大小写，比手写分割更稳。
 */
function extractBearerToken(header: string | undefined): string | undefined {
  const match = header?.match(/^Bearer\s+(.+)$/i);

  return match?.[1]?.trim() || undefined;
}

/**
 * 从查询串里抽取 `?token=<jwt>`。
 *
 * 为什么认证还要支持查询串？这不是「更宽松」，而是被浏览器能力逼出来的折中：
 * 原生 EventSource（SSE 的标准客户端）**没有提供设置请求头的 API**，
 * 因此无法携带 `Authorization: Bearer ...`。若不给它一条传 token 的路径，
 * 浏览器端的 SSE 就只能依赖开发期免登录。
 *
 * 代价必须明说：URL 里的 token 可能被写进 Nginx / 网关的访问日志，或被 Referer 带出。
 * 因此这个入口只作为**兜底**——只要请求头里带了 Bearer token，就绝不会读查询串，
 * 常规接口仍然走最安全的头部方式。
 *
 * 实现上对 request.query 做防御式取值：Express 的查询串可能是字符串、数组或对象，
 * 这里只接受「非空字符串」，其余一律当作没有 token。
 */
function extractQueryToken(query: unknown): string | undefined {
  if (typeof query !== 'object' || query === null) {
    return undefined;
  }

  const value = (query as Record<string, unknown>).token;

  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}
