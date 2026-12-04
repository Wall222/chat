# 第三部分：RAG，从文档入库到混合检索与重排

> 核对日期：2026-11-03。本文以当前源码为准；混合检索设计、进阶方案与真实已接入能力分别标注。
> 配套：[第一部分：LangChain 与 LangGraph](./langchain-langgraph-guide.md) · [第二部分：记忆系统](./memory-system-guide.md)。
> 学习目标：能完整解释一份文档怎样变成答案依据，以及怎样验证检索质量。

## 1. RAG 到底是什么

RAG 是 Retrieval-Augmented Generation，即检索增强生成：

```text
用户问题 -> 从外部资料找证据 -> 将证据交给模型 -> 生成回答
```

它不是重新训练模型，而是在推理时提供资料。模型参数可以不变，知识库则能独立更新。

| 方式     | 信息主要放在哪里             | 更适合解决                       |
| -------- | ---------------------------- | -------------------------------- |
| 直接提示 | 当前请求上下文               | 少量且已经明确的资料             |
| RAG      | 外部文档或数据库，查询时读取 | 私有知识、动态资料、可追溯依据   |
| 微调     | 模型参数                     | 稳定的行为、表达风格或任务适配   |
| 工具查询 | 数据库或外部系统             | 库存、订单、权限等实时结构化事实 |

这些方式可以组合。订单余额应优先查权威业务接口，不必先转成文档向量

**RAG 不要求一定使用向量数据库，也不要求一定使用 LangChain。** 关键词搜索、SQL、图查询等都可以提供资料。项目用的是本地 embedding + PostgreSQL/pgvector + 模型生成。

## 2. 当前项目有哪几套检索能力

| 方案                      | 数据与入口                               | 当前状态                                          |
| ------------------------- | ---------------------------------------- | ------------------------------------------------- |
| 内存向量检索              | `VectorStoreService`、`/api/embedding/*` | 独立教学能力，有预置规范片段，重启丢失追加数据    |
| 用户文档检索              | `document/*`、`/api/search`              | 主业务已接入，PostgreSQL 保存分片，按 userId 过滤 |
| RAG Tool                  | `rag/agent/rag-tool.ts`                  | 工具封装与 mock 测试；真实 ragAsk 由依赖注入提供  |
| 多专家 RAG 接入示例       | `experts-integration.example.ts`         | 示例明确未修改主图                                |
| 多路召回 + RRF + 本地重排 | 2026-10-27 设计文档                      | 待审核设计，不代表已有服务或效果结果              |

特别注意：当前主业务是 **先固定检索，再把资料交给 Agent**，不是已经由 Agent 动态决定何时调用用户文档检索。

## 3. 源码地图

| 文件                                                                                          | 负责的阶段                             |
| --------------------------------------------------------------------------------------------- | -------------------------------------- |
| [document.controller.ts](../services/chat/src/document/document.controller.ts)                | 上传、列表、处理、删除的 HTTP 入口     |
| [document.service.ts](../services/chat/src/document/document.service.ts)                      | 文件存储、归属校验、调度后台处理       |
| [parser.factory.ts](../services/chat/src/document/parsers/parser.factory.ts)                  | 根据 MIME 选择文本、PDF、DOCX 解析器   |
| [chunk.service.ts](../services/chat/src/document/chunk.service.ts)                            | 切分、向量化、事务写入分片与状态       |
| [llm/embedding/embedding.service.ts](../services/chat/src/llm/embedding/embedding.service.ts) | 本地模型加载、池化、归一化             |
| [document/embedding.service.ts](../services/chat/src/document/embedding.service.ts)           | 文档域适配，复用本地 embedding 实例    |
| [vector.util.ts](../services/chat/src/document/vector.util.ts)                                | 把 number[] 转成 pgvector 字面量       |
| [search.service.ts](../services/chat/src/document/search.service.ts)                          | 查询向量、用户过滤、距离排序、TopK     |
| [advanced-analysis.service.ts](../services/chat/src/llm/advanced-analysis.service.ts)         | 固定 Top3 检索、资料格式化、交给编排层 |
| [vector-store.service.ts](../services/chat/src/llm/embedding/vector-store.service.ts)         | LangChain MemoryVectorStore 独立示例   |
| [rag-tool.ts](../services/chat/rag/agent/rag-tool.ts)                                         | 检索问答工具的参数与预算封装           |
| [混合检索设计](./superpowers/specs/2026-10-27-local-hybrid-rag-design.md)                     | 后续多路召回与本地 reranker 的推荐方案 |

## 4. 两条数据流：入库与查询

### 4.1 入库不等于问答

```text
上传文件
  -> 保存原文件与 Document 元数据，状态 pending
  -> 显式触发 process，状态 processing
  -> 按类型抽取文本
  -> RecursiveCharacterTextSplitter 切片
  -> 本地 embedding 模型把分片变成向量
  -> 事务：删旧分片、写新分片、更新 done 与 chunkCount
  -> 保存任务事件并尝试 SSE 通知
```

上传接口和处理接口是分开的。上传成功不代表已经存在可检索向量。

### 4.2 查询时不必重算全部文档向量

```text
本轮问题 + 已认证 userId
  -> 只对问题生成查询向量
  -> 与数据库已有分片向量计算距离
  -> 过滤当前用户，排序，取 TopK
  -> 返回片段正文和相似度
  -> 拼入模型输入
  -> 生成回答
```

摄取阶段算文档向量，查询阶段算问题向量。两侧必须使用兼容的向量空间。

## 5. 文档解析：质量问题经常从这里开始

当前支持纯文本、Markdown、PDF 和 DOCX。旧版 `.doc` 在上传白名单中，但解析器明确报“不支持，请另存为 .docx”。

PDF 解析使用文本提取，不是 OCR。扫描件如果只有图片，没有文本层，不能假设能抽取出正文。表格、分栏、页眉页脚也可能在提取时丢失结构。

排查顺序应是：

```text
文件里有证据吗？
  -> 抽出的文本里有吗？
  -> 分片里保留了吗？
  -> 候选里召回了吗？
  -> 排名进入最终上下文了吗？
  -> 模型正确使用了吗？
```

解析错误时，换更大的生成模型往往不能解决。

### 后台执行的工程边界

`DocumentService.process()` 用 `void this.chunkService.processDocument(...)` 发起后台 Promise，并立即返回 202。

这避免长时间占住 HTTP，但不是持久任务队列。服务崩溃或重启后，未完成任务不会因为调用了 `void` 自动继续。

后续可考虑持久队列、worker、任务重试、原子领取任务和过期 processing 恢复。当前“先读状态再写 processing”的保护，也不应被理解为多实例并发下严格的互斥锁。

## 6. 分块：500/50 代表什么

项目参数：

```ts
// 采用字符长度尺度，不是模型 tokenizer 的 token 数。
const splitter = new RecursiveCharacterTextSplitter({
  chunkSize: 500,
  chunkOverlap: 50,
});
```

`RecursiveCharacterTextSplitter` 按段落、换行、空格等分隔层次尝试切分。500 是目标字符尺度，50 是重叠配置；自然边界会影响实际分块，不要假定每块都严格 500 字、相邻恰好重复 50 字。

为什么有重叠：

```text
原文：导出数据时必须脱敏。只有具有审计权限的用户才能查看完整记录。

切分不当：
块 A：导出数据时必须……
块 B：……脱敏。只有具有……
```

适量 overlap 可以减少边界语义丢失，但也增加存储、embedding 计算和重复检索结果。

| 分块过小               | 分块过大                 |
| ---------------------- | ------------------------ |
| 容易缺少条件和上下文   | 容易混合多个主题         |
| 单块相关性更集中       | 证据可能被无关内容稀释   |
| 需要更多块拼出完整答案 | 占用更多上下文与重排预算 |

扩展策略：

- 按标题或段落结构分块，保留所属章节。
- 对表格保留表头、单位与行列含义。
- 父子分块：小块负责召回，较大的父块提供上下文。
- 邻接块扩展：命中后有界读取前后片段。
- 按 tokenizer 控制长度，防止 embedding 或 reranker 截断证据。

这些策略不一定越复杂越好，应在固定语料上比较。

## 7. Embedding：文字怎样变成可比较的向量

### 7.1 当前本地模型链路

模型标识：`Xenova/paraphrase-multilingual-MiniLM-L12-v2`，输出 384 维。

```text
文本
  -> tokenizer：转 token ID
  -> ONNX 模型：产生 token 表示
  -> mean pooling：形成句段向量
  -> L2 normalize：缩放到单位长度
  -> number[384]
```

实现通过 `@xenova/transformers` 的 `pipeline('feature-extraction', ...)` 加载，传入 `{ pooling: 'mean', normalize: true }`。

这里不是调用 DeepSeek 生成向量。DeepSeek 是回答模型，本地 MiniLM 是 embedding 模型，二者职责不同。

### 7.2 为什么要缓存 Promise

首次加载模型可能涉及下载与初始化。若两个请求同时进入，缓存正在进行的 Promise，可让它们等待同一次加载，而非各加载一份模型。

加载失败后代码清空这个 Promise 缓存，使后续调用有机会重新尝试，不把一次下载故障永久缓存下来。

本地推理不等于完全离线：首次加载可能下载模型；当前默认下载端点由 `HF_ENDPOINT` 或镜像兜底决定。

### 7.3 向量空间为什么必须一致

“都是 384 维”不意味着可以混用。两个不同模型的第 1 维没有天然相同语义。

以下变化可能要求重建文档向量或显式做索引版本切换：

- 更换 embedding 模型或 revision。
- 改变 query/document 前缀或指令。
- 改变池化和归一化方式。
- 改变文本清洗或分块策略。

对称 embedding 模型可对 query 和 document 使用同一编码流程；有些检索模型需要不同前缀。项目当前 `embedQuery` 复用 `embedDocuments`，不能推广成所有模型都应如此。

长文本还可能被模型 tokenizer 截断。500 字符不保证低于某个模型的 token 上限，应实际检查关键证据是否仍进入编码输入。

## 8. pgvector 检索：存储层与查询层

### 8.1 数据分别放在哪里

```text
documents：文件名、userId、状态、存储路径
document_chunks：正文、chunkIndex、documentId、embedding
```

Prisma Schema 中 embedding 使用 `Unsupported("vector")`。Prisma 不把它当普通字段完整处理，因此项目用参数化原生 SQL 写入和查询。

`toVectorLiteral([0.1, 0.2])` 产生 `"[0.1,0.2]"`，作为 SQL 参数传入，再用 `::vector` 转换。

这里的安全重点是 **值参数化**，不是拼接出 SQL 字符串。类型转换语法与不可信输入必须分开。

### 8.2 余弦相似度推导

设查询向量为 q，文档向量为 d：

```text
cosine_similarity(q, d)
  = dot(q, d) / (norm(q) * norm(d))

cosine_distance(q, d)
  = 1 - cosine_similarity(q, d)
```

若都归一化为单位向量，分母等于 1，相似度等于点积。

pgvector 的 `<=>` 表示余弦距离，因此：

```text
ORDER BY embedding <=> queryVector ASC
返回 score = 1 - distance
```

分数越大表示向量越相似。理论相似度范围为 -1 到 1，但具体分布取决于模型与语料。

**0.8 相似度不代表 80% 正确概率，也不代表这段话一定支持答案。** 同主题但相反的陈述也可能很接近。

### 8.3 当前 SQL 的实际含义

简化为与项目一致的查询形状，`$1`、`$2`、`$3` 为说明用占位参数：

```sql
-- 先约束数据归属，再在用户可见分片里按距离选择结果。
SELECT dc."content",
       1 - (dc."embedding" <=> $1::vector) AS score
FROM "document_chunks" AS dc
JOIN "documents" AS d ON d."id" = dc."documentId"
WHERE d."userId" = $2
ORDER BY dc."embedding" <=> $1::vector
LIMIT $3;
```

userId 来自 JWT，而不是由模型或请求体自由指定。

当前查询没有 `documents.status = 'done'` 条件；混合设计提出增加该过滤，但还不能写成已实现。重新处理时旧分片在事务替换前仍存在，这种可见性策略应单独决定。

源码 Schema 中的 documentId 普通索引，不等于 HNSW/IVFFlat 向量索引。安装 pgvector 也不会自动建立 ANN 索引；实际执行计划还要检查部署数据库。

### 8.4 TopK 为什么有多个数值

| 入口                               | 当前默认/限制                     |
| ---------------------------------- | --------------------------------- |
| `SearchService.similaritySearch()` | 默认 5，归一化为 1..50 的整数     |
| `AdvancedAnalysisService` 会话检索 | 显式固定 3                        |
| `/api/embedding/search` 内存示例   | k 不传时为 4                      |
| `rag_ask` 独立工具                 | 默认 4，上限 20                   |
| YAML 的 `retrieval.topK`           | 当前写 4，但不控制主业务固定 Top3 |

当前 YAML 的 `retrieval.enabled` 为 false，也不意味着会话路径不会检索。主业务代码仍直接调用 SearchService。

这些数值属于不同入口，不应该合称“项目 RAG 默认 TopK 是 4”。

## 9. 检索结果怎样变成模型依据

`AdvancedAnalysisService` 用 **本轮原始 input** 检索，而不是用整段历史检索：

```ts
// userId 来自上游已认证上下文；主业务固定取三个片段。
const documents = await search.similaritySearch(input, userId, 3);

// 历史供生成使用，但这一步没有把历史自动改写成检索问题。
const analysisInput = buildAnalysisInput(historyMessages, input);
const result = await orchestrator.orchestrate(
  analysisInput,
  buildRetrievedContext(documents),
);
```

问题：“刚才那个方案的权限要求呢？”

历史可能包含具体系统名称，但当前检索只看这句追问，因此可能召回不准。这就是 **会话上下文足够，不等于检索 query 足够明确**。

目前结果只包含 `content` 与 `score`。格式化后带片段序号和相似度，交给编排层；编排层说明参考资料仅用于补充，冲突时需求优先。

当前缺少稳定的 chunkId、documentId、文件名和页码返回，因此“片段 1”只是本轮编号，不是完整可追溯引用。

相似度可以作为诊断信息，但不应充当事实可信度。现有格式把分数放进提示词，不代表模型能正确据此校准置信度。

### 隐私边界

embedding 与数据库检索在本地，不代表回答生成也在本地。参考片段可能随生成请求发送给配置的 DeepSeek 服务。

本地 reranker 的规划同样不会自动改变这个事实。是否允许把私有文档交给外部模型，需要独立的数据治理决策。

## 10. 扩展知识：多路召回为什么有价值

只用向量召回容易漏掉：

- 精确编号，如 `REQ-20240415-002`。
- 少见的产品代号、错误码。
- 措辞相似但数字、否定条件不同的条款。

不同路线擅长不同问题：

| 路线         | 擅长                   | 局限                         |
| ------------ | ---------------------- | ---------------------------- |
| 稠密向量     | 同义表达、语义改写     | 精确编号和细微约束可能不稳定 |
| 词法检索     | 术语、字面匹配         | 同义表达可能没有词面重叠     |
| 完整编号匹配 | 特定需求、工单、错误码 | 无编号问题无法使用           |

项目 [混合检索设计](./superpowers/specs/2026-10-27-local-hybrid-rag-design.md) 推荐：

```text
向量 Top20 ----+
词法 Top20 ----+-> chunkId 去重与 RRF -> 候选池约 30
编号 Top10 ----+                            |
                                           v
                              本地 cross-encoder 重排
                                           |
                                           v
                                最终 TopK + 上下文预算
```

这些是初始实验参数，不是已验证的最优值或已上线配置。

所有召回路线必须独立应用 userId 过滤。不能先跨用户召回，再到应用层过滤，因为那会扩大泄露面，也可能让合法结果被无权数据挤出 TopK。

### 中文词法检索不等于直接使用英文分词器

设计建议先用一致的中文分词规则，再把分词文本交给 PostgreSQL `to_tsvector('simple', ...)`。

入库和查询必须采用相同规范化、词典与编号提取版本。分词版本改变时应考虑回填索引，而不一定要重新生成 embedding。

设计中的 `ts_rank_cd` 是 PostgreSQL 全文检索排序，**不应称为 BM25**。BM25 是另一类基于词频、逆文档频率和长度归一化的评分方法。

### 两种“Hybrid”别混淆

“混合检索”通常指向量与词法等多路召回；官方资料中的“Hybrid RAG 架构”还可能指固定检索与 Agent 决策、验证步骤的组合。它们不是同一个维度。

## 11. 扩展知识：RRF 如何融合不同分数

不能直接相加向量相似度和词法分数，因为尺度与含义不同。

RRF，即 Reciprocal Rank Fusion，使用排名而不是原始分数：

```text
RRF(d) = sum over retrievers [1 / (c + rank_i(d))]
```

rank 从 1 开始，缺席某路则该路贡献 0。c 为平滑常数，设计建议起步取 60。

假设：

```text
向量排名：A 第 1，B 第 2
词法排名：B 第 1，C 第 2

A = 1/61              ≈ 0.01639
B = 1/62 + 1/61       ≈ 0.03252
C = 1/62              ≈ 0.01613
```

B 因为在两路都有好名次，融合后排到前面。

工程注意：

- 同一路先按 chunkId 去重，否则重复结果会被重复计分。
- 跨路线相同分片累加贡献，而不是重复放入上下文。
- 同分采用稳定 ID 排序，方便测试和复现。
- RRF 分数不是概率，也不是重排分数。
- 相邻重叠块可能内容近似但 chunkId 不同，必要时还要做内容多样性处理。

RRF 解决“怎样合并多路候选”，不解决“候选是否真正能回答问题”。

## 12. 扩展知识：Reranker 为什么放在召回后

### 12.1 Bi-encoder 与 Cross-encoder

```text
Bi-encoder：
问题 -> 向量 q
文档 -> 向量 d，可提前计算
相似度(q, d) -> 粗筛候选

Cross-encoder：
[问题, 某个候选正文] -> 模型联合处理 -> 相关性分数
```

向量检索可复用预先计算的文档向量，适合从很多文档中快速找候选。Cross-encoder 每次针对问题与候选成对计算，通常更适合精排，但更耗算力。

所以典型流程是“较大范围召回 -> 小候选池精排”，而不是给知识库所有分片逐一运行 reranker。

**重排不能找回从未进入候选池的证据。** 候选召回率为零时，换更强 reranker 也无济于事。

### 12.2 本项目的本地重排设计

设计推荐新增独立的 `services/reranker/`，使用 Python、FastAPI、PyTorch/Transformers，首个待验证模型为 `BAAI/bge-reranker-v2-m3`。

它不是 Bun workspace 包，NestJS 通过 HTTP 调用。本文没有创建该服务、下载模型或验证 GPU。

模型角色要分清：

| 模型      | 输入               | 输出       |
| --------- | ------------------ | ---------- |
| Embedding | 单段文本           | 向量       |
| Reranker  | 问题 + 候选正文    | 相关性分数 |
| 生成模型  | 指令 + 问题 + 证据 | 答案       |

### 12.3 重排的可靠性不只在模型

重排适配层还需要：

- 校验返回索引完整、唯一且未越界。
- 校验 score 是有限数值，不接收 NaN 或 Infinity。
- 根据索引映射原始数据库片段，不用服务返回的正文替换证据。
- 对 query、候选数量、候选长度、排队和并发设上限。
- 对未就绪、超时、过载、OOM 明确降级。
- 固定模型 revision、tokenizer 和截断策略以便复现。

降级时应整体回退到 RRF 排序，不把一半候选的 rerank 分数与另一半的 RRF 分数混排。

分数经 sigmoid 映射到 0..1 也不自动等于经过校准的“答案正确概率”。

### 12.4 预算与截断

设计建议对成对输入设置 token 上限。长 query 会挤占正文空间，正文尾部证据也可能被截断。

不能只测短片段；应加入“正确条件位于片段末尾”的样例，并记录实际 tokenizer 截断比例。显存消耗也取决于候选长度、batch 和并发，不只取决于模型权重大小。

## 13. 扩展知识：更完整的 RAG 能力

### 13.1 查询改写

把“它的权限要求呢？”结合历史改写成“用户中心登录改造 REQ-20240415-002 的权限要求是什么？”

改写有成本，也可能引入用户没说过的条件。应保留原问题，用明确的历史事实消解指代，不凭空补充。

多查询扩展、问题分解、HyDE 等也可增加候选覆盖，但会增加检索调用。HyDE 生成的假设答案只能用于检索，不是真实证据。

这些不在当前混合设计首期范围内。

### 13.2 MMR 与上下文去重

MMR 在相关性和多样性之间做权衡，减少最终列表都是相邻重复片段的情况。

它与 reranker 不同：reranker 主要判断 query-document 相关性；多样性策略还考虑已选文档之间的重复。

### 13.3 引用、拒答与证据核验

完整引用至少需要稳定来源标识；更深入时还需页码、章节、版本或原文位置。

答案中的结论应能关联到具体证据。返回 citations 数组，并不能证明这些引用真的支持答案。

无证据时可以澄清、拒答或明确区分通用建议与知识库事实。阈值必须按模型、语料和任务校准，不应随意规定“score < 0.7 一律拒答”。

### 13.4 Agentic RAG

将检索作为工具，Agent 可以决定是否检索、如何改写、是否需要第二次检索：

```text
模型判断 -> 检索工具 -> 阅读证据 -> 继续检索或回答
```

项目 [rag-tool.ts](../services/chat/rag/agent/rag-tool.ts) 演示了：

```text
解析 topK -> 预算裁决 -> 调用注入的 ragAsk -> 返回答案和引用
```

它没有自行实现完整的真实 ragAsk，也没有内建 userId 归属查询。未来接入时应由已认证的业务上下文绑定 userId，不能让模型自由指定租户身份。

同样，预算回调接口不等于已经有全局费用账本。并发调用还需要原子预算预留与结算。

### 13.5 索引与文档生命周期

生产知识库需要考虑重复上传、删除同步、版本更新、内容哈希和索引版本。

当前事务替换旧分片可以避免一次成功重建后累积旧块，但不意味着有历史版本管理。当前新分片重新生成 ID，后续做永久引用时还需要设计版本语义。

### 13.6 向量索引

数据量增长后可评估 HNSW 或 IVFFlat 等近似最近邻索引：

- HNSW 常用图结构换取较好的查询速度和召回，需评估内存、构建和更新成本。
- IVFFlat 通过聚类分区缩小搜索范围，需要合适的数据量与参数。
- 近似检索用速度换取可能的召回损失，必须与精确基线比较。
- userId/status 过滤与近似索引的组合可能影响返回条数和召回，应看真实 SQL 执行计划。

不要仅因为用了 pgvector，就宣称当前已经实现了高性能 ANN 检索。

## 14. 怎样证明 RAG 变好了

### 14.1 建立固定评测集

至少覆盖：

- 中文同义改写。
- 精确编号和错误码。
- 同主题但相反条件的干扰材料。
- 需要多个证据共同回答。
- 文档中没有答案。
- 表格、长片段尾部证据。
- 不同用户上传相似或同名文档。
- 多轮指代问题，单独报告是否启用了查询改写。

标注问题、相关文档版本、必要事实、允许的替代证据和预期的无答案行为。调参集与最终测试集应分开，避免只记住某些题的最佳参数。

### 14.2 把检索质量与生成质量拆开测

| 指标             | 回答的问题                         |
| ---------------- | ---------------------------------- |
| Recall@K         | 标注相关证据中，有多少进入前 K     |
| Hit@K            | 每题是否至少有一个相关证据进入前 K |
| MRR              | 第一个相关结果出现得有多早         |
| nDCG@K           | 高相关证据是否排得更靠前           |
| 必要证据覆盖率   | 多证据问题的必要事实是否全部可见   |
| 答案支持率       | 答案中的陈述是否有证据支持         |
| 无答案错误作答率 | 没有依据时是否仍编造确定答案       |
| P50/P95 延迟     | 典型和尾部请求耗时                 |
| 降级率与资源占用 | 系统是否稳定，重排是否经常回退     |

简单例子：某题需要 A、B 两块证据，Top3 只有 A，则证据 Recall@3 为 1/2，而 Hit@3 已经成功。只看 Hit 会掩盖缺失条件。

```text
MRR = mean(1 / 第一个相关结果的排名)
无相关命中的问题贡献 0

DCG@K = sum[(2^rel_i - 1) / log2(i + 1)]
nDCG@K = DCG@K / 理想排序的 DCG@K
```

计算时需固定相关性标注标准，并规定无相关答案题的处理方式。重叠块和可替代证据不宜简单当成必须全部召回的独立事实。

### 14.3 用对照实验定位收益

```text
A：纯向量
B：多路召回 + RRF
C：多路召回 + RRF + reranker
```

固定语料、embedding、分块、权限过滤和 finalTopK，先比较候选召回，再比较最终排序与答案。

不要把“C 返回五条，A 只返回三条”的变化全归功于重排。

mock 测试适合验证参数、预算分支和返回结构；不能证明中文 embedding 效果好，也不能证明本地 GPU 重排可用。

## 15. 常见问题排查表

| 现象                       | 优先检查                                             |
| -------------------------- | ---------------------------------------------------- |
| 上传成功但搜不到           | 是否触发 process，状态是否完成，是否有分片           |
| PDF 一直无内容             | 是否扫描件，需要 OCR，而非只读文本层                 |
| 同义句搜不到               | embedding 模型、输入截断、分块、查询是否含足够语义   |
| 编号搜索不准确             | 是否缺少精确或词法路线                               |
| 命中片段却答错             | 上下文是否进入提示词、证据条件是否完整、生成是否幻觉 |
| 多轮追问检索跑偏           | query 是否消解指代，当前主业务没有自动改写           |
| 重排后没有改善             | 候选是否包含正确证据，是否截断，是否测了固定语料     |
| 服务重启后内存示例资料消失 | MemoryVectorStore 是进程内存，不是 PostgreSQL        |
| 配置 enabled=false 仍检索  | 会话路径目前没有读取这个开关                         |
| 文档属于其他用户却可见     | 每路 SQL 的 userId 过滤、缓存键和来源接口授权        |

## 16. 学习实验与测试入口

以下为建议实验，本次未上传文档、下载模型、启动重排服务或运行质量评测。

### 实验一：区分词面与语义

准备三份测试片段：同义但措辞不同、同词但含义相反、编号相似但不同。记录纯向量排序，观察什么样的问题需要词法和精确匹配补充。

### 实验二：比较分块策略

在独立测试索引中比较不同 chunkSize 与 overlap。记录证据是否完整、重复片段比例和最终回答遗漏条件的情况，不覆盖真实用户索引。

### 实验三：检查用户隔离

两个测试用户上传内容相似但含不同唯一标记的文档。分别查询，确保只返回当前用户的证据。未来增加词法、重排、缓存后应保留这项回归测试。

### 实验四：验证 RAG 工具封装

相关测试：[chapter11-rag.spec.ts](../services/chat/test/chapter11-rag.spec.ts)。

在 `services/chat` 目录可运行：

```powershell
# 这里只验证 mock ragAsk、预算裁决与工具输出，不代表检索效果评测。
bun run test test/chapter11-rag.spec.ts
```

### 自测题与参考答案

1. RAG 是否修改模型权重？
   常规 RAG 不修改，查询时把外部资料交给模型。
2. 为什么查询时只需生成问题向量？
   文档向量已在摄取阶段算好并保存。
3. 余弦相似度 0.9 是否表示结论正确率 90%？
   否，它反映向量相似性，不是校准后的事实概率。
4. 为什么 reranker 前面仍要召回？
   成对精排成本高，应先缩小候选范围；且它不能找回候选外证据。
5. 当前主业务是否使用 YAML TopK=4？
   没有，当前业务显式固定 Top3；独立入口有其他默认值。
6. 本地 embedding 和本地 reranker 是否意味着资料不出本机？
   不意味着，生成阶段仍可能把片段发送给外部模型。
7. 为什么向量和词法原始分数不能直接相加？
   量纲与分布不同，RRF 等方法通过排名或专门校准来融合。

## 17. 参考资料与学习顺序

推荐顺序：上传与处理入口 -> ChunkService -> EmbeddingService -> SearchService SQL -> AdvancedAnalysisService -> RAG Tool 示例 -> 混合检索设计 -> 固定评测集。

- [LangChain Retrieval 官方文档](https://docs.langchain.com/oss/javascript/langchain/retrieval)：检索组件、固定检索与 Agentic RAG 的区别。
- [本地多路召回与 Rerank 设计](./superpowers/specs/2026-10-27-local-hybrid-rag-design.md)：本项目后续方案、失败策略与发布条件，仍是待审核设计。
- [项目原始学习笔记](./langchain-learning-notes.md)：历史学习过程，注意区分早期方案与当前实现。

**一句话总结：RAG 的核心不是“接了向量库”，而是把正确、完整、当前用户有权访问的证据，在可控成本内交给模型，并验证答案确实受到这些证据支持。**
