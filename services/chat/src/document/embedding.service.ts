import { Injectable } from '@nestjs/common';
import {
  EMBEDDING_DIMENSION,
  EmbeddingService as TransformerEmbeddingService,
} from '../llm/embedding/embedding.service.js';

/**
 * 文档域向量化服务：把文本转成 384 维向量，供文档摄取与语义检索共用。
 *
 * 为什么「复用第四章」而不是自己再 new 一个 pipeline？
 * 第四章的 EmbeddingService 已经用 @xenova/transformers 加载了本地模型
 * Xenova/paraphrase-multilingual-MiniLM-L12-v2，并实现了完整链路：
 *   tokenizer 分词 → onnx 前向推理 → mean pooling（句向量）→ L2 归一化（单位向量）。
 * 如果我们在这里重新执行一次 pipeline()，就会在同一个进程里加载两份相同的模型权重——
 * 白白多占内存、且首次下载/初始化要做两遍。因此本服务通过依赖注入复用那个单例，
 * 只对外提供一个更贴合「文档模块」语义的方法名。
 *
 * 关于「mean pooling + L2 单位化」：
 * 这两步由底层 EmbeddingService.embedDocuments 完成（见其实现里的
 * `{ pooling: 'mean', normalize: true }`）：
 *   - mean pooling：把每个 token 的向量取平均，得到代表整句/整段的句向量；
 *   - normalize  ：把向量长度缩放为 1，于是「余弦相似度」等价于点积，
 *                  pgvector 的 <=> 余弦距离计算更稳定，检索排序更直观。
 * 模型输出维度固定为 384，与 EMBEDDING_DIMENSION 常量一致。
 */
@Injectable()
export class DocumentEmbeddingService {
  constructor(
    // 用别名导入：本文件也叫 EmbeddingService 的话会与第四章的类名冲突，
    // 更重要的是在 Nest 依赖注入里两者会共用同一个 token，导致解析错乱。
    private readonly transformer: TransformerEmbeddingService,
  ) {}

  /**
   * 批量把文本转成向量。
   *
   * 为什么提供批量接口而不是只提供单条？
   * 文档摄取时需要一次性嵌入几十上百个分片，批量调用能让底层只走一次
   * 模型前向推理（batch），比循环调用单条快得多；检索时传 `[query]` 即可。
   *
   * @returns 与输入等长的 384 维向量数组；空输入返回空数组，避免空批次进推理引擎。
   */
  async embedTexts(texts: string[]): Promise<number[][]> {
    if (texts.length === 0) {
      return [];
    }

    return this.transformer.embedDocuments(texts);
  }

  /** 单条文本转向量。检索入口用它把 query 变成查询向量。 */
  async embedText(text: string): Promise<number[]> {
    const [vector] = await this.embedTexts([text]);

    if (!vector) {
      throw new Error('嵌入模型未返回向量');
    }

    return vector;
  }
}

/** 文档向量的维度（384），导出给需要断言/展示维度的地方使用。 */
export const DOCUMENT_EMBEDDING_DIMENSION = EMBEDDING_DIMENSION;
