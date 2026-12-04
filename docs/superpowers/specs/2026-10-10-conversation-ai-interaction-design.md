# 会话内 AI 交互设计（Conversation AI Interaction Design）

日期：2026-10-10
状态：已审阅（2026-10-10 确认）

## 目标

把原本独立的「AI 交互协议」能力并入会话：会话仍是多 Agent（`AdvancedAnalysisService`）
驱动的多轮对话，但当多 Agent 判定**需要用户补充信息**（`need_clarification`）时，
助手回复在文本之外**内联附加结构化 UI 组件**（选择卡 / 表单 / 确认 / 步骤 / 表格），
用户对组件的操作回传后端推动流程继续；组件与流程状态都持久化，刷新或换设备可回放、可续。

一句话：会话是唯一入口，多 Agent 负责文本与分析，交互组件负责收集用户输入。

## 背景与现状

- 会话（`/chat`，`api/conversations`）：落库（PostgreSQL `conversations` / `messages`），
  强制 JWT 鉴权，`POST /api/conversations/:id/chat` 走 `AdvancedAnalysisService.analyze()`
  （读历史 → pgvector 检索 → 多 Agent 编排 → 写回消息），返回**纯文本** `reply`。
- AI 交互（`/ui-chat`，`api/ui-chat`）：不落库、无鉴权，`UIResponseService`（模型自由生成组件）
  与 `UIFlowService`（确定性状态机：选择类型 → 详情表单 → 确认 → 进度 → 列表）返回
  `AIUIResponse { message, components[] }`；`UIFlowService` 状态存在**进程内存 Map**。
- 两者除共用同一个 `CHAT_MODEL` 单例外**无任何代码复用**。前端 `/ui-chat` 页面与其 tab 已移除，
  `AIChatContainer` 不再被使用。

多 Agent 编排里已存在天然的「需要用户输入」信号：`extract → clarify → analysis` 中，
`clarify` 命中 `needsClarification` 时会**中止**后续分析，把 `clarificationQuestions: string[]`
抛回给用户（当前被拼成编号纯文本）。本设计以这个信号作为交互组件的触发点。

## 架构与数据流

```
用户在会话输入
  │
  └─► POST /api/conversations/:id/chat
        │  1. 校验会话归属（JwtAuthGuard + findById）
        │  2. AdvancedAnalysisService.analyze()   ← 多 Agent 逻辑保持不变
        │
        ├─ 正常 / query / chat ──► 纯文本助手回复（现状不变）
        │
        └─ need_clarification ──► 启动需求交互流程
                                   · 初始化会话交互状态并落库
                                   · 返回 assistant 消息（文本说明 + 组件，如选择卡）

用户操作组件
  │
  └─► POST /api/conversations/:id/action   body: { action: UIAction }
        │  1. 校验归属 + 读取会话交互状态
        │  2. 复用 UIFlowService 推进状态机
        │
        ├─ 流程未完成 ──► 写用户操作消息 + assistant 消息（含组件），返回新增消息
        │
        └─ 流程完成 ──► 把收集到的结构化信息拼装为用户输入，交回 analyze()
                         产出报告文本作为新的 assistant 消息
```

关键点：

- 多 Agent 的编排与提示词**不改语义**；只在 `need_clarification` 分支上挂接交互组件。
- 交互流程复用现有 `UIFlowService`（选择 → 表单 → 确认 → 步骤 → 表格），
  只把它的状态存储从「进程内存 Map」换成「会话持久化状态」。
- 组件随消息落库，因此历史消息可原样回放；只有最新一条 assistant 消息的组件可交互。

## 数据模型

### 复用 `Message.metadata`（无需迁移）

`messages.metadata` 已是 `Json?` 列（`schema.prisma`）。约定 assistant 消息写入：

```jsonc
{
  "components": [
    /* UIResponse[]，与 ui-types.ts 一致 */
  ],
}
```

`getHistory` 原样返回 `metadata`，前端据此在气泡下方渲染组件。

### 新增 `Conversation.interactionState`

给 `conversations` 增加可空 JSON 列，承载当前交互流程状态（即现 `UIFlowService` 内部结构）：

```prisma
model Conversation {
  // ...既有字段
  interactionState Json?
}
```

- 语义：一个会话至多有一个进行中的交互流程（1:1，因此用列而非独立表，避免不必要的 join）。
- 内容：`{ stage, requirementType?, requirementTypeLabel?, details? }`。
- 结束/取消后置为 `null`。
- 需要一次 Prisma 迁移（新增可空列，向后兼容）。

## 后端设计

### 复用与改造

- `ui-protocol/ui-types.ts`、`ui-schemas.ts`：直接复用（组件与 `UIAction` 的类型/校验）。
- `ui-protocol/ui-flow.service.ts`：改造为**无状态**——去掉内部 `Map`，
  `handleAction(state, action)` 变成纯函数式接口，接收当前状态、返回 `{ state, response }`；
  组件构造函数（`buildTypeSelection` / `buildDetailsForm` / `buildConfirmation` /
  `buildSteps` / `buildCompletionActions` / `buildRequirementTable`）保持不变。
  持久化职责移交给下面的编排服务。
- 新增 `conversation/conversation-interaction.service.ts`（会话交互编排，注入
  `ConversationService`、`MessageService`、`UIFlowService`、`AdvancedAnalysisService`）：
  - `start(conversationId)`：初始化 `interactionState`、生成首个 `AIUIResponse`、
    把 assistant 消息（文本 + 组件）写入 `messages`；
  - `handleAction(conversationId, action)`：读取 `interactionState` → 调 `UIFlowService`
    推进 → 写回新状态 → 写「用户操作消息 + assistant 消息」；
    流程完成时把收集到的结构化信息拼装为用户输入交回 `analyze()`，追加报告消息，
    并将 `interactionState` 置为 `null`；
  - 所有消息写入统一走 `MessageService.addMessage`（在消息 `metadata` 中携带 `components`）。
- `llm/advanced-analysis.service.ts`：
  - `AdvancedAnalysisResult` 增加可选字段 `components?: UIResponse[]`；
  - `need_clarification` 分支：仍生成澄清文本，同时返回启动交互流程所需的组件；
  - 分析完成/失败分支保持现状。

### 接口

| 路由                                     | 变化 | 说明                                                                                     |
| ---------------------------------------- | ---- | ---------------------------------------------------------------------------------------- |
| `POST /api/conversations/:id/chat`       | 扩展 | 返回体新增 `components?`；`need_clarification` 时启动交互流程并把组件写入消息 `metadata` |
| `POST /api/conversations/:id/action`     | 新增 | body `{ action: UIAction }`；校验归属 + 读状态 → 推进 → 写消息 → 返回新增消息（含组件）  |
| `GET /api/conversations/:id/messages`    | 不变 | 消息已含 `metadata`，前端据此回放                                                        |
| `DELETE /api/conversations/:id`          | 不变 | 级联删除消息；同时清除交互状态（列随行删除）                                             |
| `api/ui-chat`（`ui-chat.controller.ts`） | 删除 | 前端已无调用，能力并入会话                                                               |

`action` 入口先用 `uiActionSchema.safeParse` 校验，非法请求返回 `400`。

### 归属与安全

- 两个入口都在 `/api/conversations` 控制器下，受类级 `JwtAuthGuard` 保护；
- 进入业务逻辑前调用 `conversationService.findById(id, userId)` 完成归属校验；
- 交互状态只挂在会话上，天然随用户隔离。

## 前端设计

### 类型与接口

- `src/lib/types.ts`：`Message.metadata` 类型细化为 `{ components?: UIResponse[] } | null`。
- `src/lib/api.ts`：新增 `conversationAction(token, conversationId, action)` → `POST :id/action`。

### 渲染

- 会话消息渲染（`src/app/chat/page.tsx` 的 `MessageBubble` 或抽出的组件）：
  - assistant 消息先渲染文本，再在下方用 `ComponentRenderer` 渲染 `metadata.components`；
  - **仅最新一条 assistant 消息**的组件可交互（`disabled = sending || 不是最后一条`），
    避免对已翻篇的流程节点重复提交；
  - 复用现有 `components/ai-ui/*` 8 个组件，不改其内部。
- 组件操作回调：调用 `conversationAction`，把返回的新增消息追加进消息列表，
  并刷新会话列表顺序（后端写消息会刷新 `updatedAt`）。
- `optimistic` 更新沿用会话页既有做法。
- 删除不再使用的 `components/ai-ui/AIChatContainer.tsx`。

## 错误处理

- `action` 无对应交互状态 → `400`（提示流程已失效，请重新发起）。
- 归属不符 / 未登录 → `401` / `403` / `404`，沿用现有 `handleError`（401 触发 `logout`）。
- 未知 `action` 值：由 `UIFlowService` 返回文本提示，不改变状态（现有兜底逻辑）。
- 组件类型前端不认识：`ComponentRenderer` 已有 `default → null` 优雅降级。

## 测试

- 后端单测（沿用 `*.spec.ts` 风格）：
  - `need_clarification` → 返回组件且写入消息 `metadata`；
  - `action` 依次推进选择 → 表单 → 确认 → 完成，并断言持久化状态；
  - 无状态时提交 `action` 返回 `400`；
  - 归属校验：他人会话 `action` 被拒。
- 前端：本地起服务，浏览器实测「输入需求 → 出现选择卡 → 提交表单 → 确认 → 报告」闭环，
  并验证刷新后历史组件可回放且旧组件不可交互。

## 非目标（本轮不做）

- 不把 UI 协议类型迁移进 `@autix/contracts`（前端仍按其镜像类型工作）。
- 不做流式输出改造。
- 不引入 Redis 等外部状态存储（状态随会话存数据库）。
- 不新增组件类型，只复用现有 8 种。
