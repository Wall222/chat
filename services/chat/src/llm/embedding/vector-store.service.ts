import { Document } from '@langchain/core/documents';
import { Injectable } from '@nestjs/common';
import { MemoryVectorStore } from '@langchain/classic/vectorstores/memory';
import { EmbeddingService } from './embedding.service.js';

/**
 * 初始灌库文档：需求规范片段、验收标准片段、约束说明片段。
 *
 * 为什么一上来就预置三条？因为「向量检索」要先有库可查。
 * 空库时 search 永远返回空，无法直观感受相似度排序；预置这三条覆盖了
 * 需求分析的三种典型文本，随便查一个词都能看到「哪条更相近、分数多少」。
 *
 * source 放进 metadata：检索结果要能回溯「这段话出自哪份材料」，
 * 这是 RAG 落地的必要信息（答案可溯源），也是 metadata 的典型用途。
 */
const SEED_DOCUMENTS: ReadonlyArray<{ source: string; content: string }> = [
  {
    source: 'requirements-spec',
    content:
      '需求规范：每一条功能需求必须包含唯一编号、业务背景、功能描述、优先级（P0/P1/P2）与验收责任人。' +
      '需求描述应使用「系统应……」的主动句式，避免「尽量」「可能」「等等」等模糊表述。' +
      '凡涉及外部系统交互的需求，必须注明接口协议、数据格式与超时重试策略。',
  },
  {
    source: 'acceptance-criteria',
    content:
      '验收标准：验收标准必须可度量、可复现，推荐采用 Given-When-Then 结构描述。' +
      '每条需求至少对应一条正常路径与一条异常路径的验收用例。' +
      '性能类需求需给出量化指标，例如 P95 响应时间不超过 300ms、错误率低于 0.1%。',
  },
  {
    source: 'constraints',
    content:
      '约束说明：需求实现必须遵守团队技术栈约束（Bun + TypeScript + NestJS），' +
      '敏感配置（API Key、数据库口令）只能通过环境变量注入，严禁硬编码。' +
      '对外接口不得暴露内部实现细节，所有外部输入必须在系统边界处完成校验。',
  },
];

/** 检索结果：把 LangChain 的 Document 与相似度分数拍平成可直接 JSON 序列化的结构。 */
export interface VectorSearchResult {
  content: string;
  metadata: Record<string, unknown>;
  score: number;
}

/**
 * 「向量存储服务」：把文本存进向量库、按语义相似度检索。
 *
 * 为什么用 MemoryVectorStore？
 * 它把向量存在进程内存里（本质就是一个数组），不需要 Chroma/pgvector 等外部服务，
 * 起服务即可用——非常适合教学：把「向量检索」这条链路的每个环节都暴露出来，
 * 又不引入额外的运维复杂度。代价是**服务重启数据即丢失**。
 * 生产环境替换成持久化向量库时，接口（addDocuments / similaritySearch）是一致的，
 * 上层代码几乎不用改——这正是依赖 MemoryVectorStore 之外的抽象层带来的好处。
 *
 * 相似度是怎么算的？
 * 我们的嵌入已做归一化，所以这里用余弦相似度（等价于点积）：分数越大越相似
 * （范围约 -1 ~ 1，越大越接近）。
 */
@Injectable()
export class VectorStoreService {
  /**
   * 向量库的懒加载缓存，同样是缓存 Promise（理由见 EmbeddingService 的注释）：
   * 保证并发首次请求只创建/灌库一次，不会出现「多个各自只灌了一部分库」的实例。
   */
  private storePromise?: Promise<MemoryVectorStore>;

  constructor(private readonly embeddings: EmbeddingService) {}

  /**
   * 追加文本进向量库。
   *
   * 注意：MemoryVectorStore 是「追加」语义而不是「覆盖」——重复调用会不断往里加。
   * 所以同一个服务进程内，/store 接口被多次调用时库会持续变大（这也符合向量库的一般行为）。
   *
   * @returns 本次实际写入的条数。
   */
  async addTexts(texts: string[]): Promise<number> {
    // 逐条包装成 LangChain 的 Document：pageContent 是正文，metadata 是附加信息。
    const documents = texts.map(
      (text) => new Document({ pageContent: text }),
    );

    const store = await this.getStore();

    // addDocuments 内部会调用 embeddings.embedDocuments 把文本批量转成向量，
    // 再连同原文一起存起来——所以「向量化」这一步是向量库帮我们触发的，无需手动调。
    await store.addDocuments(documents);

    return documents.length;
  }

  /**
   * 按语义相似度检索最相近的 k 条文档。
   *
   * @param query 查询文本（同样会被嵌入成向量，再与库中向量比相似度）。
   * @param k     返回条数。
   */
  async search(query: string, k: number): Promise<VectorSearchResult[]> {
    const store = await this.getStore();

    // similaritySearchWithScore 比 similaritySearch 多带回一个相似度分数，
    // 便于我们观察「排序是否合理」，教学与调参时非常有用。
    const results = await store.similaritySearchWithScore(query, k);

    // 把 [Document, score] 元组拍平成纯 JSON 结构再返回给 HTTP 层。
    return results.map(([document, score]) => ({
      content: document.pageContent,
      metadata: document.metadata,
      score,
    }));
  }

  /** 拿到（可能正在初始化的）向量库实例。 */
  private getStore(): Promise<MemoryVectorStore> {
    this.storePromise ??= this.createStore().catch((error: unknown) => {
      // 关键：创建过程（首次会触发模型加载/下载 + 灌库）一旦失败，
      // 必须清空缓存，否则这个「失败的 Promise」会被永久复用，
      // 之后所有请求都会直接拿到同一个异常，服务等于被一次瞬时故障毒死了。
      this.storePromise = undefined;
      throw error;
    });

    return this.storePromise;
  }

  /** 创建向量库并灌入初始文档。 */
  private async createStore(): Promise<MemoryVectorStore> {
    // 把嵌入服务交给向量库：之后所有 addDocuments / search 的向量化都由它完成。
    const store = new MemoryVectorStore(this.embeddings);

    await store.addDocuments(
      SEED_DOCUMENTS.map(
        (seed) =>
          new Document({
            pageContent: seed.content,
            metadata: { source: seed.source },
          }),
      ),
    );

    return store;
  }
}
