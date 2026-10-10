import { Module } from '@nestjs/common';
import { MessageService } from './message.service.js';

/**
 * 消息模块：只负责导出 MessageService。
 *
 * 为什么单独成模块，而不是直接塞进 ConversationModule？
 * 「会话」与「消息」是两个不同粒度的聚合：会话是容器，消息是内容。
 * 现在只有 ConversationModule 用它，但后续文档问答、任务事件回放等场景
 * 都会需要按会话读消息——独立成模块后，谁需要就在 imports 里加一行，
 * 不必把一个只有 1 个 provider 的模块硬绑在会话业务上。
 *
 * PrismaService 不需要在这里 import：PrismaModule 标了 @Global()，
 * 全局模块的 providers 对所有模块可见。
 */
@Module({
  providers: [MessageService],
  exports: [MessageService],
})
export class MessageModule {}
