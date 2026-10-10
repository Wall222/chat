import {
  ConflictException,
  Injectable,
  Logger,
  OnModuleInit,
  UnauthorizedException,
} from '@nestjs/common';
import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import type { User } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  getAdminPassword,
  getAdminUsername,
  isDevAuthBypassEnabled,
} from '../auth/dev-auth.js';

/**
 * 把回调式的 scrypt 转成 Promise 版，方便用 await 串起来。
 * 注意必须在模块顶层只做一次：每次调用都 promisify 会白白产生新函数。
 */
const scryptAsync = promisify(scrypt);

/** 盐的字节数。16 字节（128 bit）足够让「彩虹表」失效。 */
const SALT_BYTES = 16;

/** 派生密钥长度。64 字节是 scrypt 常用的强度取值。 */
const KEY_LENGTH = 64;

/** 对外返回的用户信息：永远不包含 passwordHash。 */
export interface PublicUser {
  id: string;
  username: string;
  createdAt: Date;
}

/**
 * UserService —— 用户表的唯一读写入口，同时负责密码的哈希与校验。
 *
 * 为什么用 Node 内置的 scrypt，而不是 bcrypt？
 *   - scrypt 属于「内存硬」的密钥派生函数，抗 GPU 暴力破解能力强；
 *   - 它是 node:crypto 内置的，**零新增依赖**，也不涉及 bcrypt 那种需要编译的
 *     原生模块（Windows 上装 bcrypt 经常卡在构建工具链上）。
 * 对于「能用就行」的目标，内置方案既省事又不牺牲安全性。
 *
 * 存储格式为 `salt:derivedKey`（都是十六进制字符串）：
 * 盐必须和哈希一起存，否则下次校验时无法用同样的盐重新派生。
 * 盐本身不需要保密，它的作用只是让「相同密码」产生「不同哈希」。
 *
 * 另外它还负责在应用启动时**幂等**地确保 admin 账号存在（见 onModuleInit），
 * 这样本地调试不必手动跑种子脚本，也不用担心重建数据库后忘记创建账号。
 */
@Injectable()
export class UserService implements OnModuleInit {
  private readonly logger = new Logger(UserService.name);

  constructor(private readonly prisma: PrismaService) {}

  /**
   * 应用启动钩子：确保 admin 账号存在，并按需打印免登录告警。
   *
   * 为什么放在 OnModuleInit 而不是构造函数里？
   * 构造函数应当是「装配」阶段（只记录依赖、不做 I/O），
   * 而 OnModuleInit 由 Nest 在依赖全部就绪、Prisma 已连接之后调用，
   * 此时访问数据库才是安全的。
   */
  async onModuleInit(): Promise<void> {
    await this.ensureAdmin();
  }

  /**
   * 幂等地创建 admin 账号。
   *
   * 「幂等」的含义：已存在就原样保留、不覆盖密码。
   * 这样做是刻意的——如果你通过接口改过 admin 密码，
   * 重启服务不应该把它悄悄重置回 .env 里的值。
   * 反过来，如果确实想改，直接改数据库或换个用户名即可。
   */
  async ensureAdmin(): Promise<PublicUser> {
    const username = getAdminUsername();
    let admin = await this.prisma.user.findUnique({ where: { username } });

    if (admin) {
      this.logger.log(`admin 账号 "${username}" 已存在，跳过创建`);
    } else {
      admin = await this.prisma.user.create({
        data: {
          username,
          passwordHash: await hashPassword(getAdminPassword()),
        },
      });

      this.logger.log(
        `已创建 admin 账号 "${username}"（密码来自 ADMIN_PASSWORD，未配置时为默认值）`,
      );
    }

    this.warnIfDevBypassEnabled();

    return toPublicUser(admin);
  }

  /** 免登录开关打开时打印醒目告警，避免它被误带进生产环境却无人察觉。 */
  private warnIfDevBypassEnabled(): void {
    if (isDevAuthBypassEnabled()) {
      this.logger.warn(
        'AUTH_DEV_BYPASS=true：缺少 Token 的请求将自动以 admin 身份放行（仅限开发环境）',
      );
    }
  }

  /** 按登录名查用户（JwtAuthGuard 免登录时需要用它换出 admin 的 id）。 */
  async findByUsername(username: string): Promise<PublicUser | null> {
    const user = await this.prisma.user.findUnique({ where: { username } });

    return user ? toPublicUser(user) : null;
  }

  /**
   * 注册用户。
   *
   * 先查重再创建：虽然唯一索引（username @unique）才是最终防线，
   * 但提前查一次能返回语义清晰的 409，而不是把数据库的约束错误直接抛给调用方。
   */
  async register(username: string, password: string): Promise<PublicUser> {
    const existing = await this.prisma.user.findUnique({
      where: { username },
    });

    if (existing) {
      throw new ConflictException(`用户名 ${username} 已被占用`);
    }

    const user = await this.prisma.user.create({
      data: {
        username,
        passwordHash: await hashPassword(password),
      },
    });

    // 关键：绝不能把 user 整行直接返回——那会把 passwordHash 一起泄露给客户端。
    return toPublicUser(user);
  }

  /**
   * 校验账号密码，成功返回用户，失败统一抛 401。
   *
   * 为什么「用户不存在」和「密码错误」返回同一个错误？
   * 如果分别提示，攻击者就能靠错误信息枚举出哪些用户名真实存在。
   * 统一成「用户名或密码错误」，不泄露账号是否存在。
   */
  async validateCredentials(
    username: string,
    password: string,
  ): Promise<PublicUser> {
    const user = await this.prisma.user.findUnique({ where: { username } });
    const invalid = new UnauthorizedException('用户名或密码错误');

    if (!user) {
      throw invalid;
    }

    if (!(await verifyPassword(password, user.passwordHash))) {
      throw invalid;
    }

    return toPublicUser(user);
  }

  /** 按 id 查用户（供 /api/auth/me 之类的接口使用）。 */
  async findById(id: string): Promise<PublicUser | null> {
    const user = await this.prisma.user.findUnique({ where: { id } });

    return user ? toPublicUser(user) : null;
  }
}

/** 生成 `salt:derivedKey` 形式的密码摘要。 */
async function hashPassword(password: string): Promise<string> {
  // 每个用户独立随机盐：即使两个用户密码相同，落库的哈希也完全不同，
  // 攻击者无法通过「比对哈希」一次性破解多个账号。
  const salt = randomBytes(SALT_BYTES).toString('hex');
  const derived = (await scryptAsync(password, salt, KEY_LENGTH)) as Buffer;

  return `${salt}:${derived.toString('hex')}`;
}

/**
 * 校验密码是否与存储的摘要匹配。
 *
 * 两个细节：
 *   1. 用存储时的那把盐重新派生，再比较结果——绝不能直接比较明文；
 *   2. 用 timingSafeEqual 而不是 `===`：普通字符串比较会在遇到第一个不同字节时
 *      立刻返回，攻击者能通过测量响应时间逐字节猜出正确哈希（时序攻击）。
 *      timingSafeEqual 的执行时间与内容无关，从根上堵住这条路。
 *      它要求两个 Buffer 等长，因此先比长度（长度不属于秘密信息）。
 */
async function verifyPassword(
  password: string,
  stored: string,
): Promise<boolean> {
  const [salt, hash] = stored.split(':');

  if (!salt || !hash) {
    return false;
  }

  const expected = Buffer.from(hash, 'hex');
  const derived = (await scryptAsync(password, salt, KEY_LENGTH)) as Buffer;

  if (expected.length !== derived.length) {
    return false;
  }

  return timingSafeEqual(expected, derived);
}

/** 剥离 passwordHash，只暴露可安全返回给客户端的字段。 */
function toPublicUser(user: User): PublicUser {
  return {
    id: user.id,
    username: user.username,
    createdAt: user.createdAt,
  };
}
