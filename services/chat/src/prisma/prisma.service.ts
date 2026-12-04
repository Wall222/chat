import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../generated/prisma/client.js';

/**
 * PrismaService —— 把 Prisma Client 接入 NestJS 依赖注入容器的适配层。
 *
 * 设计要点（为什么这么写）：
 * 1. 继承 PrismaClient：业务代码注入 PrismaService 后，可以直接调用
 *    `this.prisma.conversation.findMany()` 这类方法，无需再包一层转发（零样板代码）。
 * 2. Prisma 7 必须显式传入 driver adapter：新版客户端不再内置数据库驱动，
 *    这里用 @prisma/adapter-pg 复用 node-postgres（pg）的连接池来真正建立连接。
 * 3. 生命周期对齐：NestJS 的 OnModuleInit/OnModuleDestroy 分别在应用启动、
 *    优雅关闭时触发，保证连接在启动阶段就绪（配置错误能尽早暴露），
 *    并在进程退出前释放连接池，避免连接泄漏。
 *
 * 注意：PrismaClient 的构造参数只能在 super() 中传入，
 * 而 JS 规定 super() 之前不能访问 this，因此 adapter 必须在 super() 之前用局部变量创建。
 */
@Injectable()
export class PrismaService
  extends PrismaClient
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(PrismaService.name);

  constructor() {
    // 连接串来自 .env（main.ts 顶部已加载 dotenv/config）。
    // adapter 内部会维护一个 pg 连接池，因此这里只需给一次连接串。
    const adapter = new PrismaPg({
      connectionString: process.env.DATABASE_URL,
    });

    super({ adapter });
  }

  async onModuleInit(): Promise<void> {
    // $connect 会立即从连接池取出一个连接做探活：
    // 如果 DATABASE_URL 配错或数据库不可达，服务会在启动阶段就失败，
    // 而不是等到第一个请求进来才报错。
    await this.$connect();
    this.logger.log('Prisma 已连接到数据库');
  }

  async onModuleDestroy(): Promise<void> {
    // 关闭连接池，让进程可以干净退出（容器场景下尤其重要）。
    await this.$disconnect();
    this.logger.log('Prisma 连接已关闭');
  }
}
