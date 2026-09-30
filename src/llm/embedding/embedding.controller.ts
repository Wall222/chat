import { Body, Controller, Post } from '@nestjs/common';
import { EmbeddingService } from './embedding.service.js';
import { VectorStoreService } from './vector-store.service.js';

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
   * POST /api/embedding/embed
   * 接收 { text }，返回该文本的向量维度与向量本身。
   *
   * 为什么要把 dimension 单独返回？向量本身很长（384 个数字），
   * 单看数组很难判断模型是否符合预期；把维度提出来，一眼就能核对是否为 384。
   */
  @Post('embed')
  async embed(@Body() body: { text: string }) {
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
    const results = await this.vectorStoreService.search(
      body.query,
      body.k ?? 4,
    );

    return { query: body.query, results };
  }
}
