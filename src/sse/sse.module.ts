import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { SseController } from './sse.controller.js';
import { SseService } from './sse.service.js';
import { TaskEventController } from './task-event.controller.js';

/**
 * SseModule —— 任务事件的实时推送与历史查询模块。
 *
 * imports 的职责：
 *   - AuthModule：提供 JwtAuthGuard（@UseGuards 需要它可被解析），
 *     与 ConversationModule / DocumentModule 的用法完全一致。
 * PrismaService 无需声明：PrismaModule 是 @Global() 的。
 * ScheduleModule 也不在这里 import：定时能力应由根模块 forRoot() 一次注册，
 * 各业务模块只需用 @Cron 装饰器即可（否则会重复初始化调度器）。
 *
 * exports SseService 的原因：DocumentModule 里的 ChunkService 要注入它来发送任务事件，
 * 跨模块注入要求「提供方必须显式导出」。
 */
@Module({
  imports: [AuthModule],
  controllers: [SseController, TaskEventController],
  providers: [SseService],
  exports: [SseService],
})
export class SseModule {}
