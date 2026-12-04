# 前端 × AI 集成指南：从一条需求到可交互的流式报告

> 核对日期：2026-11-21。本文以当前源码为准：前端 `clients/chat-web`（Next.js 16），后端 `services/chat`（NestJS）。
> 配套：[项目全链路复盘](./project-walkthrough.md) · [LangChain 与 LangGraph](./langchain-langgraph-guide.md) · [RAG](./rag-guide.md) · [记忆系统](./memory-system-guide.md)。
> 本文只回答一件事：**前端如何配合 AI 工作**。LangGraph 内部怎么编排、提示词怎么写，不在这里展开。
> **重点章节**：第 2 章（SSE 流式渲染）与第 3 章（结构化 UI 协议）是本文的核心，建议精读。

---

## 0. 先建立心智模型

### 0.1 前端在 AI 系统里只做三件事

很多同学一写 AI 前端，就下意识觉得「前端要负责生成答案」。其实在本项目里，前端不生成任何答案，它只负责三件事：

| 职责     | 具体动作                                             | 对应代码                                                                                                                    |
| -------- | ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| **表达** | 把用户输入包装成一次带鉴权的 AI 请求                 | [api.ts](../clients/chat-web/src/lib/api.ts)                                                                                |
| **呈现** | 把「过程」和「结果」分成两种视觉状态，边跑边显示     | [chat/page.tsx](../clients/chat-web/src/app/chat/page.tsx)                                                                  |
| **收集** | 把结构化组件上的用户操作翻译成 `UIAction` 回传后端   | [ComponentRenderer.tsx](../clients/chat-web/src/components/ai-ui/ComponentRenderer.tsx) 与 7 个组件文件                     |

贯穿始终的一条原则：

> **AI 的最终结果永远以服务端落库的结果为准，前端不制造第二份「真相」。**

这条原则会在后文反复出现：流式文本不进消息列表、`done` 之后重新拉历史、组件随消息一起落库。

### 0.2 本项目里的四种 AI 交互形态

不是所有 AI 能力都需要流式，也不同都需要组件。先把四种形态分清楚：

| 形态            | 项目内例子                                          | 传输方式                    | 前端复杂度 | 适用场景                       |
| --------------- | --------------------------------------------------- | --------------------------- | ---------- | ------------------------------ |
| 同步 JSON       | `POST /requirement/extract`                         | 一次请求、一次响应          | 低         | 结果短、不需要过程反馈         |
| 非流式会话      | `POST /api/conversations/:id/chat`                  | JSON                        | 低         | 脚本、测试、降级入口           |
| SSE 流式会话    | `POST /api/conversations/:id/chat/stream`           | `fetch` + `ReadableStream`  | 中         | 长报告、多步骤、需要进度       |
| 结构化 UI 协议  | assistant 消息里的 `metadata.components`            | 随消息 JSON 返回            | 高         | 必须等用户操作才能继续的流程   |

你可以把这份文档理解成「从上往下四层」：

```text
┌────────────────────────────────────────────┐
│ 页面层   chat/page.tsx                     │  状态、乐观更新、竞态、滚动
├────────────────────────────────────────────┤
│ 传输层   lib/api.ts                        │  fetch / SSE 帧解析 / ApiError
├────────────────────────────────────────────┤
│ 协议层   lib/types.ts + @autix/contracts   │  前后端 JSON 形状的镜像
├────────────────────────────────────────────┤
│ 渲染层   components/ai-ui/*                │  协议 → React 组件
└────────────────────────────────────────────┘
```

### 0.3 全局拓扑

```text
浏览器 (Next.js :3002)
   │  fetch + Authorization: Bearer <JWT>
   │  流式时：读 ReadableStream，按 \n\n 切 SSE 帧
   ▼
NestJS chat (:4001)
   ├─ JwtAuthGuard                 → 会话归属校验
   ├─ AdvancedAnalysisService      → 读历史 / 检索 / 多 Agent 编排 / 落库
   ├─ ConversationInteractionService → 交互状态机 + 消息落库
   └─ PostgreSQL                   → conversations / messages(metadata)
```

注意端口：前端 `3002`，后端 `4001`。根目录执行 `bun run dev` 会同时拉起两者（`chat-web` 的 dev 脚本用 `wait-on tcp:4001` 等后端就绪）。

### 0.4 前端文件地图

先建立「哪个文件负责哪一层」的印象，后面读代码就不会迷路。

| 文件                                                                                          | 层级 | 职责                                                         | 什么时候会改               |
| --------------------------------------------------------------------------------------------- | ---- | ------------------------------------------------------------ | -------------------------- |
| [lib/api.ts](../clients/chat-web/src/lib/api.ts)                                              | 传输 | 统一请求、错误翻译、SSE 解析                                 | 接口路径、流式事件变化     |
| [lib/types.ts](../clients/chat-web/src/lib/types.ts)                                          | 协议 | 后端 JSON 形状的镜像类型 + UI 协议                           | 后端响应结构变化           |
| [lib/auth-context.tsx](../clients/chat-web/src/lib/auth-context.tsx)                          | 全局 | token / user / 登录态恢复                                    | 鉴权方案变化               |
| [app/chat/page.tsx](../clients/chat-web/src/app/chat/page.tsx)                                | 页面 | 会话列表、消息区、发送、流式渲染、操作回传                   | 聊天交互变化               |
| [app/requirement/page.tsx](../clients/chat-web/src/app/requirement/page.tsx)                  | 页面 | 同步 AI 抽取的最小示例                                       | 抽取接口变化               |
| [components/ai-ui/ComponentRenderer.tsx](../clients/chat-web/src/components/ai-ui/ComponentRenderer.tsx) | 渲染 | `type → React 组件` 的唯一翻译层                             | 新增组件类型               |
| [components/ai-ui/*.tsx](../clients/chat-web/src/components/ai-ui)                            | 渲染 | 8 种组件的具体实现                                           | 组件视觉/交互变化          |

---

## 1. 传输层：所有 AI 请求的唯一出口

### 1.1 为什么要有 `apiRequest`

[api.ts](../clients/chat-web/src/lib/api.ts) 里的 `apiRequest` 承担了原生 `fetch` 不会替你做的四件事：

```ts
// 简化后的核心逻辑（真实代码见 api.ts）
response = await fetch(`${API_BASE_URL}${path}`, { method, headers, body });
const text = await response.text();
if (!response.ok) throw new ApiError(extractErrorMessage(data, status), status);
return data as T;
```

1. **拼接与鉴权**：统一拼 `baseURL`、序列化 body、按需加 `Authorization`。
2. **网络失败翻译**：`fetch` reject 通常意味着后端没起、端口不对、被 CORS 拦，直接给一句可操作提示。
3. **显式检查状态码**：`fetch` 只有在**网络层失败**时才 reject，`4xx/5xx` 依然会正常 resolve。不检查 `response.ok` 就会把错误响应当成功数据。
4. **错误体归一化**：Nest 的 `message` 可能是字符串，也可能是字符串数组（多个校验错误）。[extractErrorMessage](../clients/chat-web/src/lib/api.ts#L115-L128) 统一拼成一个字符串，页面不用再做类型判断。

这里有一个很值得记住的细节：代码先 `response.text()` 再决定是否 `JSON.parse`。原因是 `DELETE` 等接口可能返回空 body，直接 `response.json()` 会抛错。

### 1.2 `ApiError.status` 为什么重要

```ts
export class ApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = "ApiError";
  }
}
```

页面需要按状态码分支处理：

| 状态码 | 含义                     | 前端应该做什么                     |
| ------ | ------------------------ | ---------------------------------- |
| `0`    | 网络层失败（非 HTTP）    | 提示检查后端是否启动               |
| `400`  | 参数非法 / 状态机拒绝    | 展示后端文案，通常不用自动重试     |
| `401`  | token 失效               | 清空登录态，引导重新登录           |
| `403/404` | 越权 / 资源不存在     | 展示提示，回到列表                 |
| `409`  | 业务冲突（如用户名占用） | 作为业务提示展示                   |
| `500`  | 服务端异常               | 展示提示，允许用户重试             |

对应代码在 [chat/page.tsx 的 handleError](../clients/chat-web/src/app/chat/page.tsx#L109-L119)：`401` 单独分支调用 `logout()`，其余错误进入页面错误条。

### 1.3 为什么流式不用 `EventSource`

这是面试和实际开发里都高频的问题。结论：**用 `fetch` 读流，服务端仍然发标准 SSE 帧。**

| 方案              | 能否 POST | 能否带 Authorization | 断线重连 | 适合本项目吗 |
| ----------------- | --------- | -------------------- | -------- | ------------ |
| 原生 `EventSource` | 否（只能 GET） | 否（不能自定义请求头） | 内置 | 不适合：需要 input body + Bearer token |
| `fetch` + `ReadableStream` | 是 | 是 | 需自己处理 | **本项目采用** |
| WebSocket         | 是 | 可以 | 需自己处理 | 过重：本项目是服务端单向推送 |

服务端 [conversation.controller.ts](../services/chat/src/conversation/conversation.controller.ts#L160-L223) 依然写的是标准 `text/event-stream` 帧，所以将来如果鉴权方式改为 query token，也可以无痛换回 `EventSource`。

### 1.4 `chatStream` 解析器拆解

[chatStream](../clients/chat-web/src/lib/api.ts#L229-L375) 是整个前端最值得逐行读的函数。它做对了六件容易出错的事：

**(1) 建连前错误 vs 建连后错误**

- 建连前（401/404/400）：响应是普通 JSON，按普通接口解析并抛 `ApiError`。
- 建连后（跑到一半失败）：响应头已经是 SSE，只能发 `event: error`，前端在流结束后统一抛错。

**(2) 按 `\n\n` 切帧，半帧留到下次**

```ts
buffer += decoder.decode(value, { stream: true });
const frames = buffer.split("\n\n");
buffer = frames.pop() ?? "";      // 最后一段可能是半帧
for (const frame of frames) handleFrame(frame);
```

一次 `read()` 可能只拿到半帧，也可能一次拿到多帧。`pop()` 把最后一段留到下一轮，是手写 SSE 解析的核心技巧。

**(3) 用 `TextDecoder(..., { stream: true })` 处理多字节字符**

中文一个字符可能跨两个 chunk。`{ stream: true }` 让解码器自己保留不完整字节。流结束后再 `decoder.decode()` 冲一次残留。

**(4) 只认识必要事件，未知事件忽略**

```ts
switch (event) {
  case "token": ...   // 追加文本
  case "reset": ...   // 清空已渲染文本
  case "step":  ...   // 展示进度
  case "done":  ...   // 记录最终完整响应
  case "error": ...   // 记录错误
  default: break;     // 服务端新增事件时，旧前端仍能读完
}
```

这是典型的**向后兼容**写法：后端新增事件类型，不会把旧前端弄崩。

**(5) `done` 必须存在**

流正常结束但没有 `done`，说明连接被提前掐断。这里抛「流式响应提前结束，请重试」，而不是把半截文本当成功。

**(6) `finally` 里 `releaseLock()`**

`ReadableStream` 的 reader 用完必须释放，否则同一响应体不能再次读取，在极端情况下还会泄漏。

### 1.5 SSE 帧长什么样

服务端 [writeSseEvent](../services/chat/src/conversation/conversation.controller.ts#L277-L288) 固定输出：

```text
event: token
data: {"content":"需求"}

event: step
data: {"agent":"extract","status":"succeeded","durationMs":812}

event: done
data: {"reply":"...","components":[],"status":"completed"}

```

关键点：

- `JSON.stringify` 会把内容里的换行转义成 `\n`，所以 **`data` 永远单行**，前端可以放心按 `\n\n` 切帧。
- 事件类型放在 `event:` 行，而不是塞进 `data` 里。前端按事件名分流，解析层不需要先探查判别字段。

### 1.6 手写 SSE 解析的最小正确性清单

如果你要在别的项目复用，至少检查这六条：

- [ ] 按 `\n\n` 切帧，最后半帧留到下一次 read
- [ ] `TextDecoder` 使用 `{ stream: true }`，结束时再 flush 一次
- [ ] 建连前错误按 JSON 处理，建连后错误按 `error` 事件处理
- [ ] 未知事件忽略而不是抛错
- [ ] 没有 `done` 视为失败
- [ ] `finally` 中 `reader.releaseLock()`

---

## 2. 流式渲染层：token 和 step 如何变成界面

### 2.0 先看服务端契约：五个事件

SSE 不是「前端自己编一套协议」，而是服务端先约定好事件。服务端在 [conversation.controller.ts](../services/chat/src/conversation/conversation.controller.ts#L160-L223) 里做了三件事：

1. 写 SSE 响应头：`Content-Type: text/event-stream`、`Cache-Control: no-cache, no-transform`、`X-Accel-Buffering: no`，然后 `flushHeaders()`；
2. 把 `onToken / onReset / onStep` 三个回调翻译成 SSE 帧；
3. 在分析结束后先同步交互状态，再发 `done`，最后 `response.end()`。

五个事件的分工如下：

| 事件    | 谁产生                                                                 | `data` 形状                                              | 频率           | 前端动作                         |
| ------- | ---------------------------------------------------------------------- | -------------------------------------------------------- | -------------- | -------------------------------- |
| `step`  | 每个图节点跑完后由 `wrapNode` → `onStep` → `send('step')`               | `{ agent, status, durationMs, error? }`                   | 每个节点一次   | 更新「思考中」文案               |
| `token` | `summary` 的 actor/refine，或 `query`/`chat` 直答处理器 → `onToken`     | `{ content: string }`                                     | 很多次         | 追加到 `streamingText`           |
| `reset` | `refineNode` 整篇重写前 → `onReset`                                     | `{}`                                                      | 0 或多次       | 清空 `streamingText`             |
| `done`  | 分析结束、交互状态同步之后                                              | 完整 `AdvancedAnalysisResult`                             | 恰好一次       | 记录结束信号，随后重拉历史       |
| `error` | 建连后的异常（响应头已发出，不能再改状态码）                           | `{ message: string }`                                     | 0 或一次       | 流结束后抛错，页面回滚           |

一个典型帧长这样：

```text
event: token
data: {"content":"需求"}

event: step
data: {"agent":"extract","status":"succeeded","durationMs":812}

event: done
data: {"reply":"...","components":[],"status":"completed"}

```

关键约定：`JSON.stringify` 会把内容里的换行转义，所以 **`data` 永远单行**。前端因此可以安全地按 `\n\n` 切帧，不必处理 SSE 规范里的多行 `data` 拼接。

### 2.1 四个状态，各管一件事

[chat/page.tsx](../clients/chat-web/src/app/chat/page.tsx) 把「消息」和「正在生成的内容」刻意分开：

```ts
const [messages, setMessages] = useState<Message[]>([]);        // 已落库的历史
const [streamingText, setStreamingText] = useState("");         // 尚未落库的临时文本
const [activity, setActivity] = useState("");                   // 「思考中」的步骤文案
const [sending, setSending] = useState(false);                  // 本轮是否进行中
```

为什么 `streamingText` 不直接 push 进 `messages`？

- `messages` 里应只放**服务端已持久化**的消息，否则会出现「界面上有、刷新后没了」的幽灵消息；
- 每来一个 token 就改 `messages` 数组，会让整个列表重渲染；
- `done` 之后统一重新拉历史，界面与数据库自然对齐，不需要手工合并两份数据。

### 2.2 `handleSend` 的完整节奏

```text
用户点击发送
  │
  ├─ 1. 生成一条本地占位消息（local- 前缀），立即上屏        ← 乐观更新
  ├─ 2. 清空输入框，sending = true，activity = "正在识别意图…"
  ├─ 3. POST /chat/stream
  │       onToken  → streamingText += chunk
  │       onStep   → activity = "需求抽取完成…"
  │       onReset  → streamingText = ""（Critic 打回重写）
  ├─ 4. await 结束（done 已收到）
  ├─ 5. 如果用户还停在本会话：GET /messages 重拉历史
  ├─ 6. setMessages(历史)，清空 streamingText，刷新会话列表
  └─ 7. 失败：撤回占位消息，把内容还原回输入框
```

对应代码见 [handleSend](../clients/chat-web/src/app/chat/page.tsx#L258-L321)。

**乐观更新的价值**：点击发送后立刻看到自己的气泡，而不是等一个网络往返。**代价**：请求失败必须回滚，否则界面里会留下一条后端根本没存下来的消息。

### 2.3 为什么 `done` 之后还要重新拉历史

`done` 事件里其实已经带了完整结果。但页面仍然选择重新 `GET /messages`，原因是：

| 数据源            | 能拿到什么                                       |
| ----------------- | ------------------------------------------------ |
| `done` payload    | `reply`、`components`、`status`、`steps`……       |
| `GET /messages`   | 真正的消息行，包括 `metadata.components` 和 id  |

只有数据库里的消息才能保证「刷新后原样回放」。所以页面把 `done` 当作「本轮结束信号」，把数据库当作最终状态。这也解释了为什么 `chatStream` 的返回值在页面里没有被直接使用——它的存在是为了给其他调用方一个「完整响应」的出口。

### 2.4 竞态：三个容易踩的坑

**(1) 切换会话后，旧请求的 token 还在回调**

流式回调在请求发出时就被闭包捕获了，里面的 `activeId` 是旧值。页面用 `activeIdRef` 保存最新会话 id：

```ts
onToken: (chunk) => {
  if (activeIdRef.current === conversationId) {
    setStreamingText((prev) => prev + chunk);
  }
}
```

如果不加这个判断，用户切到会话 B 后，会话 A 的迟到 token 会显示在 B 的面板上——俗称「串台」。

**(2) 快速切换会话，消息请求乱序返回**

```ts
let cancelled = false;
api.listMessages(token, activeId)
  .then((list) => { if (!cancelled) setMessages(list); })
  .finally(() => { if (!cancelled) setLoadingMessages(false); });
return () => { cancelled = true; };
```

用户从 A 快速点到 B，A 的响应可能晚于 B 返回。`cancelled` 标记让晚到的响应被丢弃。

**(3) 失败回滚时改错了会话**

请求失败时，只在「用户仍停留在原会话」时才把输入还原回输入框。否则会把另一个会话的输入框内容覆盖掉。

### 2.5 `step` 事件：把后端节点名翻译成人话

后端 `step.agent` 是编排层的逻辑节点名，前端只用于展示进度，**不做业务判断**：

```ts
const STEP_LABELS: Record<string, string> = {
  classifier: "意图识别",
  extract: "需求抽取",
  clarify: "完整性检查",
  analysis: "需求分析",
  risk: "风险评估",
  summary: "报告生成",
  query: "需求查询",
  chat: "回复生成",
};

const label = STEP_LABELS[step.agent] ?? step.agent; // 没跟上就显示英文名
```

这种「有映射就翻译，没有就原样显示」的写法，保证后端新增节点时前端不会崩，只会暂时显示英文名。

### 2.6 `reset`：为什么报告会被清空重写

`summary` 子图里有一个 Critic 节点。如果评审不通过，会触发 refine **整篇重写**。此时后端在重写前调用 `onReset()`，通过 SSE 发出 `event: reset`。前端收到后必须清空 `streamingText`，否则用户会看到「初版 + 修订版」首尾相接，像两份互相矛盾的报告。

### 2.7 自动滚动

消息列表、`sending`、`streamingText` 任一变化，就滚到底部锚点：

```ts
bottomRef.current?.scrollIntoView({ behavior: "smooth" });
```

依赖里必须包含 `streamingText`，否则逐 token 输出时不会跟着滚。

### 2.8 `step` 的真实到达顺序

不同意图走不同节点，前端看到的序列也不同：

| 意图      | 实际跑的节点                                                              | 典型事件序列                                                                 |
| --------- | ------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `analyze` | classifier → extract → clarify → analysis → risk → summary                | `step`×6，其中 summary 阶段夹着大量 `token`（可能还有 `reset` + 新一轮 `token`） |
| `query`   | classifier → queryHandler                                                 | `step classifier` → `token`… → `step query` → `done`                         |
| `chat`    | classifier → chatHandler                                                  | `step classifier` → `token`… → `step chat` → `done`                          |

有三个容易误解的点：

**(1) `analysis` 阶段的中间结论不会流式输出。**

[requirement-analysis-graph.ts](../services/chat/src/llm/graph/requirement-analysis-graph.ts#L334-L341) 构建 analysis 子图时**没有**传 `stream`，只有 summary 子图传了。原因是分析结论是中间产物，不是最终展示内容。所以分析阶段用户只看到 `step analysis` 完成，看不到逐字输出。

**(2) `step summary` 晚于该阶段所有 `token`。**

`wrapNode` 是在节点任务**返回之后**才上报步骤（见 [wrapNode](../services/chat/src/llm/graph/requirement-analysis-graph.ts#L641-L667)）。summary 节点的任务里包含整个 Critic-Refine 子图，所以顺序是：

```text
token…（初版）
reset（评审不通过）
token…（修订版）
step summary  succeeded
done
```

因此**不能用 `step summary` 判断「文本已经输出完」**，只有 `done` 才代表本轮真正结束。

**(3) `query` / `chat` 的 `step` 也可能晚于 token。**

直答节点内部先通过 `model.stream` 逐字输出，等整段生成完，`wrapNode` 才上报 `step query/chat`。前端如果看到文字已经在动、步骤还停在「意图识别」，是正常现象。

### 2.9 一个反直觉现象：澄清时可能先看到报告，再变回问题

这是本项目流式 + 编排组合后最值得注意的行为。

当前状态图是**纯线性**的：`classifier → extract → clarify → analysis → risk → summary`。[orchestrator.service.ts](../services/chat/src/llm/agents/orchestrator.service.ts#L221-L238) 在**整张图跑完之后**才读取 `clarified`，判断是否需要澄清：

```text
图跑完 → clarify 说信息不足 → 丢弃 report，返回 status = need_clarification
```

这意味着用户可能经历：

1. 看到 `step classifier / extract / clarify / analysis / risk`；
2. 看到 summary 开始逐字输出一份完整报告（`token` 持续到达）；
3. 图结束时后端判定「需要澄清」，`done` 里的 `status` 是 `need_clarification`，`report` 是 `null`；
4. 前端 `done` 后重新拉历史，`streamingText` 被清空，界面只剩澄清问题 + 选择卡片。

于是视觉上像「报告刚写完就消失了」。

这不是前端 bug，而是**当前编排顺序的取舍**：图保持线性、结构简单、每个节点行为可预测；代价是澄清场景也会先跑完分析和汇总，浪费一部分 token。若要优化，可以在 clarify 后加条件边短路，但这会改变图的形状与测试预期，属于后端改动，前端消费方式不用变（仍然认 `done` 的 `status`）。

这个例子也再次说明：**前端渲染的流式文本是临时预览，`done` + 数据库才是最终结果。**

### 2.10 客户端断开之后，后端还在跑

SSE 是长连接，但「用户关掉页面」不等于「分析被取消」。服务端的处理是：

```ts
request.on('close', () => { clientClosed = true; });
```

`clientClosed` 只影响 `send()`（不再往已关闭的 socket 写），**不会中断 `advancedAnalysis.analyze()`**。原因是：如果中途取消，消息表会留下「用户说了但助手没回复」的半轮数据，破坏会话完整性。

对前端的实际影响：

| 用户行为                 | 后端                         | 用户回来看到                     |
| ------------------------ | ---------------------------- | -------------------------------- |
| 流式过程中切到别的会话   | 继续跑完并落库               | 原会话里有完整结果               |
| 流式过程中刷新页面       | 继续跑完并落库               | 重新进入会话后历史完整           |
| 流式过程中关闭标签页     | 继续跑完并落库               | 下次打开仍能看到结果             |

写 SSE 帧时还有三道防线，避免向已断开的连接写数据导致 `EPIPE`：

```ts
if (isClosed() || response.writableEnded || response.destroyed) return;
```

如果将来确实需要「用户取消就停止生成」，应该用 `AbortController` 主动取消请求，并让后端在 `close` 时同时取消分析任务；当前项目没有做这件事。

### 2.11 错误与边界：每种情况界面应该怎样

| 场景                                   | 前端收到什么                         | 页面行为                                       |
| -------------------------------------- | ------------------------------------ | ---------------------------------------------- |
| 后端没启动 / CORS 拦截                 | `fetch` reject                       | `ApiError(status=0)`，提示检查后端             |
| 401 / 404 / 400（建连前）              | 普通 JSON                            | 按普通接口抛错；401 触发登出                   |
| 流到一半模型报错（建连后）             | `event: error`                       | 流结束后抛错，撤回乐观消息、还原输入框         |
| 流正常结束但没有 `done`                | 无 `done` payload                    | 抛「流式响应提前结束，请重试」                 |
| 浏览器不支持 `response.body`           | 无 body                              | 抛「当前浏览器不支持流式响应」                 |
| 模型很快，几乎一次性返回               | 少量 `token` + `done`                | 正常走完，只是没有明显的打字机效果             |
| `done` 里 `reply` 为空                 | 合法但空文本                         | 仍然重拉历史，避免界面停在流式残留上           |
| 用户切走后又失败                       | `error` / 异常                       | 不回滚当前会话的界面，只在原会话保持状态       |

### 2.12 流式调试清单

排查「流式不对」时，按这个顺序看，通常三步内能定位：

1. **先确认服务端真的在推**：用 `curl -N -H "Authorization: Bearer <token>" -H "Content-Type: application/json" -d '{"input":"..."}' http://localhost:4001/api/conversations/<id>/chat/stream`，观察是否逐帧输出。如果 `curl` 也是一次性输出，问题在代理缓冲或后端，不在前端。
2. **确认帧边界**：DevTools → Network → 该请求 → EventStream（或 Response），看是否有 `event:` / `data:` / 空行三段结构。
3. **确认 `done` 到达**：没有 `done` 就是连接被提前关闭，优先查后端是否在 `finally` 前 `send('done')`、以及 `writeSseEvent` 是否被 `clientClosed` 提前拦掉。
4. **确认渲染层**：`streamingText` 有没有在增长；`activity` 是否被 `step` 更新；`done` 后是否重拉了 `/messages`。
5. **确认不是竞态**：切会话测试、快速连点测试、失败回滚测试。

---

## 3. 结构化 UI 协议：让模型「生成界面」

### 3.0 先看一条真实消息长什么样

协议最终落在 `messages` 表的一行里，序列化到前端大致是：

```json
{
  "id": "2b1f...",
  "role": "ASSISTANT",
  "content": "需要补充以下信息后才能继续分析：\n1. 这个功能面向哪些用户角色？\n2. 期望上线时间是什么时候？",
  "metadata": {
    "components": [
      {
        "type": "selection",
        "id": "requirement-type",
        "title": "请选择需求类型",
        "description": "不同类型对应不同的后续处理流程",
        "multiple": false,
        "options": [
          { "value": "feature", "label": "新功能需求", "description": "增加全新的业务功能" },
          { "value": "improvement", "label": "功能优化", "description": "改进已有功能的体验或性能" }
        ],
        "submitLabel": "下一步"
      }
    ]
  },
  "createdAt": "2026-11-21T10:00:00.000Z"
}
```

一条消息被拆成两部分：

| 字段                | 内容                                             | 谁渲染                                   |
| ------------------- | ------------------------------------------------ | ---------------------------------------- |
| `content`           | 自然语言：澄清问题、报告全文、操作回显           | 消息气泡                                 |
| `metadata.components` | 结构化组件数组                                 | `ComponentRenderer` 逐个分发             |

理解这个形状，后面的「落库」「回放」「回传」就都能串起来了。

### 3.1 纯文本的天花板

普通对话接口只能返回一段字符串。但真实业务经常需要：

- 「请选择需求类型」→ 单选卡片
- 「请补充需求详情」→ 动态表单
- 「确认提交吗？」→ 确认框
- 「当前进度」→ 步骤条
- 「最近需求」→ 表格

如果让模型返回 Markdown 再解析，前端要面对的是一堆不稳定的字符串格式。本项目的做法是：**把「模型可以返回哪些界面」定义成一套显式协议。**

### 3.2 协议的三层结构

后端 [ui-protocol](../services/chat/src/llm/ui-protocol) 目录用三个文件描述同一件事：

| 文件                                                         | 角色                     | 给谁看                       |
| ------------------------------------------------------------ | ------------------------ | ---------------------------- |
| [ui-types.ts](../services/chat/src/llm/ui-protocol/ui-types.ts)     | 手写 TypeScript 契约     | 人（前端/后端开发者）        |
| [ui-schemas.ts](../services/chat/src/llm/ui-protocol/ui-schemas.ts) | Zod Schema               | 运行时（模型结构化输出 + 校验） |
| [ui-flow.service.ts](../services/chat/src/llm/ui-protocol/ui-flow.service.ts) | 确定性状态机 | 流程跳转（不调用模型） |

Zod Schema 在这里有**两个用途**：

1. `withStructuredOutput` 会把它转成 JSON Schema，作为「函数签名」告诉模型必须按此格式返回；
2. 模型回包后，LangChain 用同一份 Schema 解析校验，格式不对直接报错。

而 `ui-schemas.ts` 末尾有一段**编译期断言**，保证 Zod 推导出的类型与手写类型逐字段一致：

```ts
const _uiResponseMatchesTypes = true satisfies MutuallyAssignable<
  z.infer<typeof uiResponseSchema>,
  UIResponse
>;
```

只要有人只改了一边，类型检查就会失败——这是防止协议漂移的关键设计。

> 一个容易混淆的点：`AIUIResponse` 里有一个 `message` 字段，但两条路径对它的消费方式不同。
> - **交互路径**（`POST /:id/action`）：`response.message` 直接作为 assistant 消息的 `content` 落库并展示；
> - **分析路径**（首轮澄清）：assistant 的 `content` 来自 `buildConclusion()` 生成的澄清问题清单，只借用 `startResponse().components`，`startResponse().message` 并不展示。
>
> 所以读代码时不要默认「协议里的 `message` 一定会出现在界面上」，以消息表里实际写入的 `content` 为准。

### 3.3 八种组件一览

| `type`           | 用途                     | 是否交互 | 前端组件                                                                                                                    |
| ---------------- | ------------------------ | -------- | --------------------------------------------------------------------------------------------------------------------------- |
| `text`           | 纯文本 / Markdown        | 否       | 内联在 [ComponentRenderer](../clients/chat-web/src/components/ai-ui/ComponentRenderer.tsx#L40-L47)                          |
| `selection`      | 单选 / 多选卡片          | 是       | [SelectionCard.tsx](../clients/chat-web/src/components/ai-ui/SelectionCard.tsx)                                             |
| `form`           | 动态表单（5 种字段）     | 是       | [DynamicForm.tsx](../clients/chat-web/src/components/ai-ui/DynamicForm.tsx)                                                 |
| `confirmation`   | 有副作用操作前的确认框   | 是       | [ConfirmationDialog.tsx](../clients/chat-web/src/components/ai-ui/ConfirmationDialog.tsx)                                   |
| `card`           | 只读信息卡片             | 否       | [InfoCard.tsx](../clients/chat-web/src/components/ai-ui/InfoCard.tsx)                                                       |
| `steps`          | 步骤进度条               | 否       | [StepsProgress.tsx](../clients/chat-web/src/components/ai-ui/StepsProgress.tsx)                                             |
| `table`          | 数据表格                 | 否       | [DataTable.tsx](../clients/chat-web/src/components/ai-ui/DataTable.tsx)                                                     |
| `action_buttons` | 操作按钮组               | 是       | [ActionButtons.tsx](../clients/chat-web/src/components/ai-ui/ActionButtons.tsx)                                             |

设计上几个值得借鉴的小点：

- **`value` 与 `label` 分离**：回传的是稳定的 `value`，展示文案 `label` 可以随时改。
- **表单字段类型收敛为 5 种**：`input / select / textarea / date / number`。类型收敛才能让前端穷举渲染分支，而不是让模型自由发挥。
- **组件是数组而不是单个**：一次回复可以同时返回 `confirmation + steps`，支持组合表达。
- **展示类组件不接收 `onAction`**：`InfoCard / StepsProgress / DataTable` 结构上就不参与交互，避免误用。

### 3.4 判别式联合 + `switch` 穷举

所有组件都带 `type` 字段，构成 TypeScript 的可辨识联合（discriminated union）。[ComponentRenderer](../clients/chat-web/src/components/ai-ui/ComponentRenderer.tsx) 用 `switch` 分发：

```tsx
switch (response.type) {
  case "text":        return <p>{response.content}</p>;
  case "selection":   return <SelectionCard ... />;
  case "form":        return <DynamicForm ... />;
  case "confirmation":return <ConfirmationDialog ... />;
  case "card":        return <InfoCard ... />;
  case "steps":       return <StepsProgress ... />;
  case "table":       return <DataTable ... />;
  case "action_buttons": return <ActionButtons ... />;
  default:            return null;
}
```

为什么不写 `Record<type, Component>` 映射？因为 `switch` 的穷举性可以被 TypeScript 检查：联合类型新增成员却忘了加 `case` 时，`response` 会被推断为 `never` 而报错（前提是不写 `default`）。这里的 `default` 只作为**运行时兜底**——后端版本领先于前端时可能出现未知 `type`，返回 `null` 让界面优雅降级。

### 3.5 组件如何落到消息里

组件不是单独的接口返回的，而是**随 assistant 消息一起落库**：

```text
assistant 消息
├─ content:  "请选择需求类型，我会据此收集需求详情。"
└─ metadata: { components: [ { type: "selection", ... } ] }
```

后端 [advanced-analysis.service.ts](../services/chat/src/llm/advanced-analysis.service.ts#L178-L196) 在 `status === 'need_clarification'` 时，把 `UIFlowService.startResponse().components` 写进 assistant 消息的 `metadata`。这里必须走 `MessageService.addMessage` 直接写 `metadata`，因为 `DbChatMessageHistory` 只会写 LangChain 的 `response_metadata`，装不下业务组件。

前端 [MessageBubble](../clients/chat-web/src/app/chat/page.tsx#L528-L567) 读取 `message.metadata?.components ?? []`，逐个交给 `ComponentRenderer`。

**好处**：组件与会话历史绑定，刷新页面、换设备、重新打开会话都能原样回放。

### 3.6 用户操作如何回传

用户点选、提交、确认、点按钮，最终都被翻译成 `UIAction`：

```ts
type UIAction =
  | { type: "selection"; componentId: string; values: string[] }
  | { type: "form"; componentId: string; values: Record<string, string | number> }
  | { type: "confirmation"; componentId: string; confirmed: boolean }
  | { type: "action_buttons"; componentId: string; value: string }
  | { type: "text"; message: string };
```

`componentId` 就是组件定义里的 `id`，服务端据此知道「是哪个组件被操作了」。前端 [handleAction](../clients/chat-web/src/app/chat/page.tsx#L327-L343) 调用：

```ts
const list = await api.conversationAction(token, activeId, action);
setMessages(list);
```

注意 `POST /api/conversations/:id/action` 返回的是**该会话最新的完整消息列表**，而不是单个组件的新状态。前端直接整体替换，省去手工合并。

服务端在 [conversation.controller.ts](../services/chat/src/conversation/conversation.controller.ts#L232-L247) 先过 `uiActionSchema` 校验。`action` 是客户端传来的不可信输入，结构非法直接 400，避免脏数据流进状态机。

### 3.7 状态机：固定流程不交给模型

[UIFlowService](../services/chat/src/llm/ui-protocol/ui-flow.service.ts) 是一个**无状态纯函数**：

```text
idle（选需求类型）
  │  UIAction.selection
  ▼
collecting_details（填详情表单）
  │  UIAction.form
  ▼
confirming（确认提交）
  │  UIAction.confirmation(true)
  ▼
completed（查看列表 / 再提一个）
```

它不调用模型。原因很实际：流程跳转规则是固定的，交给模型反而会出现「该确认时又给表单」「漏掉进度条」等不稳定行为。

它还用 `EXPECTED_ACTION_TYPE` 做了阶段校验：

| 当前阶段             | 只接受的操作类型     |
| -------------------- | -------------------- |
| `idle`               | `selection`          |
| `collecting_details` | `form`               |
| `confirming`         | `confirmation`       |
| `completed`          | `action_buttons`     |

旧组件或乱序操作会被拒绝，防止状态机被「跳步」带偏。服务层 [ConversationInteractionService](../services/chat/src/conversation/conversation-interaction.service.ts) 再把它翻译成 400，而不是以 500 暴露。

状态本身持久化在 `Conversation.interactionState`，所以进程重启、多实例部署都能接着走完。

### 3.8 完整交互闭环

```text
① 用户发消息
   POST /chat/stream
     → 后端判定 need_clarification
     → assistant 消息落库（metadata.components = [selection]）
     → 前端 done 后重拉历史，渲染选择卡片

② 用户点选「新功能需求」
   POST /:id/action  { type:"selection", componentId:"requirement-type", values:["feature"] }
     → UIFlowService: idle → collecting_details
     → 落两条消息：用户操作回显 + 助手回复（steps + form）
     → 返回完整消息列表
     → 前端整体替换，渲染表单 + 进度条

③ 用户填完表单提交
   POST /:id/action  { type:"form", ... }
     → collecting_details → confirming
     → 返回 confirmation + steps

④ 用户确认
   POST /:id/action  { type:"confirmation", confirmed:true }
     → confirming → completed
     → 后端把收集到的信息拼成自然语言，交回 AdvancedAnalysisService 出报告
     → 返回完整消息列表（含新报告）
```

### 3.9 为什么只允许最后一条 assistant 消息可交互

```ts
const lastAssistantIndex = messages.reduce(
  (acc, message, index) => (message.role === "ASSISTANT" ? index : acc),
  -1,
);
...
disabled={sending || index !== lastAssistantIndex}
```

历史消息里的旧组件如果还能点，就会出现「界面停留在第 2 步、服务端状态已经走到第 4 步」的错位。服务端也有 `EXPECTED_ACTION_TYPE` 兜底，但前端先禁用能避免用户白点一次、看到 400。

### 3.10 逐组件设计细节

协议看起来字段很多，但真正需要理解的设计点集中在这些地方：

| 组件             | 关键字段                                             | 交互约定                                                         | 容易踩的点                                                     |
| ---------------- | ---------------------------------------------------- | ---------------------------------------------------------------- | -------------------------------------------------------------- |
| `selection`      | `multiple`、`options[value/label/description]`       | 单选点击即提交；多选先累积、再点提交；空多选按钮禁用             | 回传的是 `value`，不是展示文案 `label`                         |
| `form`           | `fields[name/label/type/required/options/min/max]`   | 输入期统一存 `string`；提交时只把 `number` 字段转数字            | `select` 的占位提示由第一个空值 `<option>` 承担；`"0"` 是合法值 |
| `confirmation`   | `summary`、`details`、确认/取消文案                  | 两个按钮回传同一种 `confirmation`，用 `confirmed` 布尔值区分     | `details` 只放需要用户再核对一眼的关键字段，不要整表单照搬     |
| `steps`          | `current`、`steps[].status`                          | 前端只消费 `status`，不根据 `current` 自行推断                   | 服务端是真相来源，不要在前端重算状态                           |
| `action_buttons` | `buttons[value/label/style]`                         | 回传 `value`，不回传 `label`                                     | `value` 是稳定协议，`label` 随时可改                           |
| `card`           | `title/subtitle/fields/imageUrl/footer`              | 纯展示，不接收 `onAction`                                        | 图片用原生 `<img>`，避免为演示场景配置 `remotePatterns`        |
| `table`          | `columns[key/header]`、`rows[Record<string,string>]` | 行是「列 key → 单元格文本」，缺失列渲染空串                      | 行没有稳定业务 id，用下标作 key 只适用于一次性快照             |
| `text`           | `content`、`format`                                  | 目前以纯文本 + 保留换行渲染                                      | `format: "markdown"` 暂未接 Markdown 渲染器                    |

再单独说三个细节：

**(1) `id` 的稳定性。**

组件的 `id` 是服务端生成的，用户回传的 `componentId` 必须与它对应。但要注意：当前状态机只校验 `action.type` 与 `stage` 是否匹配，**并不校验 `componentId` 的值**。也就是说，`componentId` 目前主要承担「协议关联」和「排障定位」的作用，还不是严格的安全校验。如果要彻底防止旧组件被伪造点击，需要在状态机里增加「当前阶段期望的 componentId」校验。

**(2) `disabled` 只是体验层，不是安全边界。**

前端禁用历史组件，是为了避免用户点击后必然收到 400。真正防止流程被跳步的是服务端的阶段校验。任何客户端都可以伪造 `action` 请求，所以服务端校验不可省。

**(3) 文本按纯文本渲染，不拼 HTML。**

`content` 通过 React 文本节点 + `whitespace-pre-wrap` 渲染，没有 `dangerouslySetInnerHTML`。即使模型在文本里写了 `<script>`，也只会被当成普通字符显示。这是 AI 输出场景的基本安全习惯。

### 3.11 服务端的四道防线

一条 `action` 从浏览器到状态机，要过四关：

| 顺序 | 防线                       | 代码位置                                                                 | 拦截什么                               |
| ---- | -------------------------- | ------------------------------------------------------------------------ | -------------------------------------- |
| 1    | 会话归属校验               | `conversationService.findById(conversationId, userId)`                   | 操作别人的会话（404 / 403）            |
| 2    | Zod 结构校验               | `uiActionSchema.safeParse(body?.action)`                                 | 缺字段、`type` 拼错、值类型不对（400） |
| 3    | 是否存在进行中的流程       | `getInteractionState()` 为空即拒绝                                       | 孤立点击、流程结束后的旧组件点击（400） |
| 4    | 阶段与操作类型是否匹配     | `EXPECTED_ACTION_TYPE[state.stage]`                                      | 跳步、乱序、过期操作（400）            |

这四层对应 [conversation.controller.ts](../services/chat/src/conversation/conversation.controller.ts#L232-L247) 与 [conversation-interaction.service.ts](../services/chat/src/conversation/conversation-interaction.service.ts#L72-L139)。任何一层都不应该因为「前端已经校验过了」而删掉。

### 3.12 常见坑

| 现象                                         | 原因                                                         | 处理方式                                                     |
| -------------------------------------------- | ------------------------------------------------------------ | ------------------------------------------------------------ |
| 新增组件后旧前端白屏                         | `ComponentRenderer` 没有 `default` 兜底                      | 保留 `default: return null`，让未知类型优雅降级              |
| 点击组件报「操作类型与当前阶段不匹配」       | 用了历史组件 / 前端没禁用旧消息                              | 只启用最后一条 assistant 消息；服务端阶段校验兜底            |
| 点击组件报「没有进行中的交互流程」           | `interactionState` 为 null（流程已完成或从未开始）           | 刷新历史后重新发消息，不要直接点旧组件                       |
| 表单数字字段提交成 `NaN`                     | 输入过程中就做了 `Number("")`                                | 输入期统一存字符串，只在提交时转换；空值直接省略             |
| `select` 默认选中了第一项                    | 没有提供空值占位 `<option value="">`                         | 占位项由 `field.placeholder` 渲染                            |
| 表格出现 `undefined`                         | 模型漏填某列                                                 | 前端用 `row[column.key] ?? ""` 兜底                          |
| 两张卡片 id 冲突                             | 同一会话里重复使用同一个组件 id                              | id 按「阶段 + 用途」命名，保证同一时刻唯一                   |
| 刷新后组件消失                               | 组件没写进 `metadata`，或写进了 LangChain 的 `response_metadata` | 必须走 `MessageService.addMessage` 写 `metadata`             |
| 前端拿到的字段比预期少                       | 前后端契约漂移，`types.ts` 没同步                            | 按 4.3 的 checklist 同步两侧，并补测试                       |

### 3.13 协议怎么测试

后端的协议与状态机都有单测，这是它比「让模型随便返回 JSON」更可靠的关键：

| 测试文件                                                                                            | 覆盖内容                                                                 |
| --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| [ui-protocol.spec.ts](../services/chat/src/llm/ui-protocol/ui-protocol.spec.ts)                     | 初始状态、选择→表单→确认→完成、取消回退、阶段不匹配抛错、自由文本不改变阶段 |
| [conversation-interaction.service.spec.ts](../services/chat/src/conversation/conversation-interaction.service.spec.ts) | 无流程拒绝、操作消息落库、确认后触发 analyze、取消不触发、状态同步、再次澄清重新初始化 |

在 `services/chat` 目录执行 `bun run test` 即可运行。前端目前没有自动化测试，靠手动清单覆盖（见第 9 节），这也是一个可以补强的方向。

> 如果想进一步降低契约漂移风险，可以在前端也引入 Zod，对 `metadata.components` 做一次运行时校验；当前前端只做 TypeScript 类型镜像，编译期可信、运行期不校验。

### 3.14 面试追问

**Q1：为什么不让模型直接输出 HTML / JSX？**

三个原因：安全（需要 sanitize，模型可能生成脚本或危险链接）、可控（样式与交互无法保证一致）、可演进（HTML 是自由文本，无法做版本化协议与穷举渲染）。结构化协议把「模型能表达什么」收敛成有限集合，前端才能稳定渲染、测试与回放。

**Q2：为什么流程状态机不交给模型决策？**

因为「选类型 → 填详情 → 确认 → 提交」的跳转规则是固定的。交给模型会引入不确定性（该确认时又给表单、漏掉进度条），还会增加成本与延迟。状态机是纯函数，天然可测试、可持久化、可跨实例。

**Q3：为什么 `/action` 返回完整消息列表，而不是只返回被操作的组件？**

一次操作可能追加多条消息，甚至触发一整轮多 Agent 分析。返回全量让前端直接整体替换，避免手工合并、顺序错乱和「局部更新漏字段」。代价是消息很多时 payload 偏大，将来可以用增量返回 + 版本号优化。

**Q4：组件为什么放在 `metadata` 里，而不是单独建表？**

组件与消息是同一生命周期：一起产生、一起回放、一起删除。放在 `metadata` 里查询最简单，也不需要维护外键与级联。代价是无法按组件类型做统计或检索；如果将来有「统计用户在哪一步流失」的需求，再拆成独立表更合适。

**Q5：如何新增一种组件而不破坏旧前端？**

服务端用 `z.discriminatedUnion` 保证结构合法；前端渲染器用 `switch` + `default: return null`，遇到未知 `type` 渲染为空而不是崩溃；发布时先让前端支持新类型，再让后端开始下发，形成天然灰度和回滚空间。

---

## 4. 契约与类型：前后端如何不漂移

### 4.1 三处类型，各管一段

| 类型来源                                                                 | 共享方式         | 适用                             |
| ------------------------------------------------------------------------ | ---------------- | -------------------------------- |
| [lib/types.ts](../clients/chat-web/src/lib/types.ts)                     | 前端手写镜像     | 会话、消息、UI 协议等页面自用类型 |
| [@autix/contracts](../packages/contracts/src/index.ts)                   | 前后端共同 import | 真正需要跨端复用的最小契约（需求抽取结果） |
| 后端 `ui-types.ts`                                                       | 不直接 import    | 协议源头，前端按 JSON 形状镜像   |

为什么前端不直接 `import` 后端类型？因为前后端是两个独立构建单元（不同 `tsconfig`、不同运行环境）。前端依赖后端源码会把构建边界打穿。

但「手写镜像」有漂移风险，所以项目用了两道保险：

1. 后端：Zod Schema ↔ 手写类型的**双向可赋值**编译期断言；
2. 前端：`types.ts` 里明确注释「对应后端哪个文件」，改协议时必须同步（并建议用测试覆盖协议形状）。

### 4.2 什么时候该放进 `@autix/contracts`

判断标准：**这个类型是否同时被前后端当作业务契约使用，且需要运行时校验？**

- 需求抽取结果 `RequirementResult`：是。后端用它做结构化输出，前端用它做类型提示，放进 contracts。
- 页面内部的 UI 状态、组件 props：否。只在前端用，放 `lib/types.ts`。
- UI 协议：目前是前端镜像。因为它与 Zod Schema 强绑定在后端，且前端只需要渲染，不需要运行时校验。

### 4.3 新增一个 UI 组件时的 checklist

协议是前后端共同维护的，改一处必须同步四处：

- [ ] 后端 `ui-types.ts` 增加 interface，并加入 `UIResponse` 联合
- [ ] 后端 `ui-schemas.ts` 增加 Zod Schema，并加入 `uiResponseSchema`
- [ ] 确认编译期断言仍然通过（`true satisfies MutuallyAssignable<...>`）
- [ ] 前端 `lib/types.ts` 增加镜像 interface，并加入 `UIResponse`
- [ ] 前端实现组件并在 `ComponentRenderer` 加 `case`
- [ ] 如果组件可交互，在 `UIAction` 两侧同步新增操作类型，并在状态机补处理分支

---

## 5. 鉴权与错误：AI 请求不是裸奔

### 5.1 `AuthProvider` 的启动恢复

[lib/auth-context.tsx](../clients/chat-web/src/lib/auth-context.tsx) 挂在根布局上，是所有页面唯一的登录态来源：

```text
读取 localStorage token
  ├─ 没有 → ready = true，未登录
  └─ 有   → 先用缓存的 user 乐观渲染（避免白屏）
             ↓
           请求 GET /api/auth/me 校验
             ├─ 成功 → 用最新 user 覆盖缓存
             └─ 失败 → 清空本地存储，回到未登录
```

注意 `ready` 字段：它表示「恢复流程是否结束」。页面在 `ready === false` 时显示「正在恢复登录状态…」，避免先闪一下登录按钮又变成用户名。

### 5.2 所有 AI 请求都带 Bearer token

`apiRequest` 与 `chatStream` 都从调用方拿 `token`，拼成：

```http
Authorization: Bearer <JWT>
```

后端 `JwtAuthGuard` 据此把会话归属到当前用户。`userId` 永远来自 token，而不是请求参数——客户端无法通过改参数读别人的会话或文档。

### 5.3 前端校验只是体验优化

[DynamicForm](../clients/chat-web/src/components/ai-ui/DynamicForm.tsx#L44-L52) 会先做必填校验：

```ts
const missing = component.fields.filter(
  (field) => field.required && !values[field.name]?.trim(),
);
if (missing.length > 0) {
  setError(`请填写：${missing.map((f) => f.label).join("、")}`);
  return;
}
```

这能立刻反馈、省一次网络往返，但**服务端仍然必须独立校验**。前端校验永远不可信。

---

## 6. 两条接入范式对比：`/requirement` vs `/chat`

项目里有两个 AI 页面，正好代表两种复杂度：

| 维度         | `/requirement`（需求抽取）                          | `/chat`（会话分析）                                      |
| ------------ | --------------------------------------------------- | -------------------------------------------------------- |
| 接口         | `POST /requirement/extract`                         | `POST /api/conversations/:id/chat/stream`                |
| 鉴权         | 无需登录                                            | Bearer JWT + 会话归属校验                                |
| 传输         | 同步 JSON                                           | SSE 流                                                   |
| 状态         | 一个 `result`                                       | 会话列表 + 消息 + 流式文本 + 步骤 + 错误                 |
| 协议         | `@autix/contracts` 的 `RequirementResult`（Zod）    | 手写镜像 + UI 组件协议                                   |
| 错误处理     | 一个错误条                                          | 401 登出、网络错误提示、失败回滚                         |
| 适合学习什么 | 最小 AI 接入闭环：输入 → 调用 → 结构化展示 → 原始 JSON | 流式、竞态、持久化对齐、结构化 UI、交互状态机            |

建议学习顺序：

1. 先读 [requirement/page.tsx](../clients/chat-web/src/app/requirement/page.tsx)，理解「一次同步 AI 调用」的最小闭环；
2. 再读 [api.ts](../clients/chat-web/src/lib/api.ts) 的 `chatStream`，理解流式解析；
3. 最后读 [chat/page.tsx](../clients/chat-web/src/app/chat/page.tsx) 与 `ai-ui/*`，理解前端如何承接一个多 Agent、可交互的 AI 产品。

---

## 7. 改动指南：常见需求怎么做

### 7.1 新增一种 UI 组件（比如 `timeline`）

1. 后端 `ui-types.ts`：加 `UITimelineComponent`，加入 `UIResponse`。
2. 后端 `ui-schemas.ts`：加 `timelineComponentSchema`，加入 `uiResponseSchema`。
3. 运行 `bun run typecheck`，确认编译期断言通过。
4. 前端 `lib/types.ts`：加镜像类型，加入 `UIResponse`。
5. 新建 `components/ai-ui/Timeline.tsx`。
6. `ComponentRenderer` 加 `case "timeline"`。
7. 如果可交互：`UIAction` 两侧同步加操作类型，`UIFlowService` 加处理分支，`EXPECTED_ACTION_TYPE` 补阶段映射。

### 7.2 新增一种 SSE 事件（比如 `progress`）

1. 后端 `conversation.controller.ts` 里 `send('progress', payload)`。
2. 前端 `api.ts` 的 `switch (event)` 加 `case "progress"`。
3. `ChatStreamHandlers` 加 `onProgress?` 回调。
4. 页面按需消费。旧前端不认识新事件会走 `default` 忽略，不会崩。

### 7.3 后端新增一个 Agent 节点

前端通常**只需要补一条文案映射**：

```ts
const STEP_LABELS = {
  // ...
  newAgent: "新节点名称",
};
```

即使不补，也会退化为显示英文节点名 `newAgent`，不会报错。

### 7.4 换模型 / 改提示词

前端零改动。模型名、`baseURL`、提示词都在后端配置与 `prompts/` 目录里，前端只消费稳定的 JSON/SSE 契约。

### 7.5 接入一个新的同步 AI 接口

1. `api.ts` 里加一个具名方法（不要页面里裸写 `fetch`）。
2. 在 `lib/types.ts` 或 `@autix/contracts` 里声明响应类型。
3. 页面里 `try/catch`，用 `ApiError.status` 分支处理。
4. 结果区做「结构化展示 + 原始 JSON 折叠」两层，方便核对字段。

---

## 8. 排障手册

| 症状                                       | 最可能的原因                                             | 先查哪里                                                                 |
| ------------------------------------------ | -------------------------------------------------------- | ------------------------------------------------------------------------ |
| 页面提示「无法连接后端服务」               | 后端没启动 / 端口不对 / CORS                             | `services/chat` 是否监听 4001；`NEXT_PUBLIC_API_BASE_URL`                |
| 一登录就 401，反复跳登录                   | token 过期或 JWT 密钥变更                                | `handleError` 的 401 分支；`AuthProvider` 的 `/me` 校验                   |
| 流式只显示半截就停了                       | 没有收到 `done`                                          | `chatStream` 末尾的 `donePayload` 判空；后端是否在 finally 前 `send('done')` |
| 报告出现两份、首尾相接                     | 没处理 `reset`                                           | `onReset` 是否清空 `streamingText`；后端 refine 前是否调用 `stream.onReset` |
| 澄清场景下报告先出现又消失                 | 状态图线性执行，澄清在整图跑完后才判定                    | `orchestrator.service.ts` 的 `need_clarification` 分支；`done.status`     |
| 切会话后旧回答串到新会话                   | 没做会话归属判断                                         | `activeIdRef` 对比；`cancelled` 标记                                     |
| 组件显示了但点击没反应                     | 旧组件被禁用 / 没有进行中的流程                          | `index !== lastAssistantIndex`；后端 `interactionState` 是否为 null      |
| 点组件报 400「操作类型与当前阶段不匹配」   | 用了过期组件或跳步                                       | `EXPECTED_ACTION_TYPE`；前端是否只启用最后一条 assistant 消息             |
| 刷新后组件消失                             | 组件没写进 `metadata`                                    | 后端是否走 `MessageService.addMessage` 而不是 `ChatHistory`               |
| 输入中文时流式文本出现乱码                 | `TextDecoder` 没用 `{ stream: true }` 或没做最终 flush   | `chatStream` 的解码逻辑                                                   |
| 表单数字字段提交后变成 `NaN`               | 输入过程中就做了 `Number("")`                            | `DynamicForm` 只在提交时转换，空值应省略                                 |

---

## 9. 自测清单

按顺序做一遍，能覆盖本文所有关键路径：

- [ ] 后端未启动时打开 `/chat` 发消息，看到的是可读提示而不是白屏
- [ ] 登录后刷新页面，登录态能恢复；手动改坏 localStorage 的 token 会被登出
- [ ] 发送一条会触发多 Agent 的消息，能看到步骤文案依次变化
- [ ] 流式过程中切到另一个会话，旧回答不会串台
- [ ] 长报告生成时按 `Esc` 或切页，回来刷新后消息仍在（因为已落库）
- [ ] 触发 Critic 打回时，界面先清空再重写，不会出现两份报告
- [ ] 触发澄清时，最后一条 assistant 消息出现可点的选择卡片
- [ ] 完成「选项 → 表单 → 确认」后，旧卡片变为不可点
- [ ] 刷新页面后，历史消息里的组件仍然渲染，但不可交互
- [ ] 在 `/requirement` 输入需求，能看到结构化卡片与原始 JSON

---

## 10. 一页速记

```text
请求：页面只调 api.ts 的具名方法，不裸写 fetch
鉴权：Authorization: Bearer <JWT>，userId 永远来自 token

流式：POST + fetch + ReadableStream，不用 EventSource
帧：  event: xxx + data: 单行 JSON + 空行，按 \n\n 切
半帧：最后一段留到下一次 read
解码：TextDecoder(..., { stream: true })，结束再 flush
事件：step（进度）/ token（增量）/ reset（清空重写）/ done（完整结果）/ error
顺序：analysis 不流式；step summary 晚于 token；done 才是结束
澄清：图线性跑完才判定，可能出现「报告先出现再消失」

渲染：messages 只放已落库消息；streamingText 放临时文本
对齐：done 之后重新 GET /messages，数据库是唯一真相
竞态：activeIdRef + cancelled，迟到事件直接丢弃
乐观：先上屏，失败回滚并把内容还原回输入框

组件：assistant.metadata.components，随消息落库、刷新可回放
渲染：switch (type) 穷举，default 返回 null 做版本兜底
回传：UIAction 带 componentId，POST /:id/action
响应：返回完整消息列表，前端整体替换
状态机：idle → collecting_details → confirming → completed
防线：归属 → Zod → 有进行中流程 → 阶段匹配；componentId 目前只做关联与排障
限制：只有最后一条 assistant 消息可交互
```
