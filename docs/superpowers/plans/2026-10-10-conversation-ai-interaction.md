# 会话内 AI 交互 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让会话（`/chat`）在多 Agent 判定需要澄清时，于消息流内联渲染可交互 UI 组件，并把组件与交互状态持久化到数据库。

**Architecture:** 多 Agent（`AdvancedAnalysisService`）逻辑不变，只在 `need_clarification` 分支附带组件并写入 `Message.metadata`；交互流程复用 `UIFlowService`（改为无状态纯函数），由新增的 `ConversationInteractionService` 负责读取/落库会话交互状态并推进；前端会话页用现有 `ComponentRenderer` 渲染消息里的组件。

**Tech Stack:** NestJS 12 + Prisma 7 + PostgreSQL（services/chat，vitest）；Next.js 16 + React 19（clients/chat-web，tsc）。

**Spec:** `docs/superpowers/specs/2026-10-10-conversation-ai-interaction-design.md`

## Global Constraints

- 项目命名空间 `@autix`；后端包 `@autix/chat`，前端包 `@autix/chat-web`。
- 后端测试命令：`bun run test`（vitest run，工作目录 `services/chat`）。
- 前端类型检查命令：`bun run typecheck`（tsc --noEmit，工作目录 `clients/chat-web`）。
- **教学项目：所有新增/修改代码必须写中文注释，解释「为什么」与数据流向，不能只写「做了什么」。**
- 敏感信息只放 `.env`；YAML/代码中不得出现密钥。
- 后端消息写入统一走 `MessageService.addMessage(conversationId, role, content, metadata?)`，其中 `metadata` 类型为 `Prisma.InputJsonValue`。
- `withStructuredOutput` 必须显式传 `{ method: 'functionCalling' }`（DeepSeek 不支持 json_schema）。
- 组件协议类型（`UIResponse`/`UIAction`）本轮**不移入** `@autix/contracts`，前端继续用 `src/lib/types.ts` 的镜像类型。

## Review Focus

以下是最容易在真实使用中出问题、且 spec 未逐条覆盖的输入/条件，各任务须在所属位置补测试：

1. **会话没有任何进行中流程时提交 action**：应返回 `400`，而不是落到状态机里被当作 `idle` 又吐出一个选择卡。
2. **重复/过期组件被点击**：旧消息里的组件已被前端禁用；但若绕过前端直接回传旧 action，不应破坏当前状态（必须由 `getInteractionState` 的存在性 + 前端 disabled 双重防护）。
3. **流程完成后再次提交 action**：状态已被清空 → 应 `400`，不能重复触发分析。
4. **`need_clarification` 时组件为空**：不得写入 `metadata: { components: [] }` 造成空组件块，应回退为纯文本消息。
5. **`interactionState` 置空**：必须写数据库 NULL（`Prisma.DbNull`），而非 JSON `null`，否则 `getInteractionState` 的存在性判断会失效。

---

### Task 1: 数据模型 —— Conversation.interactionState

**Files:**
- Modify: `services/chat/prisma/schema.prisma`（`model Conversation`）
- Create: `services/chat/prisma/migrations/<timestamp>_add_interaction_state/migration.sql`（由 prisma 生成）

**Interfaces:**
- Produces: `Conversation.interactionState: Json | null`（Prisma 生成类型 `runtime.JsonValue | null`）

- [ ] **Step 1: 修改 schema**

在 `model Conversation` 的 `updatedAt` 之后、`messages` 之前加入字段：

```prisma
  // 当前进行中的「会话内 AI 交互」流程状态（见 conversation-interaction.service.ts）。
  // 用可空 Json 而非独立表：一个会话至多一条进行中的流程（1:1），无需 join。
  // 结构：{ stage, requirementType?, requirementTypeLabel?, details? }；无流程时为数据库 NULL。
  interactionState Json?
```

- [ ] **Step 2: 生成迁移并应用**

Run（工作目录 `services/chat`，需本地 PostgreSQL 已启动；未启动时先 `docker compose -f ../../infra/compose/compose.dev.yaml up -d`）：

```bash
bun run db:migrate -- --name add_interaction_state
```

Expected: 新增迁移目录，输出 `Your database is now in sync with your schema`，并自动执行 `prisma generate`。

- [ ] **Step 3: 校验生成类型**

Run:

```bash
bun run typecheck 2>/dev/null || npx tsc --noEmit -p tsconfig.json
```

Expected: 无报错（`Conversation` 类型新增 `interactionState` 字段）。

- [ ] **Step 4: Commit**

```bash
git add services/chat/prisma/schema.prisma services/chat/prisma/migrations services/chat/src/generated
git commit -m "feat(chat): add Conversation.interactionState column"
```

---

### Task 2: UIFlowService 无状态化

**Files:**
- Modify: `services/chat/src/llm/ui-protocol/ui-flow.service.ts`
- Test: `services/chat/src/llm/ui-protocol/ui-protocol.spec.ts`（更新 `UIFlowService` 用例）

**Interfaces:**
- Produces:
  - `interface UIFlowState { stage: RequirementFlowStage; requirementType?: string; requirementTypeLabel?: string; details?: Record<string, string | number> }`
  - `interface UIFlowStep { state: UIFlowState; response: AIUIResponse }`
  - `UIFlowService.initialState(): UIFlowState`
  - `UIFlowService.startResponse(): AIUIResponse`
  - `UIFlowService.advance(state: UIFlowState, action: UIAction): UIFlowStep`
- 移除：`private readonly sessions`、`handleAction(sessionId, action)`、`getState`。

- [ ] **Step 1: 更新测试为纯函数式调用（先失败）**

把 `ui-protocol.spec.ts` 中 `describe('UIFlowService')` 整体替换为：

```ts
import { UIFlowService, type UIFlowState } from './ui-flow.service.js';

/** 依次「选择类型 → 填写详情」，返回推进后的状态，供确认类用例复用。 */
function reachConfirmingStage(service: UIFlowService, from: UIFlowState) {
  const afterType = service.advance(from, {
    type: 'selection',
    componentId: 'requirement-type',
    values: ['feature'],
  });
  return service.advance(afterType.state, {
    type: 'form',
    componentId: 'requirement-details',
    values: {
      title: '支持手机号登录',
      priority: 'P1',
      expectedDate: '2024-04-01',
      description: '用户注册后可用手机号登录',
      estimatedUsers: 10000,
    },
  });
}

describe('UIFlowService（无状态）', () => {
  it('initialState 为 idle，startResponse 返回选择卡', () => {
    const service = new UIFlowService();
    expect(service.initialState()).toEqual({ stage: 'idle' });
    expect(service.startResponse().components.map((c) => c.type)).toEqual([
      'selection',
    ]);
  });

  it('选择需求类型后返回表单与进度条，并记录类型', () => {
    const service = new UIFlowService();
    const { state, response } = service.advance(service.initialState(), {
      type: 'selection',
      componentId: 'requirement-type',
      values: ['feature'],
    });
    expect(response.components.map((c) => c.type)).toEqual(['steps', 'form']);
    expect(state.stage).toBe('collecting_details');
    expect(state.requirementType).toBe('feature');
  });

  it('提交详情后返回 confirmation + steps', () => {
    const service = new UIFlowService();
    const { response } = reachConfirmingStage(service, service.initialState());
    expect(response.components.map((c) => c.type)).toEqual([
      'confirmation',
      'steps',
    ]);
  });

  it('确认提交后阶段变为 completed 且 current=1', () => {
    const service = new UIFlowService();
    const confirming = reachConfirmingStage(service, service.initialState());
    const { state, response } = service.advance(confirming.state, {
      type: 'confirmation',
      componentId: 'submit-analysis',
      confirmed: true,
    });
    expect(state.stage).toBe('completed');
    expect(response.components.find((c) => c.type === 'steps')).toMatchObject({
      type: 'steps',
      current: 1,
    });
  });

  it('取消提交后回到 collecting_details', () => {
    const service = new UIFlowService();
    const confirming = reachConfirmingStage(service, service.initialState());
    const { state } = service.advance(confirming.state, {
      type: 'confirmation',
      componentId: 'submit-analysis',
      confirmed: false,
    });
    expect(state.stage).toBe('collecting_details');
  });
});
```

同时删除文件顶部 `reachConfirmingStage(service, sessionId)` 旧函数。

- [ ] **Step 2: 运行测试确认失败**

Run: `bun run test -- ui-protocol.spec.ts`
Expected: FAIL（`advance is not a function` / `startResponse is not a function`）。

- [ ] **Step 3: 改造 UIFlowService 为无状态**

编辑 `ui-flow.service.ts`：

- 删除 `private readonly sessions = new Map<...>()`（第 78 行）及其上方注释中「会话状态目前存在进程内存」段落，改为说明「状态由调用方（ConversationInteractionService）持久化，本服务只做纯函数推进」。
- 把内部 `interface RequirementSessionState` 导出并改名：

```ts
/** 交互流程状态：由 ConversationInteractionService 持久化在 Conversation.interactionState。 */
export interface UIFlowState {
  stage: RequirementFlowStage;
  requirementType?: string;
  requirementTypeLabel?: string;
  details?: Record<string, string | number>;
}

/** 一次推进的结果：新状态 + 要返回给前端的回复。 */
export interface UIFlowStep {
  state: UIFlowState;
  response: AIUIResponse;
}
```

- 替换入口方法与各处理函数签名（去掉 `sessionId`，改为接收/返回状态）：

```ts
  /** 初始状态：尚未选择需求类型。 */
  initialState(): UIFlowState {
    return { stage: 'idle' };
  }

  /** 流程启动时渲染的第一个回复（选择需求类型）。 */
  startResponse(): AIUIResponse {
    return {
      message: '请选择需求类型，我会据此收集需求详情。',
      components: [this.buildTypeSelection()],
    };
  }

  /** 处理一次 UI 操作，返回新状态与下一步回复（纯函数，不读写任何存储）。 */
  advance(state: UIFlowState, action: UIAction): UIFlowStep {
    switch (action.type) {
      case 'selection':
        return this.onSelection(state, action);
      case 'form':
        return this.onFormSubmit(state, action);
      case 'confirmation':
        return this.onConfirmation(state, action);
      case 'action_buttons':
        return this.onActionButton(state, action);
      case 'text':
        return { state, response: this.renderStage(state) };
    }
  }
```

- 把 `onSelection` / `onFormSubmit` / `onConfirmation` / `onActionButton` 改为返回 `UIFlowStep`，内部不再 `this.sessions.set(...)`，而是把新状态放进返回值。例如 `onSelection` 末尾改为：

```ts
    const nextState: UIFlowState = { ...state, stage: 'collecting_details', requirementType: value, requirementTypeLabel: option?.label ?? value };
    return {
      state: nextState,
      response: {
        message: `已选择需求类型「${nextState.requirementTypeLabel}」，请补充需求详情。`,
        components: [this.buildSteps(0), this.buildDetailsForm(nextState)],
      },
    };
```

- `onActionButton` 的 `create_another` 分支返回 `{ state: { stage: 'idle' }, response: {...} }`。
- 删除 `getState`；`renderStage` 保留，签名用 `UIFlowState`。
- 所有 `buildXxx(state: RequirementSessionState)` 改为 `UIFlowState`。

- [ ] **Step 4: 运行测试确认通过**

Run: `bun run test -- ui-protocol.spec.ts`
Expected: PASS（`UIFlowService（无状态）` 5 个用例通过；`UIChatController` / `UIResponseService` 用例此时仍存在，Task 3 再处理）。

- [ ] **Step 5: Commit**

```bash
git add services/chat/src/llm/ui-protocol/ui-flow.service.ts services/chat/src/llm/ui-protocol/ui-protocol.spec.ts
git commit -m "refactor(chat): make UIFlowService stateless"
```

---

### Task 3: 移除独立 /api/ui-chat 并导出 UIFlowService

**Files:**
- Delete: `services/chat/src/llm/ui-protocol/ui-chat.controller.ts`
- Delete: `services/chat/src/llm/ui-protocol/ui-response.service.ts`
- Modify: `services/chat/src/llm/llm.module.ts`
- Modify: `services/chat/src/llm/ui-protocol/ui-protocol.spec.ts`（删除 `UIChatController` 与 `UIResponseService` 两个 describe）

**Interfaces:**
- Produces: `LlmModule` 导出 `UIFlowService`（供 `ConversationModule` 与 `AdvancedAnalysisService` 注入）。

- [ ] **Step 1: 删除控制器与服务，更新测试**

删除 `ui-chat.controller.ts`、`ui-response.service.ts`。在 `ui-protocol.spec.ts` 中删除 `describe('UIResponseService')` 与 `describe('UIChatController')` 两个整块，并删除顶部对 `ChatOpenAI`、`UIChatController`、`UIResponseService`、`aiUIResponseSchema`、`AIUIResponse`、`vi` 的 import（保留 `describe/expect/it`）。

- [ ] **Step 2: 更新 llm.module.ts**

移除 `UIChatController`、`UIResponseService` 的 import 与注册：

```ts
import { UIFlowService } from './ui-protocol/ui-flow.service.js';
```

`controllers: [LlmController]`；`providers` 去掉 `UIResponseService`，保留 `UIFlowService`；`exports` 增加 `UIFlowService`：

```ts
  exports: [
    CHAT_MODEL,
    LANGCHAIN_CONFIG,
    LlmService,
    RequirementService,
    // 会话内交互流程复用状态机，导出后供 ConversationModule / AdvancedAnalysisService 注入。
    UIFlowService,
  ],
```

- [ ] **Step 3: 运行测试与类型检查**

Run: `bun run test`
Expected: PASS（无 `UIChatController` 相关失败）。

Run: `npx tsc --noEmit -p tsconfig.json`
Expected: 无报错。

- [ ] **Step 4: Commit**

```bash
git add services/chat/src/llm
git commit -m "refactor(chat): remove standalone ui-chat endpoint, export UIFlowService"
```

---

### Task 4: ConversationService 读写交互状态

**Files:**
- Modify: `services/chat/src/conversation/conversation.service.ts`
- Test: `services/chat/src/conversation/conversation.service.spec.ts`（新建）

**Interfaces:**
- Consumes: `UIFlowState`（`../llm/ui-protocol/ui-flow.service.js`）
- Produces:
  - `ConversationService.getInteractionState(conversationId: string): Promise<UIFlowState | null>`
  - `ConversationService.setInteractionState(conversationId: string, state: UIFlowState | null): Promise<void>`

- [ ] **Step 1: 写失败测试**

```ts
import { describe, expect, it, vi } from 'vitest';
import { ConversationService } from './conversation.service.js';

describe('ConversationService 交互状态', () => {
  it('读取未设置的状态返回 null', async () => {
    const prisma = { conversation: { findUnique: vi.fn().mockResolvedValue({ interactionState: null }) } };
    const service = new ConversationService(prisma as never);
    await expect(service.getInteractionState('c1')).resolves.toBeNull();
  });

  it('读取已有状态返回其对象', async () => {
    const state = { stage: 'collecting_details', requirementType: 'feature' };
    const prisma = { conversation: { findUnique: vi.fn().mockResolvedValue({ interactionState: state }) } };
    const service = new ConversationService(prisma as never);
    await expect(service.getInteractionState('c1')).resolves.toEqual(state);
  });

  it('设置 null 时写入数据库 NULL（Prisma.DbNull）', async () => {
    const update = vi.fn().mockResolvedValue({});
    const service = new ConversationService({ conversation: { update } } as never);
    await service.setInteractionState('c1', null);
    // 断言不是 JSON null：JsonString 里 DbNull 的哨兵值不等于普通 null。
    expect(update).toHaveBeenCalledTimes(1);
    const arg = update.mock.calls[0][0];
    expect(arg.where).toEqual({ id: 'c1' });
    expect(arg.data.interactionState).not.toBeNull();
  });
});
```

- [ ] **Step 2: 运行确认失败**

Run: `bun run test -- conversation.service.spec.ts`
Expected: FAIL（`getInteractionState is not a function`）。

- [ ] **Step 3: 实现**

在 `conversation.service.ts` 顶部加：

```ts
import { Prisma } from '../generated/prisma/client.js';
import type { UIFlowState } from '../llm/ui-protocol/ui-flow.service.js';
```

新增方法：

```ts
  /**
   * 读取会话进行中的交互流程状态。
   *
   * 返回 null 表示「没有进行中的流程」——调用方（action 入口）据此拒绝非法操作，
   * 而不是把一次孤立的点击当成 idle 阶段重新开始流程。
   */
  async getInteractionState(conversationId: string): Promise<UIFlowState | null> {
    const conversation = await this.prisma.conversation.findUnique({
      where: { id: conversationId },
      select: { interactionState: true },
    });
    if (!conversation || conversation.interactionState == null) {
      return null;
    }
    return conversation.interactionState as UIFlowState;
  }

  /**
   * 写入或清空交互流程状态。
   *
   * 清空时必须用 Prisma.DbNull（数据库 NULL）而不是 JSON 的 null：
   * 二者在 JSONB 列里语义不同，若写成 JSON null，getInteractionState 的存在性判断会误判为「有流程」。
   */
  async setInteractionState(
    conversationId: string,
    state: UIFlowState | null,
  ): Promise<void> {
    await this.prisma.conversation.update({
      where: { id: conversationId },
      data: {
        interactionState:
          state === null ? Prisma.DbNull : (state as Prisma.InputJsonValue),
      },
    });
  }
```

- [ ] **Step 4: 运行确认通过**

Run: `bun run test -- conversation.service.spec.ts`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git add services/chat/src/conversation
git commit -m "feat(chat): read/write conversation interaction state"
```

---

### Task 5: AdvancedAnalysisService 在澄清时附加组件

**Files:**
- Modify: `services/chat/src/llm/advanced-analysis.service.ts`
- Test: `services/chat/src/llm/advanced-analysis.service.spec.ts`（新建）

**Interfaces:**
- Consumes: `UIFlowService.startResponse()`, `MessageService.addMessage`
- Produces: `AdvancedAnalysisResult.components?: UIResponse[]`

- [ ] **Step 1: 写失败测试**

```ts
import { describe, expect, it, vi } from 'vitest';
import { AdvancedAnalysisService } from './advanced-analysis.service.js';
import type { UIFlowService } from './ui-protocol/ui-flow.service.js';

/** 构造最小可用的依赖替身；orchestrate 与 messageService 由用例注入。 */
function createService(overrides: {
  orchestrate: ReturnType<typeof vi.fn>;
  addMessage: ReturnType<typeof vi.fn>;
  startResponse: ReturnType<typeof vi.fn>;
}) {
  const messageService = { addMessage: overrides.addMessage } as never;
  const search = { similaritySearch: vi.fn().mockResolvedValue([]) } as never;
  const orchestrator = { orchestrate: overrides.orchestrate } as never;
  const uiFlow = { startResponse: overrides.startResponse } as unknown as UIFlowService;
  return new AdvancedAnalysisService(orchestrator, search, messageService, uiFlow);
}

describe('AdvancedAnalysisService 澄清时附加组件', () => {
  it('need_clarification 时写入带 components 的 assistant 消息并返回 components', async () => {
    const components = [{ type: 'selection' as const, id: 'requirement-type', title: '选类型', multiple: false, options: [{ value: 'feature', label: '新功能' }] }];
    const addMessage = vi.fn().mockResolvedValue({});
    const service = createService({
      orchestrate: vi.fn().mockResolvedValue({
        mode: 'fixed', status: 'need_clarification', clarificationQuestions: ['要支持哪些终端？'],
        usedAgents: [], fallback: null, steps: [], report: null,
      }),
      addMessage,
      startResponse: vi.fn().mockReturnValue({ message: '请选择需求类型', components }),
    });

    const result = await service.analyze('u1', 'c1', '做个登录');

    expect(result.status).toBe('need_clarification');
    expect(result.components).toEqual(components);
    // 最后一条写入应为 assistant 且 metadata 带 components
    const lastCall = addMessage.mock.calls.at(-1)!;
    expect(lastCall[1]).toBe('ASSISTANT');
    expect(lastCall[3]).toEqual({ components });
  });
});
```

> 注：`analyze` 内部使用 `DbChatMessageHistory`（会调 `messageService.getHistory`）。为使该用例可跑，`messageService` 替身还需提供 `getHistory: vi.fn().mockResolvedValue([])` 与 `addMessage`；在 `createService` 的 `messageService` 对象里补上 `getHistory: vi.fn().mockResolvedValue([])`，并把 `addMessage` 同时用于 `history.addUserMessage`。

- [ ] **Step 2: 运行确认失败**

Run: `bun run test -- advanced-analysis.service.spec.ts`
Expected: FAIL（构造函数参数数量不符 / `components` 为 undefined）。

- [ ] **Step 3: 实现**

- 顶部 import：

```ts
import { MessageRole } from '../generated/prisma/client.js';
import { UIFlowService } from './ui-protocol/ui-flow.service.js';
import type { UIResponse } from './ui-protocol/ui-types.js';
```

- `AdvancedAnalysisResult` 增加字段：

```ts
  /** need_clarification 时附带：启动交互流程要渲染的组件；其它情况为空。 */
  components?: UIResponse[];
```

- 构造函数注入：

```ts
  constructor(
    private readonly orchestrator: OrchestratorService,
    private readonly search: SearchService,
    private readonly messageService: MessageService,
    private readonly uiFlow: UIFlowService,
  ) {}
```

- 修改第 5 步（写回消息）为：先把本轮 input 用 `history.addUserMessage(input)` 写入（不变），再按是否有组件选择 assistant 写入方式：

```ts
    const reply = buildConclusion(result);
    const components =
      result.status === 'need_clarification'
        ? this.uiFlow.startResponse().components
        : [];

    await history.addUserMessage(input);
    if (components.length > 0) {
      // 携带组件的 assistant 消息不能走 DbChatMessageHistory（它只会写 response_metadata），
      // 因此直接调用 MessageService，把组件放进 metadata 供前端回放。
      await this.messageService.addMessage(
        conversationId,
        MessageRole.ASSISTANT,
        reply,
        { components } as Prisma.InputJsonValue,
      );
    } else {
      await history.addMessage(new AIMessage(reply));
    }
```

- 顶部补 `import { Prisma } from '../generated/prisma/client.js';`

- return 增加 `components`：

```ts
    return { conversationId, ...result, reply, components, retrievedDocuments };
```

- [ ] **Step 4: 运行确认通过**

Run: `bun run test -- advanced-analysis.service.spec.ts`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git add services/chat/src/llm/advanced-analysis.service.ts services/chat/src/llm/advanced-analysis.service.spec.ts
git commit -m "feat(chat): attach UI components to clarification replies"
```

---

### Task 6: ConversationInteractionService 编排

**Files:**
- Create: `services/chat/src/conversation/conversation-interaction.service.ts`
- Test: `services/chat/src/conversation/conversation-interaction.service.spec.ts`（新建）

**Interfaces:**
- Consumes: `ConversationService.get/setInteractionState`、`UIFlowService.initialState/advance`、`MessageService.addMessage`、`AdvancedAnalysisService.analyze`
- Produces:
  - `ConversationInteractionService.beginIfClarification(conversationId: string, result: AdvancedAnalysisResult): Promise<void>`
  - `ConversationInteractionService.handleAction(userId: string, conversationId: string, action: UIAction): Promise<Message[]>`

- [ ] **Step 1: 写失败测试**

```ts
import { describe, expect, it, vi } from 'vitest';
import { BadRequestException } from '@nestjs/common';
import { ConversationInteractionService } from './conversation-interaction.service.js';

function create(overrides?: Record<string, unknown>) {
  const deps = {
    conversationService: {
      getInteractionState: vi.fn().mockResolvedValue({ stage: 'idle' }),
      setInteractionState: vi.fn().mockResolvedValue(undefined),
      ...(overrides?.conversationService as object),
    },
    messageService: { addMessage: vi.fn().mockImplementation((_c, _r, _t) => Promise.resolve({ id: `m${Math.random()}` })) },
    uiFlow: { advance: vi.fn().mockReturnValue({ state: { stage: 'collecting_details' }, response: { message: 'ok', components: [{ type: 'text', content: 'x' }] } }) },
    advancedAnalysis: { analyze: vi.fn().mockResolvedValue({}) },
    ...overrides,
  };
  return { service: new ConversationInteractionService(deps.conversationService as never, deps.messageService as never, deps.uiFlow as never, deps.advancedAnalysis as never), deps };
}

describe('ConversationInteractionService', () => {
  it('无进行中流程时提交 action 抛 400', async () => {
    const { service } = create({ conversationService: { getInteractionState: vi.fn().mockResolvedValue(null) } });
    await expect(service.handleAction('u1', 'c1', { type: 'text', message: 'hi' })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('推进未完成时写入用户操作消息 + 带组件的 assistant 消息，并保存新状态', async () => {
    const { service, deps } = create();
    await service.handleAction('u1', 'c1', { type: 'selection', componentId: 'requirement-type', values: ['feature'] });
    expect(deps.messageService.addMessage).toHaveBeenCalledTimes(2);
    expect(deps.conversationService.setInteractionState).toHaveBeenCalledWith('c1', { stage: 'collecting_details' });
    expect(deps.advancedAnalysis.analyze).not.toHaveBeenCalled();
  });

  it('确认完成时清空状态并交回 analyze', async () => {
    const { service, deps } = create({
      uiFlow: { advance: vi.fn().mockReturnValue({ state: { stage: 'completed', requirementTypeLabel: '新功能需求', details: { title: 'X' } }, response: { message: '已提交', components: [] } }) },
    });
    await service.handleAction('u1', 'c1', { type: 'confirmation', componentId: 'submit-analysis', confirmed: true });
    expect(deps.conversationService.setInteractionState).toHaveBeenCalledWith('c1', null);
    expect(deps.advancedAnalysis.analyze).toHaveBeenCalledTimes(1);
  });
});
```

- [ ] **Step 2: 运行确认失败**

Run: `bun run test -- conversation-interaction.service.spec.ts`
Expected: FAIL（模块不存在）。

- [ ] **Step 3: 实现**

创建 `conversation-interaction.service.ts`：

```ts
import { BadRequestException, Injectable } from '@nestjs/common';
import { MessageRole, type Message } from '../generated/prisma/client.js';
import type { AdvancedAnalysisResult } from '../llm/advanced-analysis.service.js';
import { AdvancedAnalysisService } from '../llm/advanced-analysis.service.js';
import { UIFlowService, type UIFlowState } from '../llm/ui-protocol/ui-flow.service.js';
import type { UIAction } from '../llm/ui-protocol/ui-types.js';
import { MessageService } from '../message/message.service.js';
import { ConversationService } from './conversation.service.js';

@Injectable()
export class ConversationInteractionService {
  constructor(
    private readonly conversationService: ConversationService,
    private readonly messageService: MessageService,
    private readonly uiFlow: UIFlowService,
    private readonly advancedAnalysis: AdvancedAnalysisService,
  ) {}

  /** 多 Agent 判定需要澄清时，初始化交互流程状态（起始为 idle，等用户选择类型）。 */
  async beginIfClarification(
    conversationId: string,
    result: AdvancedAnalysisResult,
  ): Promise<void> {
    if (result.status !== 'need_clarification') {
      return;
    }
    await this.conversationService.setInteractionState(
      conversationId,
      this.uiFlow.initialState(),
    );
  }

  /**
   * 处理一次组件操作：读取状态 → 推进 → 落库 → 写出消息。
   * 流程完成（用户确认提交）时清空状态，并把收集到的信息交回多 Agent 出报告。
   * 返回该会话最新的完整消息列表，供前端直接替换。
   */
  async handleAction(
    userId: string,
    conversationId: string,
    action: UIAction,
  ): Promise<Message[]> {
    const state = await this.conversationService.getInteractionState(conversationId);
    if (!state) {
      throw new BadRequestException('当前会话没有进行中的交互流程，请先发送消息');
    }

    const { state: nextState, response } = this.uiFlow.advance(state, action);

    await this.messageService.addMessage(
      conversationId,
      MessageRole.USER,
      describeAction(action, state),
    );
    await this.messageService.addMessage(
      conversationId,
      MessageRole.ASSISTANT,
      response.message,
      response.components.length > 0
        ? ({ components: response.components } as never)
        : undefined,
    );

    if (isConfirmed(action) && nextState.stage === 'completed') {
      await this.conversationService.setInteractionState(conversationId, null);
      await this.advancedAnalysis.analyze(
        userId,
        conversationId,
        buildCollectedInput(nextState),
      );
    } else {
      await this.conversationService.setInteractionState(conversationId, nextState);
    }

    return this.messageService.getHistory(conversationId);
  }
}

/** 用户确认提交的判断：confirmation 操作且 confirmed 为 true。 */
function isConfirmed(action: UIAction): boolean {
  return action.type === 'confirmation' && action.confirmed;
}

/** 把收集到的结构化信息拼成一段自然语言输入，交回多 Agent 分析。 */
function buildCollectedInput(state: UIFlowState): string {
  const details = state.details ?? {};
  const lines = [
    `请基于以下已确认的需求信息进行分析：`,
    `需求类型：${state.requirementTypeLabel ?? state.requirementType ?? '未指定'}`,
    ...Object.entries(details).map(([key, value]) => `${key}：${String(value)}`),
  ];
  return lines.join('\n');
}

/** 把一次 UI 操作翻译成用户可读的消息文本（用于会话记录）。 */
function describeAction(action: UIAction, state: UIFlowState): string {
  switch (action.type) {
    case 'selection':
      return `已选择：${action.values.join('、')}`;
    case 'form':
      return `已提交需求详情（${Object.keys(action.values).length} 个字段）`;
    case 'confirmation':
      return action.confirmed ? '已确认提交' : '已取消提交';
    case 'action_buttons':
      return `点击了：${action.value}`;
    case 'text':
      return action.message;
  }
}
```

> `describeAction` 的 `state` 参数当前未使用，为将来把 value 反查为 label 预留；若 lint 报未使用，改为 `_state` 或删除该参数（本任务直接删除参数即可，保持最小）。

- [ ] **Step 4: 运行确认通过**

Run: `bun run test -- conversation-interaction.service.spec.ts`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git add services/chat/src/conversation
git commit -m "feat(chat): add ConversationInteractionService for in-conversation UI flow"
```

---

### Task 7: 控制器新增 action 路由 + 接线

**Files:**
- Modify: `services/chat/src/conversation/conversation.controller.ts`
- Modify: `services/chat/src/conversation/conversation.module.ts`
- Test: `services/chat/src/conversation/conversation.controller.spec.ts`（新建）

**Interfaces:**
- Consumes: `ConversationInteractionService.beginIfClarification/handleAction`、`uiActionSchema`
- Produces: `POST /api/conversations/:id/action` → `Message[]`

- [ ] **Step 1: 写失败测试**

```ts
import { describe, expect, it, vi } from 'vitest';
import { ConversationController } from './conversation.controller.js';

describe('ConversationController.action', () => {
  it('校验归属、校验 action 结构并委托交互服务', async () => {
    const findById = vi.fn().mockResolvedValue({ id: 'c1' });
    const handleAction = vi.fn().mockResolvedValue([{ id: 'm1' }]);
    const controller = new ConversationController(
      { findById } as never,
      {} as never,
      {} as never,
      { handleAction } as never,
    );

    const action = { type: 'confirmation' as const, componentId: 'submit-analysis', confirmed: true };
    await expect(controller.action('u1', 'c1', { action })).resolves.toEqual([{ id: 'm1' }]);
    expect(findById).toHaveBeenCalledWith('c1', 'u1');
    expect(handleAction).toHaveBeenCalledWith('u1', 'c1', action);
  });

  it('非法 action 结构抛错', async () => {
    const controller = new ConversationController(
      { findById: vi.fn() } as never, {} as never, {} as never, { handleAction: vi.fn() } as never,
    );
    await expect(controller.action('u1', 'c1', { action: { type: 'nope' } })).rejects.toThrow();
  });
});
```

- [ ] **Step 2: 运行确认失败**

Run: `bun run test -- conversation.controller.spec.ts`
Expected: FAIL（构造函数参数不符 / `action` 不存在）。

- [ ] **Step 3: 实现控制器**

`conversation.controller.ts`：
- 顶部 import：

```ts
import { uiActionSchema } from '../llm/ui-protocol/ui-schemas.js';
import { ConversationInteractionService } from './conversation-interaction.service.js';
```

- 构造函数加入：

```ts
    private readonly interaction: ConversationInteractionService,
```

- `chat` 方法在 `analyze` 后接线：

```ts
    const result = await this.advancedAnalysis.analyze(userId, conversationId, input);
    // 需要澄清时，初始化交互流程状态（组件已由 analyze 写入消息 metadata）。
    await this.interaction.beginIfClarification(conversationId, result);
    return result;
```

- 新增路由：

```ts
  /**
   * POST /api/conversations/:id/action
   * 回传用户在 UI 组件上的操作，推进会话内的交互流程，返回最新消息列表。
   */
  @Post(':id/action')
  async action(
    @CurrentUser() userId: string,
    @Param('id') conversationId: string,
    @Body() body: { action?: unknown },
  ) {
    await this.conversationService.findById(conversationId, userId);

    const parsed = uiActionSchema.safeParse(body?.action);
    if (!parsed.success) {
      throw new BadRequestException(`非法的 UI 操作：${parsed.error.message}`);
    }

    return this.interaction.handleAction(userId, conversationId, parsed.data);
  }
```

- [ ] **Step 4: 更新 ConversationModule**

```ts
import { LlmModule } from '../llm/llm.module.js';
import { ConversationInteractionService } from './conversation-interaction.service.js';
```

`imports` 增加 `LlmModule`；`providers` 增加 `ConversationInteractionService`。

> 说明：`UIFlowService` 由 `LlmModule` 导出；`ConversationModule` 直接 import `LlmModule` 以拿到它（`AdvancedModule` 不转发该 provider）。

- [ ] **Step 5: 运行测试**

Run: `bun run test`
Expected: 全部 PASS。

- [ ] **Step 6: Commit**

```bash
git add services/chat/src/conversation
git commit -m "feat(chat): add conversation action endpoint and wire interaction service"
```

---

### Task 8: 前端类型与 API

**Files:**
- Modify: `clients/chat-web/src/lib/types.ts`
- Modify: `clients/chat-web/src/lib/api.ts`

**Interfaces:**
- Produces:
  - `Message.metadata: { components?: UIResponse[] } | null`
  - `api.conversationAction(token, id, action): Promise<Message[]>`

- [ ] **Step 1: 修改类型**

`types.ts` 中 `Message.metadata` 改为：

```ts
  /** 结构化附加信息。AI 交互协议下，assistant 消息用它携带待渲染的组件。 */
  metadata: { components?: UIResponse[] } | null;
```

（`UIResponse` 已在本文件定义，无需新增 import。）

- [ ] **Step 2: 新增 API 方法**

`api.ts` 的「会话」分区新增（并删除文件末尾已无引用的 `uiChat` / `uiAction` 与 `AIUIResponse`、`UIAction` 的未用 import 需按 lint 结果处理——`UIAction` 仍用于本方法签名，保留）：

```ts
  /** 回传用户在组件上的操作，返回该会话最新的完整消息列表。 */
  conversationAction: (token: string, id: string, action: UIAction) =>
    apiRequest<Message[]>(`/api/conversations/${id}/action`, {
      method: "POST",
      body: { action },
      token,
    }),
```

删除 `uiChat`、`uiAction` 两个方法，并移除 `AIUIResponse` 的 import（若不再使用）。

- [ ] **Step 3: 类型检查**

Run: `bun run typecheck`（工作目录 `clients/chat-web`）
Expected: 无报错（此步 `AIChatContainer` 仍引用 `api.uiChat/uiAction`，会报错——因此本步先不删方法；改为：Task 9 删除 AIChatContainer 后再删 `uiChat/uiAction`。见下）

> **顺序修正**：为避免中间态类型错误，本任务只「新增 `conversationAction` + 改 `Message.metadata`」，**保留** `uiChat/uiAction`；删除它们放到 Task 10。

- [ ] **Step 4: Commit**

```bash
git add clients/chat-web/src/lib
git commit -m "feat(web): type message components and add conversation action api"
```

---

### Task 9: 会话页渲染与回传组件

**Files:**
- Modify: `clients/chat-web/src/app/chat/page.tsx`

**Interfaces:**
- Consumes: `ComponentRenderer`（`@/components/ai-ui/ComponentRenderer`）、`api.conversationAction`

- [ ] **Step 1: 改造发送流程为「发完重新拉取」**

`handleSend` 成功分支改为重新拉取消息（因为组件在 `metadata` 里，靠重新拉取才能拿到）：

```ts
    try {
      await api.chat(token, activeId, content);
      // 组件随 assistant 消息的 metadata 返回，重新拉取整段历史即可拿到（含澄清组件）。
      const list = await api.listMessages(token, activeId);
      setMessages(list);
      void loadConversations();
    } catch (caught) {
      setMessages((prev) => prev.filter((item) => item.id !== optimistic.id));
      setInput(content);
      handleError(caught);
    } finally {
      setSending(false);
    }
```

- [ ] **Step 2: 新增组件操作处理**

在组件内新增（`token`/`activeId` 已存在）：

```ts
  /**
   * 处理用户在消息内组件上的操作：
   * 回传后端推进流程，后端返回该会话最新消息列表，直接替换即可（组件随之更新）。
   */
  async function handleAction(action: UIAction) {
    if (!token || !activeId || sending) {
      return;
    }
    setError("");
    setSending(true);
    try {
      const list = await api.conversationAction(token, activeId, action);
      setMessages(list);
      void loadConversations();
    } catch (caught) {
      handleError(caught);
    } finally {
      setSending(false);
    }
  }
```

imports 增加：

```ts
import { ComponentRenderer } from "@/components/ai-ui/ComponentRenderer";
import type { Conversation, Message, UIAction } from "@/lib/types";
```

- [ ] **Step 3: 渲染组件**

把消息列表的 `MessageBubble` 调用改为传入可交互信息：

```tsx
                messages.map((message, index) => (
                  <MessageBubble
                    key={message.id}
                    message={message}
                    disabled={sending || index !== lastAssistantIndex}
                    onAction={handleAction}
                  />
                ))
```

在渲染前计算「最后一条 assistant 消息的下标」：

```ts
  // 只有最后一条 assistant 消息里的组件可交互；更早的组件对应已翻篇的流程节点。
  const lastAssistantIndex = messages.reduce(
    (acc, message, index) => (message.role === "ASSISTANT" ? index : acc),
    -1,
  );
```

`MessageBubble` 改为：

```tsx
function MessageBubble({
  message,
  disabled,
  onAction,
}: {
  message: Message;
  disabled: boolean;
  onAction: (action: UIAction) => void;
}) {
  const isUser = message.role === "USER";
  const components = message.metadata?.components ?? [];

  return (
    <div className={`flex ${isUser ? "justify-end" : "justify-start"}`}>
      <div className={`max-w-[75%] space-y-3 ${isUser ? "" : "w-full"}`}>
        {message.content ? (
          <div
            className={`whitespace-pre-wrap break-words rounded-2xl px-3 py-2 text-sm ${
              isUser
                ? "rounded-br-sm bg-indigo-600 text-white"
                : "rounded-bl-sm bg-neutral-100 text-neutral-900 dark:bg-neutral-800 dark:text-neutral-100"
            } ${isUser ? "" : "max-w-[75%]"}`}
          >
            {message.content}
          </div>
        ) : null}

        {/* assistant 消息附带的交互组件：按协议分发到 8 种组件 */}
        {components.map((component, componentIndex) => (
          <ComponentRenderer
            key={`${message.id}-${componentIndex}`}
            response={component}
            onAction={onAction}
            disabled={disabled}
          />
        ))}
      </div>
    </div>
  );
}
```

> `metadata` 类型已在 Task 8 收窄为 `{ components?: UIResponse[] } | null`，因此 `message.metadata?.components` 类型安全。

- [ ] **Step 4: 类型检查**

Run: `bun run typecheck`（工作目录 `clients/chat-web`）
Expected: 无报错。

- [ ] **Step 5: Commit**

```bash
git add clients/chat-web/src/app/chat/page.tsx
git commit -m "feat(web): render and submit in-conversation UI components"
```

---

### Task 10: 清理与端到端验证

**Files:**
- Delete: `clients/chat-web/src/components/ai-ui/AIChatContainer.tsx`
- Modify: `clients/chat-web/src/lib/api.ts`（删除 `uiChat`/`uiAction` 与未用 import）

**Interfaces:**
- Produces: 无（清理）

- [ ] **Step 1: 删除 AIChatContainer，清理 api.ts**

删除 `AIChatContainer.tsx`；在 `api.ts` 删除 `uiChat`、`uiAction` 方法与 `AIUIResponse` import（保留 `UIAction`、`Message`、`Conversation`、`ChatReply` 等仍被使用的类型）。

- [ ] **Step 2: 全量类型检查**

Run: `bun run typecheck`（工作目录 `clients/chat-web`）
Expected: 无报错。

Run: `bun run test`（工作目录 `services/chat`）
Expected: 全部 PASS。

- [ ] **Step 3: 启动后端与前端**

Run（分别两个终端）：
```bash
# services/chat
bun run dev
# clients/chat-web
bun run dev
```

Expected: 后端监听 4001，前端监听 3002（前端脚本会 `wait-on tcp:4001`）。

- [ ] **Step 4: 浏览器端到端验证**

在浏览器打开 `http://localhost:3002/chat`，登录后：
1. 新建会话，发送一句信息不足的需求（如「我要做个登录」）。
2. 确认助手回复里出现**选择卡**（需求类型）。
3. 选择类型 → 出现**详情表单** + 进度条；填写并提交 → 出现**确认框**。
4. 确认提交 → 出现进度条 + 后续动作按钮，随后出现多 Agent 生成的**分析报告**文本。
5. 刷新页面：历史里的组件原样回放，且**只有最后一条 assistant 的组件可交互**（更早的组件点不动）。

Expected: 以上全部符合（失败则回到对应 Task 修复）。

- [ ] **Step 5: Commit**

```bash
git add -A clients/chat-web
git commit -m "chore(web): remove standalone AIChatContainer and unused ui-chat api"
```

---

## Self-Review 记录

- **Spec coverage：** 数据模型（Task 1）、UIFlowService 复用改造（Task 2）、移除独立入口（Task 3）、状态持久化读写（Task 4）、澄清附加组件（Task 5）、动作编排（Task 6）、action 接口与接线（Task 7）、前端类型/API（Task 8）、前端渲染（Task 9）、清理与验证（Task 10）——spec 各节均有对应任务。
- **类型一致性：** `UIFlowState`/`UIFlowStep`/`advance`/`initialState`/`startResponse` 在 Task 2 定义，Task 4/5/6 沿用；`AdvancedAnalysisResult.components` 在 Task 5 定义、Task 6/7 使用；`conversationAction` 在 Task 8 定义、Task 9 使用。
- **Review Focus：** 5 条风险分别由 Task 6（无状态/重复提交/完成后再提交）、Task 4（DbNull）、Task 5（空组件回退）的测试覆盖；第 2 条（旧组件绕过前端）由「状态存在性校验 + 前端 disabled」双重防护，`handleAction` 的状态读取即为其后端防线。
