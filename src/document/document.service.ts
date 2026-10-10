import { mkdir, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import {
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import type { Document } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { ChunkService } from './chunk.service.js';
import {
  DOC_MIME,
  DOCX_MIME,
  PDF_MIME,
  TEXT_MIME_TYPES,
} from './parsers/parser.factory.js';

/**
 * 允许上传的 MIME 类型白名单。
 *
 * 为什么用「白名单」而不是「黑名单」？
 * 黑名单永远列不全（新的可执行/脚本类型层出不穷），只要漏掉一种就可能被上传恶意文件；
 * 白名单则是「默认拒绝」，只有明确认识的类型才放行，安全边界更清晰。
 *
 * 取值直接复用 parser.factory 里的 MIME 常量：上传放行的类型与解析支持的类型
 * 必须一致，共用同一批常量可以从源头避免「能上传却解析不了」的错配。
 *
 * 同时导出给 controller 的 multer fileFilter 使用，保证校验规则只有一份。
 */
export const ALLOWED_MIME_TYPES: ReadonlySet<string> = new Set<string>([
  ...TEXT_MIME_TYPES,
  PDF_MIME,
  DOCX_MIME,
  // 旧版 .doc：上传放行（MIME 白名单），但解析阶段会给出明确的不支持提示。
  DOC_MIME,
]);

/**
 * 单个文件大小上限：10MB。
 *
 * 用字节数表达（10 * 1024 * 1024）而不是写 "10mb"，
 * 是因为 multer 的 limits.fileSize 只接受 number（字节）。
 */
export const MAX_FILE_SIZE = 10 * 1024 * 1024;

/** 上传文件的根目录（相对进程工作目录，即 services/chat）。 */
const UPLOAD_ROOT = 'uploads';

/**
 * DocumentService —— 文档的「存储 + 生命周期」领域服务。
 *
 * 职责：
 *   1. 文件层：把上传的字节落到 uploads/{userId}/ 下，删除时回收物理文件；
 *   2. 数据层：documents 表记录元数据与处理状态（pending → processing → done/error）。
 *
 * 解析、分块、向量化这类「重活」已抽到 ChunkService，本服务只负责调度：
 * HTTP 请求把状态置为 processing 后立即返回 202，真正的耗时链路交给 ChunkService
 * 在后台跑完并回写状态，避免用户在上传大文件时被长时间挂住。
 */
@Injectable()
export class DocumentService {
  private readonly logger = new Logger(DocumentService.name);

  constructor(
    private readonly prisma: PrismaService,
    // 摄取链路（解析/分块/向量化/落库）由 ChunkService 承担，这里只做调度。
    private readonly chunkService: ChunkService,
  ) {}

  /**
   * 保存上传文件并写入文档元数据（status: pending）。
   *
   * 存储路径为 {@link UPLOAD_ROOT}/{userId}/{timestamp}-{name}：
   *   - 按 userId 分目录：天然做到用户间文件隔离，删除用户目录即可批量清理；
   *   - 时间戳前缀：同一用户重复上传同名文件也不会互相覆盖。
   *
   * 注意 file.buffer 的来源：controller 用的是 multer「内存存储」，
   * 文件先完整读进内存（已被 10MB 上限约束），再由这里手动落盘。
   * 这么做的好处是「校验 → 落盘 → 建记录」都在应用层可控，不会出现
   * 校验失败却已经在磁盘留下半个文件的情况。
   */
  async upload(
    userId: string,
    file: Express.Multer.File,
    filename: string,
  ): Promise<Document> {
    // 清洗文件名，防止 "../../etc/passwd" 这类路径穿越（详见 sanitizeFilename）。
    const safeName = sanitizeFilename(filename);

    // 统一用正斜杠写入数据库：路径作为「数据」时保持平台无关，
    // 真正访问磁盘时再用 path.join 交给当前操作系统去适配分隔符。
    const relativePath = [UPLOAD_ROOT, userId, `${Date.now()}-${safeName}`]
      .join('/')
      .replaceAll('\\', '/');

    const absolutePath = join(process.cwd(), relativePath);

    // recursive: true 保证 userId 目录不存在时自动创建，且重复调用不报错。
    await mkdir(dirname(absolutePath), { recursive: true });
    await writeFile(absolutePath, file.buffer);

    return this.prisma.document.create({
      data: {
        userId,
        filename: safeName,
        mimeType: file.mimetype,
        size: file.size,
        filePath: relativePath,
        storageType: 'local',
        // 刚落盘还没解析，状态先置 pending，等 process 接口触发处理。
        status: 'pending',
      },
    });
  }

  /** 列出某用户的全部文档，最近上传的排在最前。 */
  async findByUser(userId: string): Promise<Document[]> {
    return this.prisma.document.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
    });
  }

  /**
   * 读取单个文档并完成「归属校验」。
   *
   * 与 ConversationService.findById 的设计一致：把越权判断收敛在一处，
   * 让所有按 id 的操作（详情 / 处理 / 删除）都先过这里，避免漏判。
   *   - 不存在 → 404；
   *   - 存在但不属于当前用户 → 403（而不是 404，方便区分「记错 id」与「越权」）。
   */
  async findById(documentId: string, userId: string): Promise<Document> {
    const document = await this.prisma.document.findUnique({
      where: { id: documentId },
    });

    if (!document) {
      throw new NotFoundException(`文档 ${documentId} 不存在`);
    }

    if (document.userId !== userId) {
      throw new ForbiddenException('无权访问该文档');
    }

    return document;
  }

  /**
   * 删除文档：先删数据库记录，再删物理文件。
   *
   * 顺序为什么是「先库后文件」？
   * 数据库是事实来源。若先删文件后删库，一旦删库失败，列表里会留下一条
   * 「点开却没有文件」的坏记录；反过来先删库，即使文件删除失败，
   * 用户侧看到的结果也是正确的（记录已消失），残留文件可由后续清理任务兜底。
   *
   * document_chunks 无需手动删除：外键 ON DELETE CASCADE 会随文档一起清理。
   */
  async delete(documentId: string, userId: string): Promise<void> {
    const document = await this.findById(documentId, userId);

    await this.prisma.document.delete({ where: { id: documentId } });

    if (document.filePath) {
      try {
        // force: true 让「文件本来就不存在」不报错（幂等删除）。
        await rm(join(process.cwd(), document.filePath), { force: true });
      } catch (error) {
        // 物理文件删不掉不应让接口失败：数据记录已经删除，接口语义已达成。
        this.logger.warn(
          `删除文档物理文件失败（已忽略）：${document.filePath}，${describeError(error)}`,
        );
      }
    }
  }

  /**
   * 触发「解析 + 分块 + 向量化」，异步执行，调用方应立即返回 202。
   *
   * 为什么用「后台任务」而不是同步等待？
   * 解析 PDF、跑本地嵌入模型都是秒级甚至更久的操作，同步等待会让 HTTP 连接
   * 长时间占用、超时风险高。这里的做法是：
   *   1. 先把状态推进到 processing（让前端立刻看到「处理中」）；
   *   2. 用 `void` 启动 ChunkService.processDocument() 并立即返回；
   *   3. processDocument() 内部自行 try/catch，成功写 done、失败写 error，绝不向外抛。
   */
  async process(
    documentId: string,
    userId: string,
  ): Promise<{ documentId: string; status: string }> {
    const document = await this.findById(documentId, userId);

    // 幂等保护：同一文档正在处理时重复点击会跑两遍嵌入（浪费资源且可能冲突）。
    if (document.status === 'processing') {
      throw new ConflictException('文档正在处理中，请稍后再试');
    }

    await this.prisma.document.update({
      where: { id: documentId },
      data: { status: 'processing' },
    });

    // 注意不要 await：fire-and-forget，HTTP 才能立刻返回 202。
    // processDocument() 内部已处理所有异常，因此不会有「未捕获的 Promise rejection」。
    void this.chunkService.processDocument(documentId, userId);

    return { documentId, status: 'processing' };
  }
}

/**
 * 清洗上传文件名，抵御路径穿越。
 *
 * 为什么不能直接用 file.originalname？
 * 它是客户端完全可控的字符串，可能包含 `../../` 或绝对路径。
 * 若直接拼进存储路径，攻击者就能把文件写到 uploads 之外（甚至覆盖系统文件）。
 * 这里先 basename() 剥掉所有目录成分，再把文件系统敏感字符统一替换成下划线。
 */
function sanitizeFilename(filename: string): string {
  const base = basename(filename)
    .replace(/[\\/:*?"<>|]/g, '_')
    // 再剔除 \u0000-\u001f 的控制字符：文件名里混入换行/制表等不可见字符
    // 会破坏日志与存储路径，这里按码点过滤，避免在正则里直接写控制字符范围。
    .split('')
    .filter((char) => char.charCodeAt(0) >= 0x20)
    .join('')
    .trim();

  return base || 'unnamed';
}

/** 统一把未知异常转成可读字符串，避免日志里出现 [object Object]。 */
function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
