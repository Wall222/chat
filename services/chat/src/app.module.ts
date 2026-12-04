import { Module } from '@nestjs/common';
import { createObserveModule } from '@nestjs/observe';
import { ScheduleModule } from '@nestjs/schedule';
import { AppController } from './app.controller.js';
import { AppService } from './app.service.js';
import { LlmModule } from './llm/llm.module.js';
import { AdvancedModule } from './llm/advanced.module.js';
import { PrismaModule } from './prisma/prisma.module.js';
import { AuthModule } from './auth/auth.module.js';
import { ConversationModule } from './conversation/conversation.module.js';
import { DocumentModule } from './document/document.module.js';
import { SseModule } from './sse/sse.module.js';

export const { ObserveModule, ObserveInstrument } = createObserveModule();

/**
 * Observe 遥测只在显式配置凭证时启用。
 *
 * 旧写法把 appKey/appSecret 写成占位符，模块虽然注册了却永远上报失败；
 * 这里改为环境变量驱动：没有凭证就完全不注册（也不在 main.ts 挂 instrument），
 * 避免“看似接了可观测、实际没有任何数据”的假接入。
 */
const observeAppKey = process.env.OBSERVE_APP_KEY?.trim();
const observeAppSecret = process.env.OBSERVE_APP_SECRET?.trim();
const observeOptions =
  observeAppKey && observeAppSecret
    ? {
        appKey: observeAppKey,
        appSecret: observeAppSecret,
        serviceId: process.env.OBSERVE_SERVICE_ID?.trim() || 'chat',
      }
    : null;

@Module({
  imports: [
    // 定时任务调度器：全局只需 forRoot() 注册一次，
    // SseService 里的 @Cron（清理僵尸连接 / 过期事件）依赖它才会被真正调度。
    ScheduleModule.forRoot(),
    LlmModule,
    // 第四章高级能力（记忆 / 文件工具 / 向量检索 / 多 Agent 编排 / 统一分析）统一入口。
    // 它内部 import 了 LlmModule，因此这里两者并列不会产生重复的模型实例。
    AdvancedModule,
    // 数据库访问层。标记为 @Global 后各业务模块可直接注入 PrismaService，
    // 这里 import 一次即可让 Prisma 的连接生命周期挂到应用启动/关闭流程上。
    PrismaModule,
    // 用户 + 认证：/api/auth/register、/api/auth/login、/api/auth/me。
    // 虽然 ConversationModule 也 import 了 AuthModule（为了拿 JwtAuthGuard），
    // 这里再显式声明一次是为了让「认证接口由 AppModule 直接挂载」这件事一目了然，
    // 不依赖其它模块的间接引入。
    AuthModule,
    // 会话能力（conversations / messages 两张表 + JWT 鉴权 + 模型调用）。
    // 它是「用 PostgreSQL 承载多轮对话历史」的入口，与 AdvancedModule 里
    // 基于内存的 /api/memory 并行存在，互不影响。
    ConversationModule,
    // 文档能力：上传（multer 内存存储 + MIME 白名单 + 10MB 限制）、
    // 异步解析/分块/向量化（写入 pgvector 的 document_chunks），以及列表/详情/删除。
    DocumentModule,
    // 任务事件：SSE 实时推送（/api/sse/tasks）+ 历史查询（/api/tasks/*）。
    // 它被 DocumentModule 间接引入（ChunkService 要发事件），这里显式再列一次，
    // 让「任务通知也是一等能力」这件事在根模块一目了然。
    SseModule,
    // Distributed tracing, auto-correlated logs, request/job metrics, error
    // telemetry, alarms, and more — out of the box. Sign up at https://observe.nestjs.com
    // 只有配置了 OBSERVE_APP_KEY / OBSERVE_APP_SECRET 才注册，避免占位符假接入。
    ...(observeOptions ? [ObserveModule.forRoot(observeOptions)] : []),
  ],
  controllers: [AppController],
  providers: [AppService],
})
export class AppModule {}
