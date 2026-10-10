import { Embeddings } from '@langchain/core/embeddings';
import { Injectable, Logger } from '@nestjs/common';
import {
  env,
  pipeline,
  type FeatureExtractionPipeline,
} from '@xenova/transformers';

/**
 * 本地嵌入模型标识符。
 *
 * 为什么选 paraphrase-multilingual-MiniLM-L12-v2？
 *   - multilingual：支持中文等多语言，需求文本多是中文，纯英文模型（all-MiniLM）效果会打折；
 *   - MiniLM-L12：体积小（量化后约 30MB 级）、推理快，适合教学与本地跑；
 *   - paraphrase：面向「句子相似度 / 语义检索」训练，正好对应向量检索的场景。
 * 注意这里写的是 HuggingFace 的仓库名：@xenova/transformers 首次运行会按此名下载权重，
 * 之后缓存到 node_modules 下的 .cache 目录（已被 git 忽略），不再重复下载。
 */
export const EMBEDDING_MODEL = 'Xenova/paraphrase-multilingual-MiniLM-L12-v2';

/**
 * 模型权重的下载源（默认 HuggingFace 官方是 https://huggingface.co/）。
 *
 * 为什么换掉默认源？
 * 权重托管在 HuggingFace 上，国内网络直连时常超时或直接 ConnectionRefused，
 * 表现为调用 /api/embedding/* 时 500。hf-mirror.com 是完整镜像，
 * 目录结构与官网一致，因此只需替换主机名，remotePathTemplate 保持默认即可。
 *
 * 为什么用「环境变量优先、镜像兜底」的写法？
 * 下载源属于环境相关配置而非业务逻辑：换机器/换网络时不该改代码。
 * 需要切回官方源或换成自建镜像时，设置 HF_ENDPOINT 即可覆盖。
 */
const HF_HOST = process.env.HF_ENDPOINT ?? 'https://hf-mirror.com/';

/**
 * 句向量维度。本模型输出 384 维——这是模型结构决定的常量，写出来是为了让调用方
 * （例如 controller 返回 dimension）不需要真的跑一次推理就能知道维度。
 */
export const EMBEDDING_DIMENSION = 384;

/**
 * 本地「嵌入服务」：把文本转成向量（embedding）。
 *
 * 为什么让它继承 LangChain 的 Embeddings 抽象类，而不是随手写两个普通方法？
 * 因为 LangChain 生态里所有「需要嵌入的地方」（向量库、Retriever、各种 Index）都只认
 * Embeddings 这个接口。只要实现了 embedDocuments / embedQuery 这两个抽象方法，
 * 我们的本地模型就能无缝塞进 MemoryVectorStore 等组件——这就是「面向接口编程」的价值：
 * 上层组件不关心向量到底是 OpenAI 算的还是本地 onnx 算的。
 *
 * 数据流向：
 *   文本 string → tokenizer（分词成 id）→ onnx 模型（前向推理）→ 逐 token 向量
 *   → pooling（池化成一个句向量）→ normalize（归一化）→ number[]
 *
 * 为什么 embedQuery 和 embedDocuments 要分开？
 *   - embedDocuments：批量、文档入库时用，一次多条效率高；
 *   - embedQuery：单条、检索时用，语义上「查询」的嵌入方式可能和文档不同。
 * 本模型（对称模型）两者处理方式一致，所以 query 直接复用 documents 的实现即可。
 */
@Injectable()
export class EmbeddingService extends Embeddings {
  private readonly logger = new Logger(EmbeddingService.name);

  /**
   * 推理管道（pipeline）的懒加载缓存，存的是 Promise 而非实例本身。
   *
   * 为什么缓存 Promise 而不是等加载完再存实例？并发调用时的经典问题：
   * 若先判断 `if (!this.extractor)` 再 await 加载，两个并发请求会同时通过判断、
   * 各自加载一遍模型（下载/初始化两次）。缓存 Promise 后，第二个调用直接复用
   * 第一个调用的「同一个加载过程」，天然做到「只加载一次」。
   *
   * 为什么懒加载？模型加载（含首次下载）耗时且占内存，放在构造函数里会拖慢
   * NestJS 的启动；等到真正请求嵌入时再加载，接口能更快起来。
   */
  private extractorPromise?: Promise<FeatureExtractionPipeline>;

  /**
   * 这里刻意写成**无参**构造函数，而不是 `constructor(params: EmbeddingsParams = {})`。
   *
   * 为什么？因为 NestJS 靠「编译后留在类上的 design:paramtypes 元数据」来决定要注入什么。
   * EmbeddingsParams 是**接口（纯类型）**，运行时不存在，TS 只能把它擦除成 Object，
   * 于是元数据变成 `[Object]`，Nest 便误以为「这个服务需要注入一个叫 Object 的依赖」，
   * 启动时报 UnknownDependenciesException。写成无参后 paramtypes 为空，Nest 不再尝试解析。
   *
   * 代价是不能从外部传 EmbeddingsParams；本项目不需要配置它，所以显式传空对象给父类即可。
   */
  constructor() {
    // 父类 Embeddings 需要一个 EmbeddingsParams（并发上限、重试、回调等）；
    // 这里不特殊配置，用默认值即可，但必须显式调用 super。
    super({});
  }

  /**
   * 批量把文档转成向量。入库（addDocuments）时由向量库内部调用。
   */
  async embedDocuments(documents: string[]): Promise<number[][]> {
    // 空数组直接返回：避免把空批次送进 pipeline（推理引擎对空输入的处理不一致）。
    if (documents.length === 0) {
      return [];
    }

    const extractor = await this.getExtractor();

    // pooling: 'mean'  —— 模型给的是「每个 token 一个向量」，需要把整句的 token 向量
    //                      取平均，才能得到一个代表整句的**句向量**。
    // normalize: true  —— 把向量长度归一化为 1。归一化后「余弦相似度」就等于「点积」，
    //                      向量库算相似度更快、更稳定。
    const output = await extractor(documents, {
      pooling: 'mean',
      normalize: true,
    });

    // output 是一个形状为 [文档数, 384] 的张量；tolist() 把它摊平成嵌套数组 number[][]。
    return output.tolist() as number[][];
  }

  /**
   * 单条文本转向量。检索（similaritySearch）时由向量库内部调用。
   */
  async embedQuery(document: string): Promise<number[]> {
    // 复用批量实现：本模型对「查询」与「文档」的处理完全对称，
    // 没必要写两套推理逻辑（若换成非对称模型，这里才需要区分）。
    const [vector] = await this.embedDocuments([document]);

    if (!vector) {
      // 理论上不会发生：只要模型正常返回，[1] 条输入必有 1 条输出。
      // 这个兜底只为满足 strict 模式下「向量可能为 undefined」的类型要求。
      throw new Error('嵌入模型未返回向量');
    }

    return vector;
  }

  /** 拿到（可能正在加载的）推理管道。 */
  private getExtractor(): Promise<FeatureExtractionPipeline> {
    this.extractorPromise ??= this.loadExtractor().catch((error: unknown) => {
      // 与 VectorStoreService 同理：加载失败（例如首次下载时网络抖动）后必须清空缓存，
      // 否则这个「已经 rejected 的 Promise」会被后续所有请求复用，
      // 等于把一次瞬时故障变成永久故障，只能重启进程才能恢复。
      this.extractorPromise = undefined;
      throw error;
    });

    return this.extractorPromise;
  }

  /** 真正加载模型：pipeline 会根据任务类型装配 tokenizer + onnx 模型。 */
  private async loadExtractor(): Promise<FeatureExtractionPipeline> {
    // env 是 @xenova/transformers 暴露的全局配置单例，必须在 pipeline() 之前赋值：
    // pipeline 内部会立刻用 remoteHost + remotePathTemplate 拼出下载地址并开始拉取。
    env.remoteHost = HF_HOST;

    this.logger.log(
      `首次加载本地嵌入模型 ${EMBEDDING_MODEL}（来源 ${HF_HOST}，首次需下载权重，请稍候）`,
    );

    const extractor = await pipeline('feature-extraction', EMBEDDING_MODEL);

    this.logger.log(`嵌入模型加载完成：${EMBEDDING_MODEL}`);
    return extractor;
  }
}
