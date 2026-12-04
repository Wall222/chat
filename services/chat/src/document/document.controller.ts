import {
  BadRequestException,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { memoryStorage } from 'multer';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { JwtAuthGuard } from '../auth/jwt-auth.guard.js';
import {
  ALLOWED_MIME_TYPES,
  DocumentService,
  MAX_FILE_SIZE,
} from './document.service.js';

/**
 * 文档路由：上传、列表、详情、删除，以及触发「解析 + 向量化」。
 *
 * 与 ConversationController 相同的约定：
 *   - 类上挂 @UseGuards(JwtAuthGuard)，整类共享认证，新增接口不会漏加守卫；
 *   - userId 一律来自 @CurrentUser()（即 JWT），绝不接受客户端传参，
 *     这样「能看/能删哪些文档」完全由服务端决定，客户端无法通过改参数越权。
 */
@Controller('api/documents')
@UseGuards(JwtAuthGuard)
export class DocumentController {
  constructor(private readonly documentService: DocumentService) {}

  /**
   * POST /api/documents/upload
   * multipart/form-data 上传，表单字段名固定为 `file`。
   *
   * FileInterceptor 的三个关键配置：
   *   - storage: memoryStorage() —— 文件读进 file.buffer 而不是直接落盘。
   *     好处是「校验/限额失败时磁盘上不会留下垃圾文件」，落盘时机由 service 掌控；
   *     代价是受 10MB 上限约束、大文件占内存（对本项目完全可接受）。
   *   - limits.fileSize —— 超过 10MB 时 multer 直接中断并报错（413/400），
   *     这是第一道防线，不必等文件全部收完才发现超标。
   *   - fileFilter —— 用 MIME 白名单在「写入 buffer 之前」拦截非法类型，
   *     拒绝时抛 BadRequestException，由 Nest 转成 400 响应。
   */
  @Post('upload')
  @UseInterceptors(
    FileInterceptor('file', {
      storage: memoryStorage(),
      limits: { fileSize: MAX_FILE_SIZE },
      fileFilter: (_request, file, callback) => {
        if (ALLOWED_MIME_TYPES.has(file.mimetype)) {
          callback(null, true);
          return;
        }

        callback(
          new BadRequestException(`不支持的文件类型：${file.mimetype}`),
          false,
        );
      },
    }),
  )
  async upload(
    @CurrentUser() userId: string,
    // @UploadedFile() 取出 multer 解析后的文件；字段缺失时 Nest 不会自动报错，
    // 所以这里保留 undefined 并在下面显式校验，给出更明确的提示。
    @UploadedFile() file: Express.Multer.File | undefined,
  ) {
    if (!file) {
      throw new BadRequestException('缺少上传文件（表单字段名应为 file）');
    }

    return this.documentService.upload(userId, file, file.originalname);
  }

  /**
   * POST /api/documents/:id/process
   * 触发解析 + 分块 + 向量化。
   *
   * 返回 202 Accepted 而非 200：语义上「请求已受理，处理在后台进行，尚未完成」。
   * 客户端随后可通过 GET /api/documents/:id 轮询 status（processing → done/error）。
   */
  @Post(':id/process')
  @HttpCode(HttpStatus.ACCEPTED)
  async process(
    @CurrentUser() userId: string,
    @Param('id') documentId: string,
  ) {
    return this.documentService.process(documentId, userId);
  }

  /** GET /api/documents —— 当前用户的文档列表。 */
  @Get()
  async list(@CurrentUser() userId: string) {
    return this.documentService.findByUser(userId);
  }

  /** GET /api/documents/:id —— 单个文档详情（服务层完成归属校验）。 */
  @Get(':id')
  async detail(
    @CurrentUser() userId: string,
    @Param('id') documentId: string,
  ) {
    return this.documentService.findById(documentId, userId);
  }

  /**
   * DELETE /api/documents/:id
   * 删除文档记录及其物理文件（分片由外键级联清理）。
   */
  @Delete(':id')
  async remove(
    @CurrentUser() userId: string,
    @Param('id') documentId: string,
  ) {
    await this.documentService.delete(documentId, userId);

    return { documentId, deleted: true };
  }
}
