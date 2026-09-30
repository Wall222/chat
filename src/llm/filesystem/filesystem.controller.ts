import { Body, Controller, Post } from '@nestjs/common';
import { FilesystemService } from './filesystem.service.js';

/**
 * 文件系统 / 业务查询路由。
 *
 * 只有一条接口，但每次请求内部可能包含多次「模型 ↔ 工具」往返：
 * 模型自己决定要不要查需求单、要不要读规范、要不要落盘报告。
 * 调用方不需要了解这些步骤，只拿到最终答案与被执行的工具清单。
 */
@Controller('api/files')
export class FilesystemController {
  constructor(private readonly filesystemService: FilesystemService) {}

  /**
   * POST /api/files/chat
   * 接收 { input }，模型可按需调用工具读写 workspace 下的文件。
   */
  @Post('chat')
  async chat(@Body() body: { input: string }) {
    return this.filesystemService.chat(body.input);
  }
}
