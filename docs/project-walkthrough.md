# 项目全链路复盘手册（从结构到 Agent 数据流）

这份文档不是「第 N 章教程」，而是一次**整体复盘**。
把散落在 20 多个文件里的知识，重新串成「一个进程、一条请求、一份数据」的完整故事。

已有的逐章笔记在 [langchain-learning-notes.md](langchain-learning-notes.md)（约 2900 行，按章节讲原理）。
本文与它的分工如下。

| 文档           | 回答的问题                               | 适合什么时候看                       |
| -------------- | ---------------------------------------- | ------------------------------------ |
| learning-notes | 这个 API/概念是什么？为什么这么写？      | 学习某个具体知识点                   |
| **本文**       | 整个项目怎么转起来的？数据从哪来到哪去？ | 复盘、串讲、面试前、改动前建立全局观 |

建议的读法（三遍法）如下。

**第一遍只读第 0、4 章**：建立「一条消息的旅程」这个主干。

**第二遍读第 1、2、3、6、7 章**：补齐进程启动、数据模型、分支链路。

**第三遍读第 8、9、10 章**：把概念升级成可复述的知识，并做实验验证。

---

## 0. 三分钟建立坐标

### 0.1 这个项目是什么

一句话：**一个「需求分析 Agent 工作台」**。

用户在网页里描述一条软件需求，后端会做以下几件事。

• 判断这句话是「要分析新需求 / 查已有需求 / 闲聊」；

• 如果是分析，就跑一条多 Agent 流水线：抽取 → 澄清 → 分析（可调工具）→ 风控 → 汇总；

• 汇总环节还会被「评审 Agent」打回重写（最多 2 次）；

• 全程用 SSE 把「当前跑到哪一步」和「最终报告的逐字输出」推给前端；

• 对话、报告、交互状态全部落 PostgreSQL，刷新页面不丢；

• 如果需求信息不足，会返回**可交互组件**（选择卡片 / 表单 / 确认框），用户点完再回到分析链路。

它同时是一个教学项目：每一层都刻意保留了「两种实现」的对照（内存 vs 数据库、固定编排 vs 状态图、ReAct vs Deep Agent），方便理解取舍。

### 0.2 仓库里有五个"角色"

```
d:\project\llm
├─ clients/chat-web          Next.js 16 前端（3002）：登录、会话、流式渲染、组件渲染
├─ services/chat             NestJS 后端（4001）：鉴权、会话、RAG、Agent 编排、SSE
├─ services/mcp-requirement  独立 MCP Server 子进程：需求完整性/复杂度/冲突/用户故事工具
├─ packages/contracts        跨端共享的最小契约（如 RequirementResult）
└─ infra/compose             Docker 编排（chat / chat-web / postgres(pgvector) 等）
```

根目录用 Bun Workspaces + Turborepo 管多包。
[package.json](../package.json) 的 `workspaces` 决定包边界，[turbo.json](../turbo.json) 决定任务依赖（`build` 依赖上游 `^build`，`dev` 持久化不缓存）。
本地包用 `workspace:*` 互相引用，命名空间是 `@autix`。

### 0.3 全局拓扑

```
浏览器 (Next.js :3002)
   │  fetch + Bearer JWT + ReadableStream(SSE)
   ▼
NestJS chat (:4001)
   ├─ AuthModule ──────────── JWT 签发/校验（scrypt 存密码）
   ├─ ConversationModule ──── 会话/消息/统一分析入口/交互流程
   │     ├─ AdvancedAnalysisService（总装线）
   │     ├─ OrchestratorService（多 Agent 编排）
   │     └─ ConversationInteractionService（组件交互状态机）
   ├─ DocumentModule ──────── 上传/解析/分块/向量化/检索
   ├─ SseModule ───────────── 任务事件（文档处理进度）
   ├─ AdvancedModule ──────── 记忆/文件工具/向量库/Deep Agent
   ├─ LlmModule ───────────── 唯一的 ChatOpenAI 实例
   └─ McpModule ───────────── 拉起子进程 → 把 MCP 工具桥接成 LangChain 工具
   │
   ├─ PostgreSQL + pgvector ── users / conversations / messages / documents / document_chunks / task_events
   └─ MCP Server 子进程 ────── stdio JSON-RPC（4 个工具 + 2 个 resource + 1 个 prompt）
```

### 0.4 两条主链路，先记住名字

| 链路             | 触发                                                             | 核心服务                                                                              | 是否流式                    |
| ---------------- | ---------------------------------------------------------------- | ------------------------------------------------------------------------------------- | --------------------------- |
| **对话分析链路** | `POST /api/conversations/:id/chat/stream`                        | [advanced-analysis.service.ts](../services/chat/src/llm/advanced-analysis.service.ts) | 是（step/token/reset/done） |
| **文档摄取链路** | `POST /api/documents/upload` → `POST /api/documents/:id/process` | [chunk.service.ts](../services/chat/src/document/chunk.service.ts)                    | 是（task 事件）             |

两条链路在「检索」处交汇：文档链路把内容变成 `document_chunks.embedding`，对话链路在分析前用 pgvector 查它。

---

## 1. 项目结构：按「变更原因」分层

看目录不要按字母看，要按「谁会因为什么原因改」看。

### 1.1 后端目录 → 职责

| 目录/文件                                                             | 职责                                               | 什么时候会改它           |
| --------------------------------------------------------------------- | -------------------------------------------------- | ------------------------ |
| [main.ts](../services/chat/src/main.ts)                               | 进程入口：加载 env、建 Nest 应用、CORS、监听 4001  | 端口、跨域、全局中间件   |
| [app.module.ts](../services/chat/src/app.module.ts)                   | 根模块：把所有能力模块挂到同一进程                 | 新增一个顶层能力         |
| [llm/llm.module.ts](../services/chat/src/llm/llm.module.ts)           | 基础能力：配置、模型、最基础的链                   | 换模型、换配置结构       |
| [llm/advanced.module.ts](../services/chat/src/llm/advanced.module.ts) | 高级能力：记忆、文件、向量、Deep Agent、编排       | 新增 Agent 能力          |
| [llm/graph/](../services/chat/src/llm/graph)                          | LangGraph 状态图：主图 + 两个子图 + 实验性多专家图 | 改流程形状               |
| [llm/agents/](../services/chat/src/llm/agents)                        | 五个子 Agent、编排服务、Deep Agent 执行器          | 改 Agent 职责/提示词契约 |
| [llm/prompts/](../services/chat/src/llm/prompts)                      | 提示词模板（业务契约）                             | 改文案/输出 JSON 结构    |
| [llm/tools/](../services/chat/src/llm/tools)                          | 工具实现（分析工具是 Mock，业务工具会写磁盘）      | 接真实系统               |
| [llm/ui-protocol/](../services/chat/src/llm/ui-protocol)              | 「模型生成界面」的协议：类型 + Zod + 状态机        | 新增组件类型             |
| [conversation/](../services/chat/src/conversation)                    | 会话 HTTP 边界 + 统一分析入口 + 交互编排           | 改接口契约               |
| [document/](../services/chat/src/document)                            | 上传、解析、分块、嵌入、检索                       | 改 RAG 策略              |
| [message/](../services/chat/src/message)                              | messages 表读写 + LangChain 历史适配               | 改消息存储               |
| [sse/](../services/chat/src/sse)                                      | 任务事件持久化 + 实时推送 + 定时清理               | 改通知机制               |
| [mcp/](../services/chat/src/mcp)                                      | MCP 客户端与 LangChain 桥接                        | 接新的 MCP Server        |
| [prisma/](../services/chat/src/prisma)                                | 数据库连接生命周期                                 | 换数据库                 |
| `prisma/schema.prisma`                                                | 数据模型唯一事实来源                               | 改表结构                 |

### 1.2 模块依赖图（NestJS DI 视角）

```
AppModule
├─ ScheduleModule.forRoot()        // SseService 的 @Cron 需要它
├─ LlmModule
│    providers: LANGCHAIN_CONFIG, CHAT_MODEL, REQUIREMENT_CHAIN,
│               LlmService, RequirementService, UIFlowService
│    exports:   CHAT_MODEL, LANGCHAIN_CONFIG, LlmService,
│               RequirementService, UIFlowService
├─ AdvancedModule  imports: LlmModule, McpModule
│    providers: SUB_AGENTS, RunnableMemoryService, FilesystemService,
│               EmbeddingService, VectorStoreService,
│               DeepAnalysisService, OrchestratorService
│    exports:   同上（除 DeepAnalysisService）
├─ PrismaModule (@Global)
├─ AuthModule
├─ ConversationModule  imports: Auth, Advanced, Document, Llm, Message
│    providers: ConversationService, AdvancedAnalysisService,
│               ConversationInteractionService
├─ DocumentModule  imports: Auth, Advanced, Sse
│    providers: DocumentService, ChunkService,
│               DocumentEmbeddingService, SearchService
└─ SseModule
```

### 1.3 三个「为什么放在这里」的关键决策

**(1) 为什么 `AdvancedAnalysisService` 不在 `AdvancedModule` 里？**

它要同时依赖以下两者。

• `AdvancedModule.OrchestratorService`

• `DocumentModule.SearchService`

而 `DocumentModule` 为了复用嵌入模型已经 `import AdvancedModule`。
如果 `AdvancedModule` 再反向 `import DocumentModule`，就是**循环依赖**。
于是把「总装点」下移到 `ConversationModule`——它本来就站在业务入口，向下依赖两者天然合理。
见 [conversation.module.ts](../services/chat/src/conversation/conversation.module.ts) 顶部注释。

**(2) 为什么所有模型都必须来自同一个 `CHAT_MODEL` 令牌？**

`CHAT_MODEL` 在 [llm.module.ts](../services/chat/src/llm/llm.module.ts) 用 `useFactory` 构建一次，`AdvancedModule` 只是 `imports: [LlmModule]` 复用。
如果两边各注册一次，会出现三个问题。

• 会有两套配置、两份连接池；

• `RunnableMemoryService` 会持有两个互不相干的 `MemorySaver`，同一段对话在不同入口读到不同历史；

• 测试无法用一个假模型替换全部调用。

**(3) 为什么 `PrismaService` 不用在每个模块 import？**

`PrismaModule` 标了 `@Global()`，全局只注册一次，连接生命周期挂在应用启动/关闭上。

---

## 2. 启动期：进程里到底发生了什么

### 2.1 启动顺序（很容易被忽略的一章）

```
bun run dev (services/chat)
  │
  ├─ 1. 静态 import 全部先于模块体执行
  │      import 'reflect-metadata'   // 装饰器元数据，Nest 的前提
  │      import 'dotenv/config'      // 把 .env 灌进 process.env
  │      （源码里 dotenv 写在文件下方，但 ESM 会先执行所有 import，
  │        所以它一定早于 bootstrap() 里的 loadLangChainConfig()）
  ├─ 2. NestFactory.create(AppModule)
  │      ├─ 实例化 LlmModule 的 CHAT_MODEL → 读 langchain.yaml + 校验 env
  │      │    （缺 OPENAI_API_KEY / OPENAI_BASE_URL 会直接启动失败）
  │      ├─ McpModule 的 MCP_TOOLS 异步工厂：spawn 子进程 → MCP 握手
  │      │    → listTools → 桥接成 LangChain 工具（失败只告警，返回 []，不阻断启动）
  │      └─ AdvancedModule 的 DeepAnalysisService 构造：编译一次 Deep Agent 图，进程内复用
  ├─ 3. app.enableCors({ origin: CORS_ORIGIN ?? 'http://localhost:3002' })
  └─ 4. listen(PORT ?? 4001)
```

**踩坑提醒**：`import 'dotenv/config'` 写在其它 import 之后，语法上仍在 `bootstrap()` 执行前完成；但如果把它挪进某个函数里懒加载，`getApiKeys(process.env)` 就会读不到值。见 [main.ts](../services/chat/src/main.ts)。

### 2.2 全项目的「单例清单」

| 单例            | 令牌/类                     | 创建位置                                                                                      | 为什么必须唯一               |
| --------------- | --------------------------- | --------------------------------------------------------------------------------------------- | ---------------------------- |
| 配置            | `LANGCHAIN_CONFIG`          | `loadLangChainConfig()`                                                                       | 启动期强校验，避免运行期才炸 |
| 模型            | `CHAT_MODEL`                | [model.factory.ts](../services/chat/src/llm/model.factory.ts)                                 | 所有节点共享配置             |
| 五个子 Agent    | `SUB_AGENTS`                | [sub-agents.ts](../services/chat/src/llm/agents/sub-agents.ts)                                | 共享模型，各自持有提示词     |
| 嵌入模型        | `EmbeddingService`          | [llm/embedding/embedding.service.ts](../services/chat/src/llm/embedding/embedding.service.ts) | 本地 ONNX 模型加载成本高     |
| 会话 checkpoint | `MemorySaver`（字段）       | [runnable-memory.service.ts](../services/chat/src/llm/memory/runnable-memory.service.ts)      | 两个图共享同一份历史         |
| Deep Agent 图   | `DeepAnalysisService.agent` | 构造函数                                                                                      | 编译成本高                   |
| MCP 工具清单    | `MCP_TOOLS`                 | McpModule 异步工厂                                                                            | 启动期握手一次               |

### 2.3 配置：参数与密钥分离

[langchain.yaml](../services/chat/config/langchain.yaml) 放**非敏感、可进 Git** 的参数。

```yaml
llm:
  model: deepseek-chat
  temperature: 0.7
  maxTokens: 2048
retrieval:
  enabled: false
  topK: 4
tools:
  enabled: false
features:
  stream: true
  batch: true
  deepAnalysis: true # ← 决定 analysisStep 用 Deep Agent 还是内置 ReAct 子图
```

`.env` 放密钥：`OPENAI_API_KEY`、`OPENAI_BASE_URL`（DeepSeek 兼容接口）。
[load-langchain-config.ts](../services/chat/src/config/load-langchain-config.ts) 的职责是把 YAML 当**不可信输入**，逐字段做类型/取值范围校验，缺一个就抛错。

**注意一个当前实现细节**：`retrieval.enabled=true` 时会强制要求 `EMBEDDING_API_KEY / VECTOR_DB_URL / VECTOR_DB_API_KEY`，而项目实际走的是**本地嵌入 + pgvector**，并不需要云端向量库。这组校验是早期设计的遗留，所以默认配置里 `retrieval.enabled: false`。读代码时不要把「配置项」误当成「运行时依赖」。

---

## 3. 数据层：五张表如何承载一次对话

见 [schema.prisma](../services/chat/prisma/schema.prisma)。

```
users 1 ──< conversations 1 ──< messages
  │                │
  │                └── interactionState (JSONB, 可空)
  │
  ├──< documents 1 ──< document_chunks (embedding vector)
  └──< task_events (taskType + taskId)
```

### 3.1 三张核心表

**Conversation**：`id / userId / title / createdAt / updatedAt / interactionState`

• `userId` **刻意不加外键**：删用户不级联清空业务数据，未来接 SSO 也不改表。

• `interactionState` 用可空 JSON 存「进行中的交互流程」，1 个会话至多 1 条，无需 join。

**Message**：`id / conversationId / role(USER|ASSISTANT) / content / metadata(JSON?) / createdAt`

• `metadata` 用来装 **UI 组件**（`{ components: UIResponse[] }`），所以刷新后组件能原样回放。

• `conversationId` 有外键 + `ON DELETE CASCADE`：删会话自动清消息。

• 只有两种角色：system prompt 是「每次请求即时拼的前缀」，不该被持久化。

**DocumentChunk**：`documentId / content / chunkIndex / embedding Unsupported("vector")`

• Prisma 不能原生表达 pgvector 类型，所以用 `Unsupported` + 原生 SQL `$queryRaw/$executeRaw`。

• 维度不写死在 schema 里，方便换嵌入模型。

### 3.2 两个容易忽略的写入细节

**(1) 写消息时为什么要 `$transaction` 里顺手 touch 会话？**

`Conversation.updatedAt` 的 `@updatedAt` 只在**会话行本身被更新**时生效；插子表消息不会触发。
所以在 [message.service.ts](../services/chat/src/message/message.service.ts) 里把「插消息 + 更新会话时间」放进一个批量事务，
否则侧栏「最近活跃」排序不会变。

**(2) 清空交互状态为什么用 `Prisma.DbNull` 而不是 `null`？**

JSONB 列里，数据库 NULL 和 JSON 的 `null` 语义不同。
写成 JSON null 后，`interactionState == null` 的存在性判断仍可能误判为「有流程」。
见 [conversation.service.ts](../services/chat/src/conversation/conversation.service.ts)。

---

## 4. 主链路：一条消息的完整旅程

这是全文最重要的一章。建议对照代码走一遍。

### 4.0 全景时序

```
用户输入「帮我分析 REQ-20240315-001：开发在线问卷系统」
  │
  ▼ 前端 handleSend（乐观渲染用户气泡）
POST /api/conversations/:id/chat/stream   { input }
  │
  ├─ JwtAuthGuard.canActivate            → request.user = { userId }
  ├─ ConversationService.findById         → 404 / 403 归属校验
  ├─ input 非空校验
  ├─ 写 SSE 响应头 + flushHeaders
  ├─ request.on('close') → clientClosed = true（只停推送，不取消分析）
  │
  ▼ AdvancedAnalysisService.analyze(userId, conversationId, input, {stream,onStep})
  │
  ├─ 1) new DbChatMessageHistory(...).getMessages()      读历史 BaseMessage[]
  ├─ 2) SearchService.similaritySearch(input, userId, 3) 检索本人文档
  ├─ 3) buildAnalysisInput(history, input)               历史 + "--- 本轮任务 ---"
  ├─ 4) OrchestratorService.orchestrate(...)
  │       ├─ buildAnalysisInputWithContext(input, docs)  追加「参考文档（需求优先）」
  │       ├─ createAnalysisGraph(...)                    每次请求编译图
  │       └─ graph.invoke({ messages:[HumanMessage] })
  │             classifier → extract → clarify → analysis → risk → summary
  │             （每个节点完成 → onStep → SSE event: step）
  │             （summary 的 actor/refine → onToken → SSE event: token）
  │             （refine 前 → onReset → SSE event: reset）
  ├─ 5) buildConclusion(result) → reply
  ├─ 6) 写 messages：用户原文 + 助手 reply（有组件则写 metadata）
  └─ 返回 AdvancedAnalysisResult
  │
  ├─ ConversationInteractionService.syncInteractionState
  ├─ SSE event: done  (完整 result)
  └─ response.end()
  │
  ▼ 前端：done 后重新 GET /messages 对齐数据库 → 清空 streamingText
```

### 4.1 入口与鉴权（HTTP 边界只做三件事）

见 [conversation.controller.ts](../services/chat/src/conversation/conversation.controller.ts)。

• **认证**：类上 `@UseGuards(JwtAuthGuard)`，token 来源是 `Authorization: Bearer`，兜底允许 `?token=`（给原生 EventSource 用）。
  开发期若 `NODE_ENV!=production && AUTH_DEV_BYPASS=true` 且**没带 token**，会自动以 admin 身份放行。

• **授权**：`findById(conversationId, userId)` 区分 404（不存在）与 403（不是你的）。

• **入参校验**：`input` 去空格后不能为空。

其余全部下沉到 service。这是「Controller 只做 HTTP，业务在 Service」的标准切法。

### 4.2 `analyze()` 的六步（总装线）

代码：[advanced-analysis.service.ts](../services/chat/src/llm/advanced-analysis.service.ts)。

| 步骤 | 动作              | 关键设计                                                                          |
| ---- | ----------------- | --------------------------------------------------------------------------------- |
| 1    | 读持久化历史      | `DbChatMessageHistory` 不缓存，每次实时查库                                       |
| 2    | 语义检索          | `topK=3`；`userId` 来自 JWT，SQL 层过滤                                           |
| 3    | 拼历史 + 本轮输入 | 历史带「用户/助手」角色标记，本轮用分隔线突出                                     |
| 4    | 多 Agent 编排     | 检索上下文作为独立参数传入，由编排层统一并入                                      |
| 5    | 落库              | 用户侧存**原始 input**，不存拼好的 analysisInput                                  |
| 6    | 返回              | 扁平结构：`report / reply / usedAgents / steps / retrievedDocuments / components` |

两个特别值得记住的取舍如下。

• **存原始输入，不存拼接后的上下文**：存储层记录「对话事实」；拼接副本只服务本次请求，否则历史会一轮轮自我复制、越滚越大。

• **结论直接落库，不再调模型复述**：报告已经在手上，再生成一次既费 token，又可能生成一份不一致的版本。

### 4.3 编排层：图是内部实现，契约才是对外接口

[orchestrator.service.ts](../services/chat/src/llm/agents/orchestrator.service.ts) 只做三件事。

• 把检索上下文并入需求输入（并显式声明「需求优先于参考文档」）；

• 根据 `features.deepAnalysis` 决定 `analysisStep` 用谁执行；

• 把图的终态映射成稳定的 `OrchestratorResult`。

**为什么不让调用方直接跑图？** 因为图会变（加节点、换子图），但 `status / report / steps / usedAgents / intent / toolLoopCount` 这些字段是对外契约。薄薄一层服务把「形状」和「契约」隔开。

**节点观测怎么上报？** 用**回调旁路**而不是塞进 State。

• State 只放业务字段；

• 每个节点包一层 `wrapNode`，成功后回调 `{agent,status,durationMs}`；

• Orchestrator 收到后先落本地 `steps`，再 `onStep()` 推 SSE。SSE 写失败也不影响结果完整性。

### 4.4 主图：一张带条件分叉的状态图

代码：[requirement-analysis-graph.ts](../services/chat/src/llm/graph/requirement-analysis-graph.ts)。

```
                         ┌─(analyze)─ extractStep → clarifyStep → analysisStep
START → classifier ──────┤                → riskStep → summaryStep → END
                         ├─(query)──── queryHandler ────────────────→ END
                         └─(chat)───── chatHandler ─────────────────→ END
```

**State 里有什么**

| 字段                             | 类型                         | 谁写         | 说明                                    |
| -------------------------------- | ---------------------------- | ------------ | --------------------------------------- |
| `messages`                       | `BaseMessage[]`              | 入口         | `MessagesAnnotation` 的**追加** reducer |
| `intent`                         | `'analyze'\|'query'\|'chat'` | classifier   | 覆盖型 + 默认 analyze                   |
| `extracted`                      | 对象                         | extractStep  | 抽取结果                                |
| `clarified`                      | 对象                         | clarifyStep  | 是否需澄清 + 问题                       |
| `analysisResult`                 | string                       | analysisStep | 子图产出的 Markdown                     |
| `toolLoopCount`                  | number                       | analysisStep | 工具轮次，与子图共享                    |
| `risk`                           | 对象                         | riskStep     | 风险清单                                |
| `summary`                        | string                       | summaryStep  | 最终报告                                |
| `critique` / `reviseCount`       | string / number              | summaryStep  | Critic-Refine 共享键                    |
| `queryResponse` / `chatResponse` | string                       | 直答节点     | 兼容旧接口也写 `summary`                |
| `activeExperts` / 四个 `*Result` | —                            | （预留）     | 为多专家子图预留的共享键                |

两个 LangGraph v1.4 的实操坑，代码里都写死了。

• **节点名不能等于状态字段名**。状态里有 `risk`/`summary`，所以节点叫 `riskStep`/`summaryStep`。

• **`Annotation<T>({ default })` 单独用不生效**，必须配 reducer；所以默认值字段都显式写了「后写覆盖」reducer + default。

**classifier 的降级策略**

• 首选：`model.withStructuredOutput(schema, { method: 'functionCalling' })`；

• 失败：`classifyByKeyword()` 关键词规则兜底，保证流程不断。

**为什么必须显式 `method: 'functionCalling'`？** LangChain 默认按「模型名不以 `gpt-` 开头就认为支持 json_schema」的启发式判断，会对 DeepSeek 发出它不支持的 `response_format: { type: 'json_schema' }`，直接 400。这是本项目最值钱的一条踩坑记录。

**五个子 Agent 的契约**

它们都在 [sub-agents.ts](../services/chat/src/llm/agents/sub-agents.ts) 里用同构的 LCEL 链构建：`prompt | model | StringOutputParser`。

| Agent                                 | 输入                 | 输出                                                     | 职责边界                      |
| ------------------------------------- | -------------------- | -------------------------------------------------------- | ----------------------------- |
| extract                               | `{input}`            | JSON：goal/actors/actions/constraints/entities/scenarios | 只搬运信息，不做判断          |
| clarify                               | `{input, extracted}` | JSON：needsClarification/questions/reasons               | 闸门：信息不足就中止          |
| risk                                  | `{input, extracted}` | JSON：risks[]/overallLevel/focusAreas                    | 风险识别                      |
| analysis（主链已改用子图/Deep Agent） | `messages`           | Markdown 四小节                                          | 功能分解/用户故事/验收/复杂度 |
| summary（主链已改用子图）             | 四份中间产物         | Markdown 报告                                            | 汇总，不引入新需求            |

提示词里 JSON 示例的 `{` `}` 必须写成 `{{` `}}`，否则 `ChatPromptTemplate` 会把它们当变量。见 [requirement.prompts.ts](../services/chat/src/llm/prompts/requirement.prompts.ts)。

为什么统一用 `StringOutputParser` 而不是全部 `withStructuredOutput`？
这是刻意的教学对照：演示「提示词约束 JSON + 手工解析」这条不依赖 function calling 的通用路线，
代价是解析责任在自己身上，所以 `parseJsonOutput` 会剥掉 json 代码围栏（三反引号）、校验顶层必须是对象，失败就抛错交给上层。

### 4.5 `analysisStep` 的三种实现（重点对比）

| 实现              | 入口                                                                                 | 特点                                           | 当前是否默认                  |
| ----------------- | ------------------------------------------------------------------------------------ | ---------------------------------------------- | ----------------------------- |
| 内置 ReAct 子图   | [analysis-subgraph.ts](../services/chat/src/llm/graph/analysis-subgraph.ts)          | `agent ↔ tools` 循环，最多 6 轮                | 否（`deepAnalysis:false` 时） |
| Deep Agent        | [deep-analysis.service.ts](../services/chat/src/llm/agents/deep-analysis.service.ts) | 自主规划 + 可派生子 Agent + 虚拟文件           | **是**（`deepAnalysis:true`） |
| Supervisor 多专家 | [experts.ts](../services/chat/src/llm/graph/experts.ts)                              | supervisor 选专家 → 并行 fan-out → fan-in 聚合 | 否（独立实验图，未接入主链）  |

**ReAct 子图的结构**

```
START → agent ──(有 tool_calls 且 < MAX_TOOL_LOOPS)──→ tools ──┐
          ↑                                                   │
          └───────────────────────────────────────────────────┘
          │
          └──(无 tool_calls 或已达上限)──→ finalize → END
```

• `model.bindTools(tools)` 只把「有哪些工具」告诉模型，不执行；

• `ToolNode` 读取最后一条 AIMessage 的 `tool_calls`，执行并回填 ToolMessage；

• `toolLoopCount` 每进一次 tools +1，达到上限强制 `finalize`，防死循环；

• `finalize` 从后往前找「最后一条有文本的 AI 消息」，跳过只有 tool_calls 的空消息。

**Deep Agent 的能力**

• `createDeepAgent({ model, tools, systemPrompt, subagents:[requirement-researcher] })`，构造期编译一次；

• 子 Agent 上下文隔离，只回事实摘要，判断留给主 Agent；

• 不传 `backend`，用图状态里的虚拟文件，分析环节无磁盘副作用；

• 结果收敛成主图认识的 `{ analysisResult, toolLoopCount }`，主图完全不知道内部发生了什么。

**为什么只替换 analysisStep，不替换整条链？**
extract/clarify/risk/summary 需要确定的结构化输出和硬闸门，固定图更稳；analysis 是「信息不够就查」的开放任务，适合自主 Agent。
这样对外 `status/steps/report` 契约不变，风险被限制在一个节点里。

**Supervisor 多专家（实验图）**

• supervisor 用结构化输出决定 `activeExperts`；

• `routeToExperts` 返回**节点名数组**，LangGraph 在同一 superstep 并行执行（fan-out）；

• 四位专家都指向 aggregator，下一个 superstep 聚合一次（fan-in / barrier）；

• 每位专家只写自己的 `outputField`，不把内部 messages 带出来，避免污染。

### 4.6 `summaryStep`：Critic-Refine 子图

代码：[summary-subgraph.ts](../services/chat/src/llm/graph/summary-subgraph.ts)。

```
START → actor ──→ critic ──(通过 或 reviseCount>=2)──→ END
                    ↑                                   │
                    └──────────(未通过)── refine ────────┘
```

• **actor**：按「报告必需章节」生成初版（摘要/功能分解/冲突分析/复杂度/排期），边生成边 `onToken`；

• **critic**：`withStructuredOutput({pass, critique, issues})`，把「是否通过」变成布尔值；

• **refine**：只改被指出的问题，`onReset()` 先让前端清空初版，再重新流式输出；

• **硬上限**：`MAX_REVISIONS=2`，无条件优先判断，保证一定终止；

• **软约束**：critic 提示词明确「不要过度严格」，防止无限挑刺。

这一节要能讲清一句话：**生成与评审共享同一套验收标准，但终止条件必须由代码兜底，不能交给模型自觉。**

### 4.7 落库与返回

```ts
// 伪代码，对应 analyze() 第 5 步
const reply = buildConclusion(result); // completed→报告 / need_clarification→问题清单 / failed→转人工文案
const components =
  result.status === "need_clarification"
    ? uiFlow.startResponse().components
    : [];

await history.addUserMessage(input); // 存原话
if (components.length > 0) {
  await messageService.addMessage(conversationId, ASSISTANT, reply, {
    components,
  });
} else {
  await history.addMessage(new AIMessage(reply));
}
```

• 有组件时必须绕过 `DbChatMessageHistory`，直接走 `MessageService`，因为后者只存 `response_metadata`，装不下业务组件。

• 编排失败**不抛异常**，而是返回 `status:'failed', fallback:'manual_review'`：上游更关心「要不要转人工」，错误细节在 `steps[]` 里。

### 4.8 SSE：把过程推给前端

服务端 [conversation.controller.ts](../services/chat/src/conversation/conversation.controller.ts) 固定五种命名事件。

| event   | data                               | 前端动作                             |
| ------- | ---------------------------------- | ------------------------------------ |
| `step`  | `{agent,status,durationMs,error?}` | 更新「思考中」文案                   |
| `token` | `{content}`                        | 追加到 streamingText                 |
| `reset` | `{}`                               | 清空 streamingText（报告被打回重写） |
| `done`  | 完整 `AdvancedAnalysisResult`      | 重新拉历史、结束                     |
| `error` | `{message}`                        | 提示错误                             |

帧格式固定为「event + 单行 data + 空行」。

```
event: token
data: {"content":"需求"}

```

`JSON.stringify` 会把换行转义，所以 data 永远单行，前端可以安全地按 `\n\n` 切帧。

写帧有三道防线（客户端已断开 / 响应已结束 / socket 已销毁），否则用户切页后继续 `write` 可能抛 EPIPE 把请求打挂。
响应头里的 `no-transform` / `X-Accel-Buffering: no` 是为了阻止代理缓冲，否则「逐 token」会变成「一次性到达」。

### 4.9 前端如何消费

[api.ts](../clients/chat-web/src/lib/api.ts) 的 `chatStream`：

• `fetch` POST（不用 `EventSource`：它只能 GET，还不能带 Authorization 头）；

• `response.body.getReader()` + `TextDecoder`；

• 缓冲区按 `\n\n` 切帧，**最后半帧留到下一轮**；

• 按 `event:` / `data:` 解析，未知事件直接忽略（向后兼容）；

• `done` 的 payload 作为 Promise 返回值；`error` 事件转成 `ApiError` 抛出；

• 流结束后再 `decoder.decode()` 冲一次残留多字节字符。

[chat/page.tsx](../clients/chat-web/src/app/chat/page.tsx) 三个工程细节：

• **乐观更新**：先画用户气泡；失败则撤回并把内容还原到输入框；

• **流式文本单独存**：`streamingText` 不塞进 `messages`，因为它是「尚未落库的临时内容」；`done` 后统一重拉历史，界面与数据库自然对齐；

• **防串台**：`activeIdRef` 保存「当前真正选中的会话」，迟到的 token/step 一律丢弃。

### 4.10 ★ 数据形态变化表（最容易讲不清的地方）

同一条信息，在链路上换了 7 次形态：

| 阶段     | 形态                                                          | 载体                   |
| -------- | ------------------------------------------------------------- | ---------------------- |
| 用户输入 | 纯字符串                                                      | React state `input`    |
| HTTP     | JSON `{ input }`                                              | fetch body             |
| 鉴权后   | `userId + conversationId + input`                             | Controller 参数        |
| 历史     | `BaseMessage[]`（HumanMessage/AIMessage）                     | `DbChatMessageHistory` |
| 分析输入 | 一段带角色标记和分隔线的**字符串**                            | `buildAnalysisInput`   |
| 图状态   | `RequirementAnalysisState` 对象                               | LangGraph channel      |
| 子 Agent | 渲染后的 `ChatPromptTemplate` → 消息数组 → AIMessage → 字符串 | LCEL 链                |
| 落库     | `messages` 行（role/content/metadata）                        | Prisma                 |
| 推送     | SSE 帧（`event:` + `data:` JSON）                             | Express Response       |
| 前端     | `Message[]` + `streamingText`                                 | React state            |

理解这张表，就理解了「为什么要有 MessageService / DbChatMessageHistory / parseJsonOutput 这些转换层」——每一层都在把自己的数据结构翻译给下一层。

---

## 5. 分支链路 A：query / chat 为什么值得单独设计

很多 Agent 项目会把所有输入都丢进完整流水线，结果一句「你好」也要跑 5 次模型。
这里用 classifier 先分流：

• `query`：查已有需求的状态/报告 → 轻量直答；

• `chat`：寒暄 → 轻量直答；

• `analyze`：才走五步分析链。

直答节点 `runHandler` 的行为：

• 有 `onToken` → `model.stream()` 逐块拼接并推送；

• 无 `onToken` → `model.invoke()` 一次性返回（测试/脚本友好）。

同时写 `summary` 字段，是为了兼容「只读 summary」的旧调用方。
`intent` 也被回传到 `OrchestratorResult`，因为它是判断「这轮到底进没进分析子图」的根因依据：
`toolLoopCount === 0` 既可能是「进了子图但没调工具」，也可能是「根本没进」，必须结合 `intent` 看。

**收益**：省时、省 token、降低「寒暄被当成需求去抽取」的误判。
**代价**：多了一次分类模型调用；所以分类失败时要有关键词降级，保证可用性。

---

## 6. 分支链路 B：澄清 → 组件 → 用户操作 → 再分析

这是「Agent 不只是聊天，还能生成界面」的完整闭环。

### 6.1 触发

`analyze()` 返回 `need_clarification` 时：

• `uiFlow.startResponse()` 生成「选择需求类型」的 selection 组件；

• 组件随 assistant 消息写进 `messages.metadata`；

• `ConversationInteractionService.syncInteractionState()` 把会话状态置为 `{ stage: 'idle' }`（写进 `Conversation.interactionState`）。

### 6.2 状态机（确定性的部分绝不交给模型）

[ui-flow.service.ts](../services/chat/src/llm/ui-protocol/ui-flow.service.ts) 是**无状态纯函数**：

```
idle ──selection──> collecting_details ──form──> confirming ──confirmation(true)──> completed
  ↑                                                    │
  │                                                    └──confirmation(false)──> collecting_details
  └──────────────── action_buttons: create_another ─────────────────────────────────┘
```

关键规则如下。

• 每个阶段只接受固定类型的操作（`EXPECTED_ACTION_TYPE`），旧组件/乱序操作直接拒绝，防止跳步；

• `text` 是例外：不改变阶段，只重渲染当前阶段组件，把用户引导回正轨；

• 单选取 `values[0]`，保证状态唯一；

• 进度条与状态机共用 `REQUIREMENT_STEPS` 常量，不会两处不一致。

为什么不用模型来推进？流程跳转规则是固定的，交给模型只会引入「该确认时又给表单」的不稳定行为。

### 6.3 `/action` 的处理顺序

[conversation-interaction.service.ts](../services/chat/src/conversation/conversation-interaction.service.ts)：

• 从数据库读 `interactionState`；没有流程 → 400（不把孤立点击当作 idle 重开）；

• `uiActionSchema.safeParse` 校验不可信输入；

• `uiFlow.advance()` 推进；非法推进翻译成 400；

• 先写一条 USER 消息（把操作翻译成中文，如「已选择：feature」），再写 ASSISTANT 消息（文本 + 新组件）；

• 若「确认提交且 stage=completed」→ `advancedAnalysis.analyze(收集到的信息)` 出报告，并再次同步状态；

• 返回**该会话完整消息列表**，前端直接整体替换。

为什么返回整段历史？因为一次操作可能触发多 Agent 追加报告，整体替换最不容易出现状态错位。

### 6.4 为什么状态放数据库

• 刷新页面、重启服务、多实例部署都能接着走；

• 前端只允许「最后一条 assistant 消息」里的组件可交互（更早的组件已翻篇），这与服务端的「当前阶段」校验形成双保险。

---

## 7. 分支链路 C：文档上传与 RAG

### 7.1 摄取链路（异步，不阻塞 HTTP）

```
POST /api/documents/upload (multipart, 字段名 file)
  ├─ multer memoryStorage：先读进内存
  ├─ limits.fileSize = 10MB
  ├─ fileFilter：MIME 白名单（text/pdf/docx；doc 放行但解析不支持）
  ▼
DocumentService.upload
  ├─ sanitizeFilename 防路径穿越
  ├─ 落盘 uploads/{userId}/{timestamp}-{name}
  └─ documents 行 status=pending
  ▼
POST /api/documents/:id/process  → 202 Accepted
  ├─ 先置 status=processing
  └─ void chunkService.processDocument(...)   // fire-and-forget
        ├─ 解析：parser.factory 按 MIME 选 text/pdf/docx
        ├─ 分块：RecursiveCharacterTextSplitter(500, overlap 50)，过滤空白
        ├─ 向量化：批量 embed（384 维，mean pooling + L2 归一化）
        ├─ 落库事务：删旧分片 → 逐条 INSERT ::vector → 更新 status=done/chunkCount
        └─ task_events: processing / done / error + SSE 推送
```

几个设计点。

• `processDocument` **对外永不抛错**，所有异常转成 `status=error` 并发事件，否则前端永远停在 processing；

• 落库用事务，保证「删旧/写新/改状态」要么全成要么全滚；重复处理是幂等的（先删旧分片）；

• `documents.status` 的 `processing` 由调用方先置，`ChunkService` 负责收尾，这样 202 能立刻返回。

### 7.2 任务事件：库是正文，推送是快递

见 [sse.service.ts](../services/chat/src/sse/sse.service.ts)。

• **先写 `task_events`，再推 SSE**：写库失败就不推送，避免「历史里查不到的幽灵通知」；

• 连接模型 `Map<userId, Set<Response>>`：同一用户多 Tab 各自一条连接；

• 单个连接推送失败只移除那一条，不影响其它 Tab；

• 定时任务兜底：每 10 分钟回收僵尸连接，每天 3 点清理 30 天前事件。

**注意区分两条 SSE**：`/api/sse/tasks` 是**任务通知**（文档处理进度），`/api/conversations/:id/chat/stream` 是**对话流**（step/token/reset/done）。两者都用 SSE，但业务与生命周期完全不同。

### 7.3 检索如何回流到分析链路

`SearchService.similaritySearch(query, userId, topK)`：

• query → 同一个嵌入模型 → 384 维向量；

• 原生 SQL 查询（核心是 pgvector 的 `<=>` 运算符）。

```sql
SELECT dc."content",
       1 - (dc."embedding" <=> $1::vector) AS score
FROM "document_chunks" dc
JOIN "documents" d ON d."id" = dc."documentId"
WHERE d."userId" = $2
ORDER BY dc."embedding" <=> $1::vector
LIMIT $3
```

• `<=>` 是余弦距离（越小越相似），`1 - 距离` 换成相似度分数（越大越相似），与内存版语义一致；

• `topK` 来自请求体，属于不可信输入：夹到 `1..50`，防止资源放大。

检索结果不会直接混进用户原话，而是单独拼成下面这种格式。

```
【文档片段 1（相似度 0.8231）】
...
```

再在编排层以「参考文档（仅供补充参考；如与需求描述冲突，以需求描述为准）」的段落追加。
**为什么要显式声明优先级？** 检索片段只是「可能相关」，直接混在一起时，模型可能在冲突时采信文档而偏离用户诉求。

### 7.4 两套向量方案要分清

| 方案                | 位置                                                                                  | 用途                                | 持久化                 |
| ------------------- | ------------------------------------------------------------------------------------- | ----------------------------------- | ---------------------- |
| `MemoryVectorStore` | [vector-store.service.ts](../services/chat/src/llm/embedding/vector-store.service.ts) | 第四章教学演示 / `/api/embedding/*` | 进程内存，重启丢       |
| pgvector            | [search.service.ts](../services/chat/src/document/search.service.ts)                  | 真实业务检索                        | PostgreSQL，按用户隔离 |

线上链路用后者；前者只用于理解「向量化 → 入库 → 检索」三步。

---

## 8. 知识重点：12 个必须能讲清的概念

每节给「一句话 / 项目位置 / 为什么 / 误区」。

### 8.1 Runnable 与 LCEL

• **一句话**：LangChain 里一切可调用的东西都是 `Runnable`，`pipe()` 把它们串成 `RunnableSequence`。

• **位置**：[sub-agents.ts](../services/chat/src/llm/agents/sub-agents.ts) 的 `prompt.pipe(model).pipe(new StringOutputParser())`。

• **数据流**：输入变量对象 → 模板渲染成消息数组 → 模型返回 AIMessage → 解析器转字符串。

• **误区**：`pipe` 不是「函数嵌套调用」的语法糖，它保留了 `invoke / stream / batch` 三种执行模式和回调/追踪能力。

### 8.2 Message 协议与 reducer

• **一句话**：`messages` 不是普通数组，而是带 reducer 的 channel；节点只返回**新增**消息，框架负责追加。

• **位置**：`MessagesAnnotation.spec`、`return { messages: [response] }`。

• **误区**：节点返回完整历史会导致每轮翻倍，几轮后爆上下文。

• **覆盖型字段**（intent / critique / reviseCount / toolLoopCount）要显式写 `reducer: (_prev, next) => next`。

### 8.3 `withStructuredOutput` 与 DeepSeek

• **一句话**：把 Zod schema 变成模型可理解的「函数签名 / JSON 模式」，回包再按同一 schema 校验。

• **位置**：classifier、critic。

• **关键坑**：必须 `{ method: 'functionCalling' }`，否则 LangChain 会对 DeepSeek 误发 `json_schema` 导致 400。

• **对照**：五个子 Agent 故意用「提示词约束 JSON + 手工解析」，演示不依赖 function calling 的路线。

### 8.4 `bindTools` / `ToolNode` / ReAct 的区别

• **bindTools**：只告诉模型「有哪些工具」，返回一个新的 Runnable，**不执行**。

• **ToolNode**：官方预置节点，读最后一条 AIMessage 的 `tool_calls`，执行并产出 ToolMessage。

• **ReAct**：`agent → tools → agent` 的循环，直到模型不再要求调用工具。

• **位置**：[analysis.tools.ts](../services/chat/src/llm/tools/analysis.tools.ts) + [analysis-subgraph.ts](../services/chat/src/llm/graph/analysis-subgraph.ts)。

• **工具描述就是协议**：`description` 写「什么时候该调用」，模型完全靠它决策；MCP 工具名陌生时，还要在 system prompt 里补一句人话说明。

### 8.5 LangGraph 的 State / 节点 / 边

• **State**：`Annotation.Root({...})` 定义字段与 reducer，等价于图的「全局变量」。

• **节点**：`async (state) => Partial<State>`，只返回要更新的字段。

• **边**：`addEdge` 固定跳转；`addConditionalEdges` 读 state 返回下一个节点名。

• **约束**：节点名不能等于状态字段名（v1.4）；`START`/`END` 用常量。

• **循环安全**：所有循环都必须有硬上限（`MAX_TOOL_LOOPS=6`、`MAX_REVISIONS=2`）。

### 8.6 子图与状态共享

• **一句话**：只有「主图与子图都定义」的键才会传递；子图内部 messages 不应带出。

• **位置**：analysis 子图共享 `messages / toolLoopCount / analysisResult`；summary 子图共享 7 个键。

• **为什么「在节点内手动 invoke 子图」**：只把收敛后的产物合并回主图，避免子图内部消息重复追加、污染主图。

• **另一条路**：把子图直接 `addNode` 挂上去，框架会按共享键自动传递（experts.ts 的注释里讨论过）。

### 8.7 Critic-Refine（Actor-Critic）

• **一句话**：生成 → 评审 → 不通过则修订 → 复审。

• **为什么需要**：一次生成很难同时满足「章节完整 / 排期含依赖 / 冲突有方案 / 前后一致」。

• **两个保险**：硬上限（`reviseCount >= 2` 强制结束）+ 软约束（critic 提示词「不要过度严格」）。

• **副作用**：修订会整篇重写，所以必须 `onReset` 让前端清空初版。

### 8.8 Supervisor 多专家与 fan-out / fan-in

• **一句话**：主管先选专家，再并行派发，最后聚合。

• **关键机制**：条件边返回**节点名数组** → 同一 superstep 并行；多个专家指向同一聚合节点 → 下一 superstep 只执行一次（barrier）。

• **要点**：未选中的专家不执行、不耗 token；每个专家只写自己的输出字段。

• **现状**：`experts.ts` 是独立实验图，未接入主链路；主链路用 ReAct / Deep Agent。

### 8.9 上下文工程的三层

| 层     | 做什么                                      | 项目位置                                                                                  | 是否接入主链   |
| ------ | ------------------------------------------- | ----------------------------------------------------------------------------------------- | -------------- |
| 持久化 | 存全部对话事实                              | `DbChatMessageHistory` + messages 表                                                      | 是             |
| 裁剪   | 按条数滑窗，保留 system，清理孤儿 tool 消息 | [message-trimmer.ts](../services/chat/src/llm/context/message-trimmer.ts)                 | 否（单测覆盖） |
| 压缩   | 早期消息总结成 `[对话摘要]`                 | [conversation-compressor.ts](../services/chat/src/llm/context/conversation-compressor.ts) | 否（单测覆盖） |

• **裁剪 vs 压缩**：裁剪零成本但直接遗忘；压缩有模型成本但保住语义。文档要求「先裁剪、再压缩」。

• **孤儿 tool 消息**：OpenAI/Anthropic 协议要求 ToolMessage 的 `tool_call_id` 必须能对上 AIMessage 的 `tool_calls`，滑动窗口切一半会 400。清理策略是「全有或全无」。

• **另一个实现**：`RunnableMemoryService` 用 `trimMessages(maxTokens=2000, strategy:'last', startOn:'human')` + 本地 token 估算（不传模型，避免 DeepSeek 模型名不在 tiktoken 表里刷警告）。

• **现状提醒**：主分析链路目前是「读全量历史直接拼」，没有接裁剪/压缩。真实长对话会膨胀，这是一个明确的演进点（接 `trimMessagesForContext` 即可，接口已经就绪）。

### 8.10 RAG 的四个关键数字/选择

• **chunkSize=500 / overlap=50**：太小信息不足，太大语义被稀释；重叠防止关键句被切在边界。

• **384 维**：`Xenova/paraphrase-multilingual-MiniLM-L12-v2`，mean pooling + L2 归一化；归一化后余弦相似度等价于点积。

• **topK=3（对话检索）/ 5（`SearchService` 未传时的默认值）/ 上限 50**：越多 token 越贵，还会引入噪声。

• **用户隔离下沉到 SQL**：`JOIN documents WHERE userId = $2`，而不是应用层过滤，避免某个入口漏判。

### 8.11 流式输出的三层

• **模型层**：`model.stream()` 产出 chunk；

• **编排层**：回调旁路 `AnalysisStreamSink { onToken, onReset }`，不放进 State；

• **传输层**：SSE 命名事件 + 三道防线 + 防代理缓冲；前端用 fetch 流而非 EventSource。

**只流最终回答**：query/chat 直答、summary 的 actor/refine。
extract/clarify/analysis/risk 的中间产物不流，避免多路 token 混杂。

### 8.12 工程边界：DI、鉴权、事务、幂等

• **DI**：单例用令牌（Symbol）避免字符串冲突；跨模块复用靠 `exports/imports`，不重复 `new`。

• **鉴权**：认证（Guard，你是谁）+ 授权（Service，这资源是不是你的）分离；`userId` 永远来自 JWT，不接受客户端传参。

• **事务**：消息写入 + 会话时间、删旧分片 + 写新分片 + 改状态。

• **幂等**：文档重复处理先删旧分片；清空状态用 `DbNull`。

---

## 9. 设计取舍清单（面试/评审可直接讲）

| 问题           | 项目选择                                                       | 代价                           | 替代方案                     |
| -------------- | -------------------------------------------------------------- | ------------------------------ | ---------------------------- |
| 流程由谁决定   | 固定编排（代码写死）                                           | 灵活性差，不能按需求类型跳步   | 模型动态路由 / Deep Agent    |
| 对话历史存哪   | PostgreSQL                                                     | 每次查库；需要自己做上下文预算 | 内存 MemorySaver / Redis     |
| 需求分析怎么跑 | LangGraph 状态图                                               | 学习成本；节点命名受限         | 手写 if/else 编排            |
| 分析环节用谁   | Deep Agent（可切回 ReAct）                                     | 行为更难预测、token 更多       | 纯 ReAct / Supervisor 多专家 |
| 报告质量怎么保 | Critic-Refine                                                  | 多一次模型调用；可能反复修订   | 只靠提示词 / 人工评审        |
| 长对话怎么办   | 当前全量拼（有裁剪/压缩工具未接）                              | 上下文膨胀                     | trim + summarize             |
| 结构化输出     | classifier/critic 用 function calling；子 Agent 用 JSON 提示词 | 两条路线并存，维护成本         | 全用 structured output       |
| 检索放哪       | pgvector + 用户隔离 SQL                                        | 依赖扩展；需要迁移             | 内存向量库 / 外部向量数据库  |
| 组件怎么下发   | 自定义 UI 协议（type 判别联合）                                | 前后端各维护一份镜像类型       | 纯 Markdown / 服务端渲染     |
| 交互流程谁推进 | 确定性状态机                                                   | 灵活性低                       | 模型生成下一步               |

---

## 10. 复盘检验：12 个问题 + 3 个实验

### 10.1 自测题（先答，再看参考答案）

• **1.** 一条消息从浏览器到模型，一共经历了哪些「数据形态」？

• **2.** 为什么 `Conversation.userId` 不加外键，而 `Message.conversationId` 加？

• **3.** `classifier` 失败时会发生什么？为什么要有这个降级？

• **4.** `analysisStep` 当前默认走哪条实现？怎么切回另一条？

• **5.** 为什么 `summary` 子图的 `refine` 要先调用 `onReset`？

• **6.** `toolLoopCount` 为什么不能单独用来判断「有没有进分析子图」？

• **7.** `DbChatMessageHistory` 和 `RunnableMemoryService` 有什么区别？

• **8.** 文档处理后端返回 202，前端怎么知道什么时候完成？

• **9.** 为什么检索的用户隔离要写在 SQL 里，而不是查出来再过滤？

• **10.** 为什么 `interactionState` 清空要用 `Prisma.DbNull`？

• **11.** SSE 为什么不用 `EventSource`？服务端做了哪三道防线？

• **12.** `AdvancedAnalysisService` 为什么注册在 `ConversationModule`？

### 参考答案

• **1.** 字符串 → JSON → `BaseMessage[]` → 拼接字符串 → 图 State → 子 Agent 消息数组 → AIMessage/字符串 → DB 行 → SSE JSON → React state。

• **2.** 会话只是「按用户隔离」，不依赖用户生命周期，便于接 SSO、避免删用户级联清业务数据；消息是会话的从属实体，需要级联清理。

• **3.** 退化为关键词分类（查询语义 > 分析语义 > 闲聊 > 需求编号 > 默认 analyze），保证模型不可用/解析失败时流程不中断。

• **4.** 默认 Deep Agent（`features.deepAnalysis: true`）；改成 `false` 回到内置 ReAct 子图。

• **5.** 修订会整篇重写，不清空会让「初版 + 修订版」首尾相接，看起来像两份互相矛盾的报告。

• **6.** `0` 既可能是「进了子图但没调工具」，也可能是「query/chat 根本没进子图」；要结合 `intent === 'analyze'` 判断。

• **7.** 前者是「messages 表的 LangChain 视图」，只存消息、每次实时查库；后者是「LangGraph 图状态 + MemorySaver checkpoint」，按 `thread_id` 存整段状态，进程重启即丢。

• **8.** `GET /api/sse/tasks` 订阅 `task` 事件，或 `GET /api/tasks/history` 查历史；文档本身也可轮询 `GET /api/documents/:id` 的 status。

• **9.** 下沉到数据库能保证所有入口行为一致，避免某个入口忘了过滤造成越权；同时减少应用层数据传输。

• **10.** JSONB 里数据库 NULL 与 JSON null 语义不同，后者会让存在性判断误判为「有流程」。

• **11.** EventSource 只能 GET、不能带 Authorization 头；三道防线是「客户端已断开 / 响应已结束 / socket 已销毁」。

• **12.** 它同时依赖 AdvancedModule 与 DocumentModule，而 DocumentModule 已 import AdvancedModule，放回 AdvancedModule 会形成循环依赖；放会话侧既避免环，也符合「会话是业务入口」。

### 10.2 三个动手实验（比读十遍更有效）

**实验 1：切换分析实现，观察差异**

把 [langchain.yaml](../services/chat/config/langchain.yaml) 的 `features.deepAnalysis` 改成 `false`，重启后发同一条需求。
对比：`steps` 里 analysis 的耗时、日志里 `[analysis-subgraph] 进入节点` 的路径、最终报告结构。

**实验 2：给主图加一个节点**

在 `extractStep` 与 `clarifyStep` 之间插入一个 `normalizeStep`：把 `extracted.constraints` 去重并排序。
要求：不改 State 字段、不改对外契约，只在 `usedAgents` 里多一个 `normalize`。
提示：需要同步扩展 `AnalysisNodeName`、`STEP_LABELS`（前端）。

**实验 3：临时接上上下文裁剪**

在 `AdvancedAnalysisService.analyze` 读历史后加一行：

```ts
const historyMessages = trimMessagesForContext(await history.getMessages(), {
  maxMessages: 20,
});
```

构造一段超过 20 条的对话，观察「早期信息是否丢失」以及 token 成本变化，再决定生产上是否需要配合压缩。

---

## 11. 常见坑速查（按出现频率排序）

| 现象                                      | 根因                                       | 处理                                                    |
| ----------------------------------------- | ------------------------------------------ | ------------------------------------------------------- |
| DeepSeek 返回 400，提示 `response_format` | `withStructuredOutput` 默认走 json_schema  | 显式 `{ method: 'functionCalling' }`                    |
| 启动即报缺 `OPENAI_API_KEY`               | `dotenv` 未在 Nest 启动前加载              | `main.ts` 顶部 `import 'dotenv/config'`                 |
| 前端一直等、页面空白                      | 3002 启动脚本 `wait-on tcp:4001`，后端没起 | 先起 `/api/chat`，或跳过等待                            |
| 图编译报「节点名与状态字段冲突」          | LangGraph v1.4 限制                        | 节点加 `Step` 后缀                                      |
| `Annotation({ default })` 不生效          | 没配 reducer                               | 显式写「后写覆盖」reducer                               |
| 历史越聊越长、token 爆                    | `messages` 追加 reducer + 全量拼历史       | 接裁剪/压缩；控制返回的新增消息                         |
| 模型报 tool 消息不合法                    | 滑动窗口切断了 `tool_call_id` 配对         | 用「全有或全无」清理孤儿 tool 消息                      |
| SSE 不是逐字到达                          | 代理缓冲                                   | `Cache-Control: no-transform` + `X-Accel-Buffering: no` |
| 用户切页后服务端报 EPIPE                  | 继续往已关闭 socket 写                     | 三道防线 + `request.on('close')`                        |
| 会话列表排序不更新                        | 插消息不触发 `@updatedAt`                  | 事务里显式 touch 会话行                                 |
| 删除会话后残留消息                        | 没配级联                                   | `onDelete: Cascade`                                     |
| 文档一直 processing                       | 后台任务抛错未回写                         | `processDocument` 内部 catch 并置 error                 |
| 中文乱码入库                              | 客户端非 UTF-8                             | 入口检测 `U+FFFD` 直接 400                              |
| MCP 工具模型从不调用                      | 工具名陌生、描述太长                       | system prompt 补一句用途摘要                            |
| MCP 连接失败导致服务起不来                | 把可选能力当成了地基                       | 失败只告警，返回空工具数组                              |

---

## 12. 一页速记

```
业务：需求分析 Agent 工作台
前端：Next.js 16（会话/流式/组件渲染）
后端：NestJS + LangChain + LangGraph + Prisma + pgvector
外部：MCP Server 子进程（stdio JSON-RPC）

一条消息：
  鉴权 → 归属校验 → 读历史 → 检索(topK=3) → 拼输入
  → 状态图：classifier →(analyze) extract→clarify→analysis→risk→summary
                              →(query)  queryHandler
                              →(chat)   chatHandler
  → 落库(用户原话 + 报告/组件) → SSE(step/token/reset/done) → 前端重拉历史

三个可替换点：
  analysisStep：ReAct 子图 / Deep Agent（默认）/ Supervisor 多专家（实验）
  历史：PostgreSQL（主）/ MemorySaver（对照）
  向量：pgvector（主）/ MemoryVectorStore（教学）

四条硬规则：
  1) 模型只创建一次（CHAT_MODEL）
  2) 循环必须有硬上限（6 轮工具 / 2 次修订）
  3) 只流最终回答，中间产物不外流
  4) 认证在 Guard，授权在 Service；userId 只信 JWT

最值钱的坑：
  DeepSeek + withStructuredOutput 必须 method:'functionCalling'
```

---

**下一步建议**：如果想把这份复盘变成「自己的知识」，不要重读，直接做第 10.2 节的三个实验，每做完一个，回到第 4.10 节的数据形态表，用自己的话复述一遍数据是怎么变的。
