import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Post,
} from '@nestjs/common';
import { OrchestratorService } from './agents/orchestrator.service.js';
import { EmbeddingService } from './embedding/embedding.service.js';
import { VectorStoreService } from './embedding/vector-store.service.js';
import { FilesystemService } from './filesystem/filesystem.service.js';
import {
  RunnableMemoryService,
  type MemoryMode,
} from './memory/runnable-memory.service.js';

/**
 * 第四章「高级能力」的统一 Controller 入口。
 *
 * 为什么把四个原本分散的 Controller 收拢到同一个文件？
 * 它们在业务上属于同一条链路（记忆 → 工具读写 → 向量检索 → 多 Agent 编排 → 统一分析），
 * 集中之后，「服务端到底暴露了哪些高级能力」一眼可见，
 * AdvancedModule 也只需要在一个地方声明 controllers，避免注册信息分散在多个模块里。
 *
 * 注意：这只是**文件层面**的收拢，路由前缀各不相同（/api/memory、/api/files、
 * /api/embedding、/api/agents、/api/advanced），因此对已有调用方完全兼容——
 * 每个类上的 @Controller 装饰器才是决定 URL 的东西，文件放在哪里不影响路由。
 */

/**
 * 记忆（多轮对话）路由。
 *
 * 与 LlmController 的无状态接口区别：这里的每个请求都携带 sessionId，
 * 服务端据此把消息写入/读取对应的会话历史，因此同样的输入在不同轮次会得到
 * 「结合上下文」的回答，而不是彼此独立的回答。
 */
@Controller('api/memory')
export class MemoryController {
  constructor(private readonly memoryService: RunnableMemoryService) {}

  /**
   * POST /api/memory/chat
   * 发送一轮对话：{ sessionId, input }，返回本轮助手回复。
   *
   * mode 可选：'trimmed'（默认，发送前按 token 裁剪历史）或 'full'（发送完整历史）。
   */
  @Post('chat')
  async chat(
    @Body() body: { sessionId: string; input: string; mode?: MemoryMode },
  ) {
    const reply = await this.memoryService.chat(
      body.sessionId,
      body.input,
      body.mode,
    );

    return { sessionId: body.sessionId, reply };
  }

  /**
   * GET /api/memory/history/:sessionId
   * 查看某个会话当前记住的全部消息（按时间顺序）。
   */
  @Get('history/:sessionId')
  async history(@Param('sessionId') sessionId: string) {
    const messages = await this.memoryService.getHistory(sessionId);

    return { sessionId, messages };
  }

  /**
   * DELETE /api/memory/history/:sessionId
   * 清除某个会话的记忆，相当于「开始一段新对话」。
   */
  @Delete('history/:sessionId')
  async clear(@Param('sessionId') sessionId: string) {
    await this.memoryService.clearSession(sessionId);

    return { sessionId, cleared: true };
  }
}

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

/**
 * 向量化 / 向量检索路由。
 *
 * 三条接口刻意拆成「向量化 → 入库 → 检索」三步，而不是合成一个大接口，
 * 目的是让每一步都可见、可验证：
 *   - /embed  ：只做文本 → 向量，用来确认模型可用、维度是多少；
 *   - /store  ：把文本写进内存向量库（会自动调用 /embed 那条链路）；
 *   - /search ：按语义查库，观察相似度排序。
 * 真实业务里通常直接调服务层，这组接口主要服务于调试与教学演示。
 */
@Controller('api/embedding')
export class EmbeddingController {
  constructor(
    private readonly embeddingService: EmbeddingService,
    private readonly vectorStoreService: VectorStoreService,
  ) {}

  /**
   * 校验请求体里的文本是不是「合法的 UTF-8」。
   *
   * 为什么需要这一步？
   * HTTP 的 JSON 请求体按规范必须是 UTF-8。但调用方（尤其是 Windows 控制台默认 GBK 代码页下
   * 的 curl，或未显式指定编码的脚本）可能把中文按 GBK 解成字节发出来，
   * 服务端再按 UTF-8 解析时，非法字节会被替换成 `U+FFFD`（�，Unicode 替换字符）。
   *
   * 关键在于：**这个替换是不可逆的**——原始字节已经丢了，事后无法还原。
   * 若不拦截，坏文本会被静默写进向量库，之后检索返回一堆乱码，很难排查来源。
   * 所以在入口处 fail fast：宁可返回 400 让调用方修正编码，也不让脏数据入库。
   *
   * 为什么要递归扫描？因为 body 的形状不统一：可能是 { text } / { query }，
   * 也可能是 { texts: string[] }。递归一遍字符串字段，比在每个 handler 里手写判断更不容易漏。
   * 注意这里刻意只递归普通对象与数组，不追求覆盖 Map/Set 等罕见结构——请求体来自 JSON，不会有它们。
   */
  private assertUtf8Body(body: unknown): void {
    if (!this.containsReplacementChar(body)) {
      return;
    }

    throw new BadRequestException(
      '请求体不是合法的 UTF-8 文本（检测到替换字符 U+FFFD）。' +
        '请确认客户端按 UTF-8 编码发送：Windows 下可先执行 chcp 65001，' +
        '或用 [Text.Encoding]::UTF8.GetBytes(...) 显式构造请求体。',
    );
  }

  /** 递归查找字符串中的替换字符 U+FFFD。 */
  private containsReplacementChar(value: unknown): boolean {
    if (typeof value === 'string') {
      return value.includes('\uFFFD');
    }

    if (Array.isArray(value)) {
      return value.some((item) => this.containsReplacementChar(item));
    }

    if (typeof value === 'object' && value !== null) {
      return Object.values(value).some((item) =>
        this.containsReplacementChar(item),
      );
    }

    return false;
  }

  /**
   * POST /api/embedding/embed
   * 接收 { text }，返回该文本的向量维度与向量本身。
   *
   * 为什么要把 dimension 单独返回？向量本身很长（384 个数字），
   * 单看数组很难判断模型是否符合预期；把维度提出来，一眼就能核对是否为 384。
   */
  @Post('embed')
  async embed(@Body() body: { text: string }) {
    this.assertUtf8Body(body);

    const vector = await this.embeddingService.embedQuery(body.text);

    return {
      text: body.text,
      dimension: vector.length,
      vector,
    };
  }

  /**
   * POST /api/embedding/store
   * 接收 { texts }，把每条文本写入内存向量库，返回本次写入条数。
   */
  @Post('store')
  async store(@Body() body: { texts: string[] }) {
    this.assertUtf8Body(body);

    const added = await this.vectorStoreService.addTexts(body.texts);

    return { added };
  }

  /**
   * POST /api/embedding/search
   * 接收 { query, k }，返回相似度最高的 k 条文档（含相似度分数与来源 metadata）。
   * k 不传时默认取 4，与 config/langchain.yaml 里的 retrieval.topK 保持一致。
   */
  @Post('search')
  async search(@Body() body: { query: string; k?: number }) {
    this.assertUtf8Body(body);

    const results = await this.vectorStoreService.search(
      body.query,
      body.k ?? 4,
    );

    return { query: body.query, results };
  }
}

/**
 * 多 Agent 协作路由。
 *
 * 与其它路由的差别：一次请求内部会触发多次模型调用（最多 5 次），
 * 调用方拿到的是整条流程的终态（已产出报告 / 需要澄清 / 转人工），
 * 而不仅仅是某一次模型调用的回答。
 */
@Controller('api/agents')
export class AgentsController {
  constructor(private readonly orchestrator: OrchestratorService) {}

  /**
   * POST /api/agents/orchestrate
   * 入参：{ input: string }，即用户的原始需求描述。
   *
   * 返回值直接是编排结果对象（mode / status / clarificationQuestions /
   * usedAgents / fallback / steps / report），不做 { result } 包裹，
   * 因为这些字段本身就是调用方做分支判断的依据，扁平结构更直观。
   */
  @Post('orchestrate')
  async orchestrate(@Body() body: { input: string }) {
    return this.orchestrator.orchestrate(body.input);
  }
}
