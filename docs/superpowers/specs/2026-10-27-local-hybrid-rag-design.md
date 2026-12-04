# 本地多路召回与 Rerank 设计

日期：2026-10-27

状态：待用户审核。已确认使用本地重排；本文其余细节为推荐设计，不代表已实施或已通过效果验证。

## 1. 目标与边界

在现有 NestJS + PostgreSQL/pgvector 文档检索链路中加入多路召回、RRF 融合和本地 cross-encoder 重排，提高中文业务问题的证据覆盖与排序质量，并保留可回退、可评测的向量检索基线。

用户已确认：reranker 本地部署，不调用云端 rerank API。

延续项目约束：

- 使用 Docker 部署依赖，NestJS 使用标准依赖注入。
- 所有召回分支必须在数据库查询阶段应用 userId 隔离。
- API 密钥不得写入源代码或 YAML。
- 新增代码保留教学注释，解释排序、数据流和降级决策。
- 不修改 Agent 图的内部编排，保持现有 embedding 模型与 500/50 字符切块策略。

本地化范围仅覆盖 embedding、数据库检索和 rerank。现有回答生成仍调用配置中的 DeepSeek，参考片段仍可能随回答请求发送给该服务；本方案不等于整个 RAG 完全离线。

本期不包含：多轮查询改写、OCR、父子分块、邻接块扩展、Elasticsearch、自动拒答阈值、前端检索诊断页面。

## 2. 当前实现

- `document/chunk.service.ts`：抽取文本、切块、向量化，事务替换旧分片。
- `document/embedding.service.ts`：复用本地 MiniLM embedding。
- `document/search.service.ts`：按 userId 过滤，余弦距离排序，返回 content/score。
- `llm/advanced-analysis.service.ts`：只用本轮输入检索，固定 Top3，然后拼接历史和参考资料。
- `config/langchain.yaml` 中 retrieval 配置尚未控制该固定 Top3 链路。
- 既有 RAG 工具测试使用 mock，不能作为召回质量证据。

## 3. 本地资源与部署

只读检查结果：

- CPU：Intel Core i5-13600KF，14 核、20 线程。
- 内存：约 31.8 GiB。
- GPU：RTX 3070，8 GiB 显存；检查时约 5.2 GiB 空闲，属于瞬时值。
- 宿主机 nvidia-smi 可用。
- Docker Linux 引擎当前不可连接；尚未验证容器 GPU 透传。

推荐新增 `services/reranker/`，使用 Python + FastAPI + PyTorch/Transformers，为 NestJS 提供小型 HTTP 重排服务。它不是 Bun workspace 包。

首个待验证模型选用 `BAAI/bge-reranker-v2-m3`。生产代码依赖和模型 revision 在实施时固定，禁止每次启动无约束拉取最新版本。模型首次下载需要网络，权重落 Docker 命名卷；模型就绪后的推理不应发送查询或文档到外部服务。

默认验证 CUDA 单 worker、FP16、推理模式，小批次起步。显存需求不能仅按模型权重估计，还要实测候选长度和 batch 对激活内存的影响。

CPU 模式为显式配置选项，使用兼容的数值类型并单独测延迟；GPU 故障不能在同一请求内静默切到慢速 CPU 推理。

实施前检查顺序：Docker 引擎可连接 → CUDA 容器可识别 GPU → 模型加载与中文评分冒烟测试 → 实测延迟/显存 → 决定服务默认参数。任何一步不通过均如实报告，不宣称重排部署完成。

部署要求：

- 使用 Compose profile `rerank` 显式启用模型服务，基础 chat 不强依赖其健康启动。
- 容器内使用 `http://reranker:8000`；本机 NestJS 调试使用映射到 `127.0.0.1:8008` 的端口。
- 服务不暴露到公网，不接受请求方传入的模型路径或远端下载地址。
- 挂载模型缓存卷，只运行一个模型 worker，限制队列和并发。
- 配置与代码挂载应覆盖现有开发 Compose 只挂 src 的情况；验证宿主与容器两种启动方式。

## 4. 检索流程

```text
query + JWT userId
    ├─ 向量召回 Top20
    ├─ 中文词法召回 Top20
    └─ 编号精确召回 Top10（仅存在可识别编号时）
             ↓
    chunkId 去重 + RRF 融合 + 候选上限30
             ↓
    本地 cross-encoder 对 query/content 成对评分
             ↓
    按重排分数排序 + finalTopK + 上下文预算
             ↓
    内容和可溯源标识交给现有 Agent
```

初始参数只用于实验：向量20、词法20、编号10、候选30、RRF常数60。会话 finalTopK 初始为3以对齐基线，后续独立对比5。公开 API 的 finalTopK 保留 1..50 约束；有效候选上限至少为 finalTopK，并设系统硬上限50。finalTopK 是最多返回条数，不保证一定凑满。

### 4.1 向量召回

抽取原有 SQL 到 VectorRetrieverService，沿用余弦距离与原 embedding。增加返回 chunkId、documentId、filename、chunkIndex。

所有路线按 userId 和 `documents.status = 'done'` 查询；基线模式也采用相同可用性过滤，避免对比口径不一致。重新处理中的文档暂时不可检索，即使旧分片尚存在；重新处理失败后不自动提供旧内容。

### 4.2 中文词法召回

由统一 LexicalTokenizer 完成 Unicode 归一化、中文分词、英文术语处理和编号提取。首选评估 `@node-rs/jieba`，先验证当前 Bun、Windows 与 Docker Linux 的兼容性；不允许入库和查询分别使用不同算法。词典和分词版本纳入索引版本。

新增分片词法文本，使用 PostgreSQL `to_tsvector('simple', 已分词文本)` 建立 GIN 索引；查询端使用相同分词规则生成受控 OR 查询，`ts_rank_cd` 排序。明确这是 PostgreSQL 全文检索，不称为 BM25。

查询限定 token 数量，去掉无意义 token；无有效 token 时返回空候选，不扫描全库。tsquery 操作符由服务构建，词项安全转义，所有值通过 SQL 参数传入。

### 4.3 编号精确召回

从片段提取完整编号并规范化，例如 `REQ-2026-001`、`REQ-20240415-002`、有明确模式的错误码，存入 tokens 数组并加 GIN 索引。查询中没有符合规则的编号时跳过本路，不把所有数字都当编号。

只按完整 token 匹配，避免短编号命中长编号子串。多编号查询按匹配数量降序，其次使用稳定 chunkId 排序。

### 4.4 RRF

按各路排名累加 `1 / (60 + rank)`，rank 从1开始；同一路先去重，同一 chunkId 在不同路线出现时累加贡献。不相加余弦相似度和词法原始分数。

候选池最多预留3个编号精确匹配分片，剩余按 RRF 填充并去重；无编号时不预留。预留是入围保障，不强制这些片段成为最终答案证据。

同分使用稳定 chunkId 排序。保留每路名次与分数供评测，不将 RRF 分数展示为概率。

### 4.5 本地重排

HTTP 契约：

- `GET /health/live`：进程存活。
- `GET /health/ready`：模型成功加载后才返回就绪。
- `POST /rerank`：接收 query、documents 字符串数组，返回每个候选的 index 和有限数值 score，附带模型 revision 与截断诊断。
- 返回必须完整覆盖输入索引，索引不可重复或越界；顺序可由 NestJS 根据 score 重排。

服务使用序列分类模型对问题与正文成对评分。NestJS 只通过 index 映射原候选，不接受模型服务返回正文来替换数据库内容。

初始限制：最多50个候选、单请求不超过256 KiB、query 不超过2000字符；重排服务对过长问题做显式 token 限制，问题保留最多128 token，成对总长最多512 token，剩余预算用于正文。只按真实 tokenizer 计数，记录被截断候选，评测覆盖后半段关键证据。任何截断均属于信息损失，不能假定不影响排序。

初始 GPU batch=4、同时运行1个请求、最多等待2个请求，满载立即拒绝。推理运行在受控执行线程，不能阻塞健康检查。排队请求在过期/断连后不再启动；已经执行的 GPU 内核可能无法立即取消，服务端并发限制仍必须生效。

重排请求预算初始3000ms，作为可调实验参数，不是已达成的 SLA。模型加载不计入首次业务请求等待，未就绪直接降级。先测冷启动、热启动、长候选和并发行为，再调整参数。

## 5. 结果契约与业务集成

新增结果结构包含：

- chunkId、documentId、filename、chunkIndex、content。
- sources：vector、lexical、exact 中的一项或多项。
- 可选 vectorScore、lexicalScore、rrfScore、rerankScore。
- 查询级 mode、degraded、failureStage、各阶段耗时。

保留原 `similaritySearch()` 和 `POST /api/search` 的语义、字段作为兼容基线；新增混合检索入口 `search()` 与受 JWT 保护的 `POST /api/search/hybrid`。普通接口不返回完整候选诊断；评测工具通过内部服务获得诊断，不开放跨用户调试入口。

会话切换到新 search()，保留 `retrievedDocuments` 名称并补来源字段。原 `score` 兼容字段保持余弦相似度语义；对最终入选但不在向量 TopK 的片段，可复用本次查询向量批量补算余弦分数。这是展示兼容步骤，不参与新的排序。需要补算而没有查询向量时 score 为 null，相关 contracts/客户端类型必须一并更新，不用0或重排分数伪装。

buildRetrievedContext 改为携带文件名、documentId、chunkId、分片序号和正文，不再把任一分数当成可信度建议。用户看到的来源只属于其有权访问的数据。

模型仍按现有流程生成答案；携带引用标识不等于保证生成答案逐条准确引用，该能力通过端到端评测判断。

上下文预算初始6000 token，使用明确固定的 token 计数器作为估计并注明与 DeepSeek 实际计费可能不同。按最终排名加入完整分片，超过预算时跳过该分片；不为凑满 finalTopK 无限添加。

检索片段仍作为不可信资料，而不是新的系统指令。

## 6. 数据迁移与配置

新增字段：lexicalText、lexicalVersion、exactTokens，以及对应全文表达式 GIN 索引、数组 GIN 索引和 documents(userId, status) 索引。具体 Prisma 不支持的索引通过 SQL migration 维护。

新摄取在同一事务内写入正文、向量和词法数据。已有分片使用分页、有界批次、可续跑的回填任务读取正文生成词法字段，不调用 embedding、不重建 chunkId。写入前核对原内容/版本，避免覆盖并发重建的分片。

大表回填先做数据量检查，索引创建方式根据实际规模选取；若使用 CREATE INDEX CONCURRENTLY，必须在迁移事务外执行并验证有效性，不能直接塞入事务。

回填不改已有有效向量，也不删除旧分片。具备可检索状态的分片全部完成目标 lexicalVersion 且索引有效后，才允许默认启用 hybrid。

配置分工：

- `retrieval.enabled`：控制会话是否自动注入文档检索；显式搜索 API 仍可按其自身接口执行。
- `retrieval.mode`：vector、hybrid、hybrid_rerank。
- `retrieval.topK`：会话最终条数，替换硬编码常量。
- 配置各路候选数、融合上限、RRF常数、重排超时和上下文预算。
- 模型服务地址/device/cache 路径使用环境配置，不使用用户请求参数。
- 修正旧配置：本地 embedding/pgvector 不要求 EMBEDDING_API_KEY、VECTOR_DB_URL、VECTOR_DB_API_KEY。
- 当前 YAML enabled=false 但会话实际始终检索；迁移配置显式改为 true，保留现有业务意图，初始 mode=vector，评测后再切换。

不增加未经需要的云端密钥；既有回答模型的配置校验保持不变。

## 7. 失败策略与可观测性

- 向量/词法路线独立执行，使用 allSettled 等方式保留成功路线。
- 每路查询设置数据库语句超时，应用超时同时取消可取消任务；检索阶段初始预算5000ms。
- 单路失败：继续其余路线，标记 degraded。
- 所有启用路线失败：明确失败，不返回伪装的空知识库结果。
- 所有路线成功但候选为空：正常空结果，不调用 reranker。
- 部分路线失败且剩余路线无候选：标记降级空结果，不能推断知识库没有答案。
- reranker 未就绪、超时、过载、OOM、响应非法：整次重排结果丢弃，回退完整 RRF 排序。
- 不混合部分候选的重排分数与其余候选的 RRF 分数。
- 补算兼容分数失败不改变已选结果，score=null 并记录诊断。

日志记录 requestId、阶段、数量、耗时、降级原因、模型/分词版本，不默认记录正文或用户问题。评测保存的查询与原文仅使用测试语料，不把真实用户资料放入公开仓库。

## 8. 文件变更范围

| 文件                                                    | 职责                                       |
| ------------------------------------------------------- | ------------------------------------------ |
| services/chat/src/document/retrieval.types.ts           | 候选、结果与诊断类型                       |
| services/chat/src/document/vector-retriever.service.ts  | 向量召回及兼容分数补算                     |
| services/chat/src/document/lexical-tokenizer.ts         | 分词、编号提取、版本                       |
| services/chat/src/document/lexical-retriever.service.ts | 全文与编号两路查询                         |
| services/chat/src/document/rrf.ts                       | 去重、融合、稳定排序                       |
| services/chat/src/document/reranker.service.ts          | HTTP适配、校验、超时                       |
| services/chat/src/document/search.service.ts            | 模式选择与检索编排                         |
| services/chat/src/document/search.controller.ts         | 兼容旧入口，新增混合入口                   |
| services/chat/src/document/chunk.service.ts             | 同步写词法数据                             |
| services/chat/src/document/document.module.ts           | 注册依赖                                   |
| services/chat/src/llm/advanced-analysis.service.ts      | 切换检索、格式化来源                       |
| services/chat/src/config/load-langchain-config.ts       | 配置及本地校验                             |
| services/chat/config/langchain.yaml                     | 可切换检索模式                             |
| services/chat/prisma/schema.prisma 与 migrations        | 字段和索引                                 |
| services/chat/scripts/backfill-lexical.ts               | 可续跑回填工具                             |
| services/chat/test/retrieval/                           | 单元、真实数据库集成、评测工具与匿名语料   |
| services/reranker/                                      | Python本地模型服务与测试                   |
| infra/compose/                                          | 模型镜像、GPU配置、缓存、健康检查          |
| packages/contracts/ 与 clients/chat-web/ 相关类型       | 按实际调用者更新 nullable score 和来源字段 |

## 9. 验证与发布条件

先准备至少50条起步评测问题，覆盖中文改写、编号、同主题干扰、多证据、无答案、表格抽取和片段尾部证据。标注原文位置、允许的替代证据组及必要事实，不要求把所有重复分片都召回。

多轮追问单独报告：本期没有查询改写，不宣称解决指代问题。

固定语料快照、embedding、切块、finalTopK 和可用文档范围，分别运行 vector、hybrid、hybrid_rerank。调参集和最终测试集按问题主题/来源分开，避免近似改写泄漏。

评测指标：

- 候选 Recall@30：相关证据是否进入候选池。
- 最终 Recall@3、nDCG@3、必要证据组覆盖率。
- 最终答案是否受证据支持、关键条件遗漏率、无答案错误作答率。
- 热启动 P50/P95 延迟、峰值显存、降级频率。

对比同时报告分子/分母、每题结果和成对变化；小样本的单次提升不称为统计可靠。

最低发布条件：

1. 用户隔离、确定性去重、非法响应、超时回退、回填一致性测试通过。
2. 在真实 PostgreSQL 上验证中文分词后的查询和 GIN 索引可用。
3. Docker GPU 模型加载、中文重排、队列过载和未就绪降级测试通过。
4. 目标测试集上 hybrid 候选召回和 hybrid_rerank 最终证据覆盖相对基线不下降，至少一项核心检索指标有明确改善，否则继续保留 vector 为默认。
5. 长输入截断、无答案错误率与 P95 延迟报告经用户评估可接受；未达成时保留功能开关，不默认上线重排。

可逆发布顺序：来源与基线 → 字段迁移/双写/回填 → hybrid → 本地服务与 hybrid_rerank → 会话开关。回滚只切换检索模式，不删除索引或文档。

## 10. 后续流程

审核本设计后，再编写带具体任务、测试命令、依赖固定与执行方式的实施计划。未经确认不安装模型、不迁移数据库、不修改业务源代码，也不创建 Git 提交。
