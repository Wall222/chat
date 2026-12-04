import {
  BadRequestException,
  Body,
  Controller,
  Get,
  NotFoundException,
  Post,
  UseGuards,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { CurrentUser } from './current-user.decorator.js';
import { JwtAuthGuard } from './jwt-auth.guard.js';
import { UserService, type PublicUser } from '../user/user.service.js';

/** 登录/注册接口的请求体。 */
interface CredentialsBody {
  username?: string;
  password?: string;
}

/** 密码最短长度。太短的密码即使哈希得再好也扛不住字典攻击。 */
const MIN_PASSWORD_LENGTH = 6;

/**
 * 认证接口：注册、登录、查看当前用户。
 *
 * 与 JwtAuthGuard 的分工：
 *   - 本控制器负责「发令牌」——校验账号密码，然后用 JwtService 签发 JWT；
 *   - JwtAuthGuard 负责「验令牌」——后续所有受保护接口（如 /api/conversations）
 *     都靠它把 token 还原成 userId。
 * 两者合起来构成完整的认证闭环：一次登录拿到 token，之后带着 token 访问业务接口。
 *
 * 注意 register / login 两个接口**不能**加 JwtAuthGuard——
 * 它们正是「还没有 token」的时候用来换 token 的，加了会形成死锁。
 */
@Controller('api/auth')
export class AuthController {
  constructor(
    private readonly userService: UserService,
    private readonly jwtService: JwtService,
  ) {}

  /**
   * POST /api/auth/register
   * 注册并直接返回 token，省去「注册完还得再登录一次」的多余步骤。
   */
  @Post('register')
  async register(@Body() body: CredentialsBody) {
    const { username, password } = validateCredentials(body);

    const user = await this.userService.register(username, password);

    return this.issueToken(user);
  }

  /**
   * POST /api/auth/login
   * 校验账号密码，成功返回 token 与用户信息。
   */
  @Post('login')
  async login(@Body() body: CredentialsBody) {
    const { username, password } = validateCredentials(body);

    const user = await this.userService.validateCredentials(username, password);

    return this.issueToken(user);
  }

  /**
   * GET /api/auth/me
   * 用当前 token 换回自己的用户信息，也常被前端当作「token 是否仍然有效」的探针。
   */
  @Get('me')
  @UseGuards(JwtAuthGuard)
  async me(@CurrentUser() userId: string) {
    const user = await this.userService.findById(userId);

    if (!user) {
      // token 签名有效、但用户已被删除：属于「凭证还在但主体不存在」，
      // 明确返回 404 比返回空对象更容易排查。
      throw new NotFoundException('当前 token 对应的用户不存在');
    }

    return user;
  }

  /**
   * 签发 token。
   *
   * payload 里放 userId：JwtAuthGuard 正是读这个字段还原身份的。
   * 不放 username 之类的可变信息——JWT 一旦签发就无法撤回，
   * 把可能变更的资料写进去只会让数据过期；需要时用 userId 现查即可。
   */
  private async issueToken(user: PublicUser) {
    const accessToken = await this.jwtService.signAsync({ userId: user.id });

    return { accessToken, user };
  }
}

/**
 * 校验请求体，返回收窄后的必填字段。
 *
 * HTTP 请求体是不可信的外部输入，属于「系统边界」，因此在这里做必要性校验；
 * 服务层则假设拿到的一定是合法值，不重复判断。
 */
function validateCredentials(body: CredentialsBody): {
  username: string;
  password: string;
} {
  const username = body?.username?.trim();
  const password = body?.password;

  if (!username) {
    throw new BadRequestException('username 不能为空');
  }

  if (!password) {
    throw new BadRequestException('password 不能为空');
  }

  if (password.length < MIN_PASSWORD_LENGTH) {
    throw new BadRequestException(
      `password 长度不能少于 ${MIN_PASSWORD_LENGTH} 位`,
    );
  }

  return { username, password };
}
