# 项目面试问答（基础版）

> 定位：面向「AI 应用开发 / LLM 应用 / Agent 开发」初级到中级岗位。
> 和 [interview-qa.md](./interview-qa.md) 的区别：那份偏架构与取舍，追问很深；这份只保留 **AI 项目最常问的基础题**，答案按「面试口述」写，难度控制在能讲清楚、又不会露怯的范围内。
> 使用方式：先自己答一遍，再看参考答案；每题的「可以这样说」尽量用自己的话复述，不要逐字背。

---

## 一、项目整体

### Q1. 简单介绍一下你这个项目

**一句话**：这是一个「需求分析 Agent 工作台」，用户用自然语言描述需求，系统判断意图后，走一条多 Agent 流水线，最后输出一份结构化分析报告，并通过 SSE 实时推给前端。

**可以这样说**：

- 用户在网页里输入一条软件需求，比如「做一个带权限管理的工单系统」。
- 后端先判断意图：是分析新需求、查询已有需求，还是普通闲聊。
- 如果是分析，就依次做：信息抽取 → 是否需要澄清 → 深度分析（可调用工具）→ 风险检查 → 汇总报告。
- 汇总报告会再被一个「评审 Agent」检查，不通过就重写，最多改 2 次。
- 整个过程用 SSE 把「当前步骤」和「报告逐字输出」推给前端，刷新页面后对话还在，因为都存了 PostgreSQL。
- 技术栈是 Bun Workspaces + Turborepo 单仓：Next.js 前端、NestJS 后端、LangChain + LangGraph 做模型调用和流程编排、Prisma + PostgreSQL/pgvector 做持久化和检索。

**项目落点**：[project-walkthrough.md](./project-walkthrough.md)、[advanced-analysis.service.ts](../services/chat/src/llm/advanced-analysis.service.ts)

**可能追问：你个人负责什么？**
按实际情况回答。如果是个人学习项目，就直接说「这是我自己从 0 搭的学习项目，业务场景是我自己设计的，重点是把 LLM 应用常见的记忆、RAG、Agent 编排、流式输出都跑通一遍」。不要虚构线上用户量。

---

### Q2. 为什么要用 NestJS、LangChain、LangGraph 三个东西？各自负责什么？

**一句话**：它们解决的是三个不同层次的问题，不是互相替代。

- **NestJS**：负责 Web 工程。HTTP 接口、JWT 鉴权、依赖注入、模块生命周期、数据库访问、SSE 响应，都是它管。
- **LangChain**：负责「一次模型调用」。提示词模板、消息格式、结构化输出、工具定义、输出解析。
- **LangGraph**：负责「多步之间怎么走」。状态、节点、条件边、循环、并行。

**可以这样说**：
我把它们当成三层：NestJS 是「请求怎么进来、资源怎么管」，LangChain 是「这一次模型调用怎么做」，LangGraph 是「多步流程怎么串、什么时候停」。这样分层的好处是，以后把某个 Agent 从 ReAct 换成 Deep Agent，或者把流程从手写 if/else 换成状态图，对外接口都不用变。

**可能追问：什么时候不需要 LangGraph？**
流程只有两三步、没有分支和循环时，直接用 LCEL 更简单。引入图是有学习和维护成本的，我这个项目是因为确实有分类、循环、子图，才用得上。

**项目落点**：[requirement-analysis-graph.ts](../services/chat/src/llm/graph/requirement-analysis-graph.ts)、[agent-basics.md](./agent-basics.md)

---

### Q3. 一条用户消息从浏览器到模型，再回到页面，大概经过哪些步骤？

**一句话**：鉴权 → 读历史 → 检索文档 → 拼上下文 → 跑状态图 → 落库 → SSE 返回。

**可以这样说**（不用背全，讲清主干即可）：

1. 前端 `POST /api/conversations/:id/chat/stream`，带 JWT 和用户输入。
2. 后端校验登录身份，并确认这条会话属于当前用户。
3. 从 `messages` 表读历史，做上下文裁剪和压缩。
4. 用本轮输入去 pgvector 检索当前用户自己的文档，取最相关的几条。
5. 把「历史 + 本轮输入 + 参考资料」拼好，交给 LangGraph。
6. 图里先分类意图，分析分支依次跑抽取、澄清、分析、风控、汇总。
7. 节点完成推 `step` 事件，报告逐字输出推 `token` 事件。
8. 结果写回 `messages` 表，然后推 `done` 事件，结束响应。

**可能追问：失败怎么处理？**
连接建立前出错，比如参数不对、没登录，就返回普通 HTTP 错误；连接建立后响应头已经发出去了，只能发一个 `error` 事件，不能再改状态码。

**项目落点**：[conversation.controller.ts](../services/chat/src/conversation/conversation.controller.ts)

---

## 二、记忆与上下文

### Q4（重点）. 你的记忆系统是怎么做的？

**一句话**：模型本身没有记忆，记忆是应用层做的。我的做法是把对话事实存 PostgreSQL，每轮请求前读出来，经过裁剪和压缩，再和本轮问题一起发给模型。

**可以这样说**：

先讲清楚一个前提：LLM 每次调用都是无状态的。它不会因为我们复用了同一个客户端就记得上一轮。所谓「记忆」，本质是应用每次把需要的历史重新发给它。

我的项目里有两条链路：

1. **主业务记忆：PostgreSQL 消息表**
   - `messages` 表存用户原话和助手最终回复，`conversations` 表存会话归属。
   - `DbChatMessageHistory` 是 LangChain 消息历史接口的一个适配器：上层调用 `getMessages()`，底层用 Prisma 查库并转成 `HumanMessage` / `AIMessage`。
   - 它不缓存消息，每次实时查库，所以服务重启、多实例部署都不会丢，也不会出现缓存不一致。
   - 每轮开始读历史时，本轮输入还没入库，所以历史里不会重复出现当前这句话。

2. **教学用的 checkpointer：LangGraph MemorySaver**
   - 我在 `RunnableMemoryService` 里用单节点图 + `MemorySaver` 演示了另一种记忆方式。
   - 靠 `thread_id = sessionId` 区分不同会话，图会从该线程的检查点恢复历史。
   - 但 `MemorySaver` 是进程内存，重启就丢、多实例不共享，只适合教学演示。生产要换成 Postgres 或 Redis 的 checkpointer。

**为什么主分析图不挂 checkpointer？**
因为会话记忆的「唯一真相」已经在数据库里了。如果图里再存一份完整状态，就会出现两份真相，排查问题时说不清哪份对。而且这张图本来就不负责持久化聊天记录。

**可能追问：那你的记忆和「上下文管理」是一回事吗？**
不是。存储决定「发生过什么」，上下文管理决定「这次给模型看什么」。数据库里有的，模型不一定看得到，因为可能被裁剪或压缩掉了。

**项目落点**：[db-chat-history.ts](../services/chat/src/message/db-chat-history.ts)、[runnable-memory.service.ts](../services/chat/src/llm/memory/runnable-memory.service.ts)、[memory-system-guide.md](./memory-system-guide.md)

---

### Q5. 长对话超过上下文窗口怎么办？

**一句话**：先裁剪，再压缩。裁剪是零成本地丢掉最老的消息，压缩是把早期消息总结成一段摘要，保留最近 10 条原文。

**可以这样说**：

我用的组合是：

- **裁剪**：按条数保留最近 20 条消息，零模型成本。但裁剪有个坑：OpenAI 协议要求每条工具结果消息的 `tool_call_id` 必须能对上一条 AI 消息里的工具调用，如果窗口正好从中间切开，请求会直接 400。所以我的裁剪器会把「一次工具调用 + 对应结果」当成一个整体，要么全留，要么全丢。
- **压缩**：裁剪后的历史里，早期部分交给模型总结成一条带 `[对话摘要]` 前缀的 SystemMessage，最近 10 条保留原文。摘要目标大约 500 token，是写在提示词里让模型控制的，不是本地硬截断。
- 压缩失败时会降级为只用裁剪结果，不能让一次摘要失败把整轮对话搞挂。

**顺序为什么不能反？**
如果先压缩再裁剪，可能刚花成本总结完，又被裁掉了。先裁剪可以把「直接遗忘」的部分先砍掉，只让压缩处理真正要保留的窗口，更省也更准。

**可能追问：这样会不会丢信息？**
会。裁剪和摘要都是有损的。所以重要约束不能只靠摘要，最好单独存成结构化事实。这也是我这个项目目前的不足之一。

**项目落点**：[message-trimmer.ts](../services/chat/src/llm/context/message-trimmer.ts)、[conversation-compressor.ts](../services/chat/src/llm/context/conversation-compressor.ts)、[advanced-analysis.service.ts](../services/chat/src/llm/advanced-analysis.service.ts)

---

### Q6. 为什么数据库里存用户原话，而不是存拼好的完整 Prompt？

**一句话**：存储层记录事实，上下文层生成副本。如果把拼好的 Prompt 存回去，历史会一轮轮自我复制、越滚越大。

**可以这样说**：

假设第一轮输入 A，第二轮把「历史 A + 新问题 B」整体存成一条用户消息，第三轮又变成「A + (A+B) + C」。这样不仅膨胀，模型还可能把上一轮自己的回答误当成用户的新需求。

所以我的分层是：

- 存储层：只存用户原话和助手最终回复。
- 上下文层：每次请求临时拼「历史 + 本轮任务 + 参考资料」，只用于这次调用。
- 工作流层：需要恢复流程时，用交互状态或检查点单独存。

**项目落点**：[advanced-analysis.service.ts](../services/chat/src/llm/advanced-analysis.service.ts)

---

### Q7. LangGraph 的 checkpointer 和数据库聊天记录有什么区别？

**一句话**：聊天记录保存「说过什么」，checkpointer 保存「流程走到哪」。

**可以这样说**：

- 聊天记录是消息事实，按会话存，主要用于回放和构造下一轮输入。
- checkpointer 是图的状态快照，按 `thread_id` 存，可以保存消息、中间结果、下一步该执行哪个节点，主要用于暂停恢复、失败恢复。
- 两者可以同时存在，不是替代关系。

我这个项目主业务用的是数据库聊天记录；checkpointer 只在 `/api/memory` 的教学接口里演示。而且 `MemorySaver` 是内存实现，服务一重启就没了。

**可能追问：挂了 checkpointer 就有记忆了吗？**
不等于。还要决定哪些消息进状态、发给模型前是否裁剪、`thread_id` 从哪来、有没有做用户归属校验。存储介质只是第一步。

**项目落点**：[memory-system-guide.md](./memory-system-guide.md)

---

## 三、Agent 与 LangGraph

### Q8. Agent 和普通 LLM 调用有什么区别？你的 Agent 怎么停下来？

**一句话**：普通调用是「问一次、答一次」；Agent 是「模型要工具就执行，执行完再问模型」的循环。循环必须有硬上限，不能靠模型自觉停。

**可以这样说**：

普通 LLM 调用就是一次请求返回一条回复。Agent 多了一个循环：

```text
调用模型
  → 模型返回 tool_calls（它想调用工具）
  → 我的代码执行工具
  → 把结果作为 ToolMessage 回填
  → 再调用模型
  → 直到模型不再要工具，输出最终答案
```

关键点是：**模型不执行函数**，它只是返回「我想调用谁、参数是什么」，真正执行的是我们进程里的代码。

我的项目里有两道闸门：

1. 提示词里要求「信息足够就输出结论，同一工具同一参数不要重复调」。
2. 运行时每进一次工具节点就 `toolLoopCount + 1`，达到 6 轮强制结束，进入 `finalize` 收口。

**可能追问：到上限还没答案怎么办？**
`finalize` 会从后往前找最后一条有文本的 AI 消息作为结论；如果一条都没有，就返回一段降级文案，保证下游拿到的永远是非空字符串，不用处理 `undefined`。

**项目落点**：[analysis-subgraph.ts](../services/chat/src/llm/graph/analysis-subgraph.ts)、[agent-basics.md](./agent-basics.md)

---

### Q9. ReAct 循环里的 `bindTools`、`ToolNode`、路由函数分别做什么？

**一句话**：`bindTools` 是告诉模型有哪些工具，`ToolNode` 是执行模型要的工具，路由函数只决定下一步走哪。

- `model.bindTools(tools)`：只把工具签名附着到请求上，**不执行**。
- `ToolNode(tools)`：读取最后一条 AI 消息里的 `tool_calls`，执行并产出 ToolMessage，**不判断该不该调**。
- `routeAfterAgent`：纯函数，有 `tool_calls` 且没到上限就走 `tools`，否则走 `finalize`。

**可以这样说**：
这三个 API 很容易混。我当时记的方式是：`bindTools` 是「给模型看菜单」，`ToolNode` 是「后厨做菜」，路由函数是「服务员决定下一桌去哪」。职责分开后，路由函数可以单独单测，不用 mock 模型。

**项目落点**：[analysis-subgraph.ts](../services/chat/src/llm/graph/analysis-subgraph.ts)

---

### Q10. LangGraph 的 State 和 Reducer 是什么？你踩过什么坑？

**一句话**：State 像一块共享白板，节点往上面写结果，边决定下一个工位是谁。Reducer 决定「同一个字段被写两次时怎么合并」。

**可以这样说**：

我的 State 有两类字段：

- **追加型**：`messages`，节点只返回新增消息，框架自动追加。
- **覆盖型**：`intent`、`toolLoopCount`、`critique`、`reviseCount`，只保留最新值，所以显式写 `reducer: (_prev, next) => next`。

两个真实的坑：

1. 只写 `default` 不写 reducer，在某些版本里默认值会被忽略。
2. 节点如果返回完整 `messages` 数组，追加 reducer 会再追加一遍，几轮后历史翻倍。正确做法是只返回「新增的那几条」。

还有一个设计原则：State 只放业务流程需要的数据。节点耗时、token、检索结果这些不进 State，走回调或局部变量，因为 State 会被 checkpoint 反复持久化，塞太多会膨胀。

**项目落点**：[requirement-analysis-graph.ts](../services/chat/src/llm/graph/requirement-analysis-graph.ts)

---

### Q11. Critic-Refine 是怎么做的？怎么保证它一定收敛？

**一句话**：一个节点写报告，一个节点按标准评审，不通过就修订，最多 2 次。

**可以这样说**：

结构是 `actor → critic →（通过或到上限）结束`，不通过就 `refine → critic`。

- `actor` 按「报告必需章节」生成初版。
- `critic` 用结构化输出返回 `{ pass, critique, issues }`，路由只看布尔值，不用解析自然语言。
- `refine` 只改被指出的问题，避免整篇重写引入新问题。

收敛靠「硬上限 + 软约束」：

- 硬上限放在最前面：`reviseCount >= 2` 直接结束，这是唯一不依赖评审结果的闸门。
- 软约束：评审只检查几条核心要素，明确排除「语言不够优美」这种主观评价。

还有个流式细节：修订是整篇重写，所以修订前会发一个 `reset` 事件让前端清空初版，否则用户会看到两份报告首尾相接。

**项目落点**：[summary-subgraph.ts](../services/chat/src/llm/graph/summary-subgraph.ts)

---

### Q12. 意图分类为什么要单独做成一个节点，而不是写在条件边里？

**一句话**：分类有模型成本、有副作用，路由是纯函数，两者职责不同。

**可以这样说**：

如果在条件边里直接调模型，路由函数就不纯了，测试要 mock 模型，也没法单独统计分类耗时。拆开后：

- 分类节点：一次模型调用 + 结构化输出，结果写进 `intent`，可观测、可测试。
- 路由函数：只读 `state.intent` 返回下一个节点名，零成本、纯函数。

另外分类失败可以降级成关键词规则，流程不中断。

**可能追问：分类准确率怎么保证？**
提示词里写清三类边界和优先级，用结构化输出限制枚举值，失败降级关键词。再往上可以加标注集做离线评测，我这个项目目前只做到脚本级验收。

**项目落点**：[requirement-analysis-graph.ts](../services/chat/src/llm/graph/requirement-analysis-graph.ts)

---

## 四、RAG

### Q13. 什么是 RAG？为什么不用微调？

**一句话**：RAG 是「先查资料，再把资料交给模型生成答案」，不改模型参数；微调是把知识或行为写进模型参数，成本高、更新慢。

**可以这样说**：

RAG 的流程是：用户问题 → 从外部资料找证据 → 把证据拼进提示词 → 模型基于证据回答。

我选 RAG 而不是微调，主要因为：

- 我的资料是用户自己上传的，每个人不一样，不可能给每个用户微调一个模型。
- 资料会更新，RAG 只要更新知识库，微调要重新训练。
- 回答需要可追溯，RAG 能说清依据来自哪个片段。

当然 RAG 也不是万能的，检索不到就答不好；微调更适合稳定的风格和任务适配。两者可以组合。

**项目落点**：[rag-guide.md](./rag-guide.md)

---

### Q14. 讲一下你的 RAG 完整链路，关键参数为什么这么选？

**一句话**：上传 → 解析 → 500 字切块、重叠 50 → 本地模型转 384 维向量 → 存 pgvector → 查询时算问题向量 → 余弦距离排序取 TopK。

**可以这样说**：

**先给 30 秒版本**，再展开细节：

1. **入库**：文件落盘、状态 `pending`；触发处理后先改成 `processing`，HTTP 立刻返回 202，后台异步解析、切块、向量化、落库，最后写 `done` 或 `error`。
2. **存储**：分片正文和 384 维向量存进 `document_chunks`，向量列是 pgvector 的 `vector` 类型。
3. **查询**：问题只嵌入一次，SQL 里按 `userId` 和 `status='done'` 过滤，用余弦距离 `<=>` 排序取 TopK，再把 `1 - 距离` 作为相似度往下游传。
4. **取舍**：整条链路围绕三个目标——解析不能阻塞 HTTP、分片要「语义完整但不稀释」、检索要「够用且 token 可控」。

**入库阶段（展开）：**

1. **上传落盘**：限制大小和类型，文件名先清洗（`basename` + 替换敏感字符）防止路径穿越，存到 `uploads/{userId}/` 下，数据库记录状态 `pending`。
2. **触发处理**：先把 `documents.status` 改成 `processing`，然后 `void processDocument(...)` 启动后台任务，接口立即返回 202。这里有两个细节：
   - 同一文档已经在 `processing` 时重复触发会返回 409，避免重复跑一遍嵌入；
   - `processDocument` 内部自己 try/catch，**对外永不抛错**：成功写 `done + chunkCount`，失败写 `error` 并把原因发到 SSE 事件，所以 fire-and-forget 不会产生未捕获的 rejection。
3. **解析**：按 MIME 路由到文本 / PDF / DOCX 解析器，拿到纯文本。`filePath` 存的是相对路径，这里用 `join(process.cwd(), filePath)` 还原成绝对路径。
4. **分块**：`RecursiveCharacterTextSplitter`，优先在段落、换行、空格这些自然边界切，而不是硬按字符数截断；切完 `trim` 并过滤纯空白分片（空片送进嵌入只浪费算力）；如果最终一个有效分片都没有，直接判失败，而不是写一条空知识库。
5. **向量化**：批量调用 `embedTexts`，底层是本地 `paraphrase-multilingual-MiniLM-L12-v2`：
   - tokenizer 分词 → onnx 前向 → 每个 token 一个向量；
   - `pooling: 'mean'` 把 token 向量平均成句向量；
   - `normalize: true` 做 L2 归一化，输出 384 维。
   - 模型是**懒加载 + 缓存 Promise**：首次请求才下载/初始化，并发请求复用同一个加载过程，不会各自加载一遍；加载失败会清空缓存，避免一次网络抖动变成永久故障。
6. **落库**：一个事务里做三件事——删旧分片、逐条插入新分片、更新文档状态和 `chunkCount`。删旧分片是为了幂等，重复处理不会累积重复数据；放同一事务是为了不出现「只删没写」或「写了分片但状态没更新」的中间态。插入时因为 Prisma 不支持 `vector` 类型，走原生 SQL 并 `::vector` 转换。

**查询阶段（展开）：**

1. **校验查询**：先 `trim`，空查询直接 400，不做无意义的嵌入和全表扫描。
2. **只嵌入一次**：问题向量算一次，后面向量召回和「补算余弦分数」都复用它，不重复推理。
3. **SQL 内做隔离和过滤**：`document_chunks JOIN documents`，`WHERE d."userId" = $user AND d."status" = 'done'`，`ORDER BY embedding <=> $query LIMIT topK`。过滤放在 SQL 里而不是查回来再筛，既保证只能查自己的文档，也避免把别人的数据带进内存。
4. **相似度换算**：pgvector 的 `<=>` 是余弦**距离**（越小越像），对外展示用 `1 - 距离` 变成相似度，越大越像。补算失败时 `score` 保持 `null`，不用 0 伪装成「完全不相似」。
5. **TopK 收敛**：外部传入的 topK 属于不可信输入，统一收敛——非数字用默认 5，小于 1 取 1，大于 50 取 50，防止有人传一个巨大值让数据库排序返回海量行。
6. **返回可溯源字段**：除了 `content` 和 `score`，还带 `chunkId / documentId / filename / chunkIndex`，后面拼 Prompt 和排查问题都靠这些字段说清「这句话来自哪个文件第几片」。

**参数理由（再深一层）：**

- **500 / 50**：500 是字符数不是 token 数，大致对应一个自然段。太小，命中了也缺上下文，模型答不全；太大，一个分片里混进多个主题，向量被平均后哪个主题都不像。重叠 50 约等于 10%，专门防「关键句正好被切在边界，两边向量都不完整，双双检索不到」。
- **384 维**：不是我选的，是模型结构决定的固定输出。选这个模型是因为它 multilingual（中文不掉档）、MiniLM-L12 体积小推理快、又是按句子相似度训练的，正好对口语义检索。
- **归一化**：向量长度都变成 1 之后，余弦相似度等价于点积，数据库算起来更快，排序也更稳定。
- **TopK=3（Agent 链路）**：检索结果会拼进每一轮 Prompt，条数越多 token 越贵、噪声越大，反而稀释真正有用的证据。3 是「够用且可控」的折中；检索服务本身默认 5、上限 50，两个口径分开是因为「接口给人调」和「Agent 自动拼上下文」的诉求不一样。
- **异步而不是同步**：解析 PDF、首次加载嵌入模型都是秒级甚至更久的操作，同步等待会长时间占用 HTTP 连接，超时风险高；异步后前端能立刻看到「处理中」，体验和稳定性都更好。

**主动说局限（面试加分）：**

- **没有向量索引**：目前 `embedding` 只是普通列，没建 HNSW / IVFFlat，数据量到万级以上 `<=>` 会退化成全表扫描。数据量小时没问题，要扩就得补索引，同时把维度固定下来。
- **模型有长度上限**：MiniLM 这类模型的 `max_seq_length` 只有 128 token 左右，500 字的中文分片在编码时可能被截断，向量主要反映前半段。改进方向是缩到 300 字左右，或换支持更长上下文的嵌入模型。
- **没有相似度阈值**：低分片段也会被塞进 Prompt，等于把「噪声」交给模型自己判断。这块对应 Q15 的降幻觉改进。
- **线上仍是纯向量基线**：混合检索和重排代码已实现，但配置是 `mode: vector`，属于「已实现、待验证」，别把它说成已经验证有效（见 Q16）。

**可能追问：为什么用本地 embedding？**
省钱、也不把文档向量化这一步交给外部服务。但要注意，生成本身还是调 DeepSeek，所以参考片段仍可能随请求发出去，本地 embedding 不等于数据完全不出本机。

**可能追问：重复上传同一个文件会怎样？**
分片是「先删后写」放在同一事务里，所以重新处理是幂等的，不会累积重复分片；但内容完全相同的两份文件仍是两条文档记录，目前没做文件级去重。

**项目落点**：[document.service.ts](../services/chat/src/document/document.service.ts)（上传 / 202 / 409）、[chunk.service.ts](../services/chat/src/document/chunk.service.ts)（解析 / 分块 / 事务落库）、[embedding.service.ts](../services/chat/src/llm/embedding/embedding.service.ts)（本地模型 / 池化 / 归一化）、[vector-retriever.service.ts](../services/chat/src/document/vector-retriever.service.ts)（pgvector SQL）、[search.service.ts](../services/chat/src/document/search.service.ts)（topK 收敛 / 兼容入口）

---

### Q15. 检索结果怎么进入 Prompt？怎么降低幻觉？

**一句话**：检索结果单独拼成带来源和相似度的段落，明确告诉模型「这是参考资料，和用户描述冲突时以用户为准」。

**可以这样说**：

我没有把检索内容直接混进用户原话，而是拼成类似这样的格式：

```text
【文档片段 1（文件名 第 2 片，相似度 0.8231）】
……
```

然后编排层加一句说明：参考资料仅供补充，如与需求描述冲突，以需求描述为准。

这样做有三个目的：

1. 模型能区分「用户诉求」和「背景资料」。
2. 冲突有裁决规则，避免模型拿文档覆盖用户真实需求。
3. 相似度写进 Prompt，事后排查时能判断这条证据值不值得信。

其他降低幻觉的手段：只取 TopK、提示词要求忠于已有信息、分析结果为空时返回降级文案而不是 `undefined`。

**缺点也要主动说**：目前没有低相似度阈值丢弃，没有引用编号校验，也没有 groundedness 评测。检索不到时，模型仍可能编。改进方向是要求报告标注来源片段编号、无命中时明确说「知识库无相关资料」。

**项目落点**：[advanced-analysis.service.ts](../services/chat/src/llm/advanced-analysis.service.ts)

---

### Q16. 检索不准的话，你会怎么优化？

**一句话**：先定位是「没召回」还是「排序不对」，再考虑混合检索、RRF 融合、重排。

**可以这样说**：

排查顺序是：文件里有没有这段内容 → 解析出来没有 → 分片里保留没有 → 候选里召回没有 → 排名进最终上下文没有 → 模型有没有正确使用。

如果是纯向量检索召回不到，比如精确编号、错误码、产品代号，我会加词法检索和编号精确匹配，做成多路召回；不同路线的分数不能直接相加，所以用 RRF 按排名融合；候选池缩小后再用 cross-encoder 做重排。

**要诚实说明现状**：
我这套混合检索的代码已经实现了，包括向量 Top20、词法 Top20、编号 Top10、RRF 融合、可选的本地重排，并且每一路都独立做 `userId` 过滤、单路失败只降级不整体失败。但当前配置还是 `mode: vector`，也就是线上默认走纯向量基线，混合和重排属于「已实现、待验证」。我不想把它说成已经验证有效。

**项目落点**：[search.service.ts](../services/chat/src/document/search.service.ts)、[rrf.ts](../services/chat/src/document/rrf.ts)、[rag-guide.md](./rag-guide.md)

---

## 五、工程与可靠性

### Q17. 为什么用 SSE？为什么不用 WebSocket 或原生 EventSource？

**一句话**：这个场景是服务端单向推送，SSE 比 WebSocket 简单；但浏览器原生 EventSource 不支持 POST 和自定义 Header，所以用 `fetch` 读流。

**可以这样说**：

- SSE 基于 HTTP，单向推送，代理和网关友好，适合「步骤通知 + token 流」。
- WebSocket 是双向的，能力更强但也更重，我这边不需要客户端持续往服务端推消息。
- 原生 `EventSource` 只能 GET，也不能带 `Authorization` 头，所以前端改用 `fetch` + `response.body.getReader()`，服务端仍然输出标准 SSE 帧。

我定义了五种事件：`step`、`token`、`reset`、`done`、`error`。另外加了 `Cache-Control: no-transform` 和 `X-Accel-Buffering: no`，防止代理缓冲把「逐 token」变成「一次性到达」。

**可能追问：用户中途关页面怎么办？**
客户端断开只停止推送，不取消后台分析。否则数据库里会留下「用户说了但没回复」的半轮数据。

**项目落点**：[conversation.controller.ts](../services/chat/src/conversation/conversation.controller.ts)

---

### Q18. 多用户的数据隔离是怎么做的？

**一句话**：身份从 JWT 来，资源归属在 Service 校验，检索过滤下沉到 SQL。

**可以这样说**：

1. `JwtAuthGuard` 解析 Token 得到 `userId`，不接受前端自己传用户 ID。
2. 查会话时用 `findById(conversationId, userId)`，同时判断「存不存在」和「是不是你的」，区分 404 和 403。
3. 检索 SQL 直接 `JOIN documents WHERE userId = $2`，在数据库层就过滤，而不是查出来再在应用层筛。
4. `topK` 这类参数夹到 1 到 50，防止资源放大。
5. 上传限制大小、MIME 白名单、文件名做 sanitize，防止路径穿越。

**可能追问：有什么没做的？**
没有专门做 prompt injection 防护。用户输入和检索文档都会进 Prompt，恶意文档可能写「忽略以上指令」。生产上要加分隔、转义、系统指令优先级、工具最小权限和输出过滤。

**项目落点**：[conversation.controller.ts](../services/chat/src/conversation/conversation.controller.ts)、[search.service.ts](../services/chat/src/document/search.service.ts)

---

### Q19. 结构化输出你用过哪几种方式？DeepSeek 踩过什么坑？

**一句话**：强类型场景用 `withStructuredOutput`，兼容性场景用提示词约束 JSON 再手工解析。DeepSeek 的坑是 LangChain 会误判它支持 `json_schema`。

**可以这样说**：

我项目里有两条路线：

1. `withStructuredOutput(ZodSchema)`：用于意图分类和评审，需要强类型和枚举约束。
2. 提示词要求输出 JSON + `StringOutputParser` + 手工解析：用于几个子 Agent，好处是不依赖 function calling。

**DeepSeek 的坑**：LangChain 有个启发式判断，模型名不以 `gpt-` 开头就认为支持 `json_schema`，于是给 DeepSeek 发了它不支持的 `response_format: { type: 'json_schema' }`，直接 400。修复是显式指定：

```ts
model.withStructuredOutput(schema, { method: 'functionCalling' })
```

这个坑在分类、评审、Supervisor 三处都出现过，所以我把它写进了注释。

**可能追问：解析失败怎么办？**
分类失败降级关键词；抽取或风控解析失败会让整图返回 `failed`，并给出转人工提示。更细的节点级重试我还没做。

**项目落点**：[requirement-analysis-graph.ts](../services/chat/src/llm/graph/requirement-analysis-graph.ts)、[summary-subgraph.ts](../services/chat/src/llm/graph/summary-subgraph.ts)

---

### Q20. 你怎么测试一个 Agent 系统？

**一句话**：用假模型测路径，用假实现测循环闸门，最后用真模型跑验收脚本。

**可以这样说**：

分三层：

1. **单元测试不花 token**：几个子 Agent 都用 `vi.fn()` 假实现，模型也换成假对象，同时支持 `withStructuredOutput`、`invoke`、`bindTools().invoke` 三种调用形态。断言不是看日志，而是给图注入 `onNodeRun` 回调，把实际跑过的节点名收集起来断言。
2. **循环闸门测试**：构造一个永远要求调用工具的假模型，断言 6 轮后一定收口；构造一个永远不通过的 Critic，断言修订次数恰好停在 2 次。这类测试比正常路径更有价值。
3. **真模型验收脚本**：跑固定的意图路由和 ReAct 用例，用退出码表示成功失败。

**缺口也要说**：没有 golden set 回归、没有 LLM-as-judge、没有线上指标看板。改进方向是构造「输入 → 期望意图/关键字段」的数据集做回归门禁。

**项目落点**：[requirement-analysis-graph.spec.ts](../services/chat/src/llm/graph/requirement-analysis-graph.spec.ts)、[test-graph.ts](../services/chat/src/llm/graph/test-graph.ts)

---

### Q21. 这个项目还有什么不足？如果继续做你会先补什么？

**一句话**：能跑通主链路，但离生产还有距离；我会先补可靠性、可观测和评测，而不是继续加功能。

**可以这样说**：

按优先级：

1. **可靠性**：模型调用加超时、重试、熔断；文档处理从「后台直接跑」换成真正的任务队列；图执行加整体超时和取消。
2. **状态与多实例**：`MemorySaver` 换成 Postgres/Redis checkpointer；SSE 在负载均衡下要处理会话粘性或广播。
3. **检索质量**：给 embedding 建 HNSW/IVFFlat 索引；把已实现的混合检索和重排验证后再切默认；补低相似度阈值和引用校验。
4. **安全**：prompt injection 防护、工具最小权限、限流和审计。
5. **可观测与评测**：全链路 trace、延迟和 token 成本看板、golden set 回归。
6. **成本**：小模型做意图分类、大模型做分析；按 token 预算控制历史。

**如果重做会有什么不同？**
我会先定义对外契约和评测集，再选编排方式。Agent 系统最怕的不是跑不通，而是「跑得通但不可评测、不可回归、出了问题说不清哪一步」。

**项目落点**：[observability-resilience-plan.md](./observability-resilience-plan.md)

---

## 附一：30 秒自我介绍模板

> 我做了一个需求分析 Agent 工作台，用户输入软件需求，系统先判断意图，再走「抽取 → 澄清 → 分析 → 风控 → 汇总」的多 Agent 流程，汇总报告还有评审和修订循环。技术上用 NestJS 做后端、LangChain 调模型、LangGraph 编排流程、PostgreSQL 存会话和向量。这个项目让我把 LLM 应用最核心的几件事都实践了一遍：模型无状态下的记忆怎么存、长对话怎么裁剪压缩、RAG 怎么入库和检索、Agent 循环怎么设终止条件，以及流式输出怎么推给前端。

---

## 附二：面试时不要说过头的边界

| 容易说错的说法 | 项目的真实情况 |
| --- | --- |
| 「我用了 LangGraph 的 checkpointer 做记忆」 | 主业务记忆在 PostgreSQL；`MemorySaver` 只在独立教学接口里演示，且是进程内存 |
| 「长对话做了自动摘要」 | 主链路确实接了「裁剪 20 条 + 保留最近 10 条 + 早期摘要」，但摘要有损，重要事实仍可能丢 |
| 「我做了混合检索和重排」 | 代码已实现，但当前配置是 `mode: vector`，默认仍走纯向量基线 |
| 「多专家并行是主流程」 | Supervisor 多专家是独立实验图，主流程的分析节点默认走 Deep Agent，失败可回退 ReAct |
| 「工具有真实业务数据」 | 分析工具目前是 Mock，接真实系统只需替换函数体，schema 不变 |
| 「有完善的评测体系」 | 有单测、假模型、真模型验收脚本；没有 golden set 和线上指标看板 |
| 「做了 prompt injection 防护」 | 目前没有专门防护，是明确的演进点 |

面试里主动划边界，比被追问时露馅更加分。

---

## 附三：建议复习顺序

1. 先看 [agent-basics.md](./agent-basics.md)，把 5 个地基概念用自己的话讲一遍。
2. 再看 [memory-system-guide.md](./memory-system-guide.md) 的第 1、4、5、6 节，重点准备 Q4、Q5。
3. 然后看 [rag-guide.md](./rag-guide.md) 的第 1、4、6、7、8 节，重点准备 Q14、Q15。
4. 最后看 [project-walkthrough.md](./project-walkthrough.md) 的第 0、4 章，能完整讲出「一条消息的旅程」。
5. 想挑战更深的追问，再去看 [interview-qa.md](./interview-qa.md)。
