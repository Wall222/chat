import { Global, Module } from '@nestjs/common';
import { PrismaService } from './prisma.service.js';

/**
 * PrismaModule —— 数据库访问能力的统一出口。
 *
 * 为什么加 @Global()：
 * 数据库几乎是每个业务模块的基础依赖（LLM 会话、文档、任务事件等都要用），
 * 标记为全局模块后，其它模块无需在 imports 里重复声明 PrismaModule，
 * 只要注入 PrismaService 即可。这样避免同一个 PrismaModule 被反复 import 造成的样板代码。
 *
 * 之所以仍然是「模块 + provider」而不是直接导出实例：
 * 交给 NestJS 管理生命周期，OnModuleInit / OnModuleDestroy 才会被自动调用。
 */
@Global()
@Module({
  providers: [PrismaService],
  // 必须显式 exports，全局模块也只自动暴露「被导出的」provider。
  exports: [PrismaService],
})
export class PrismaModule {}
