# LangGraph 学习笔记（结合本项目）

> 本篇只讲 LangGraph：状态、节点、边、子图、循环、并行、持久化、测试与踩坑。
> 所有结论都对应本仓库**真实存在**的代码，可以直接跳过去对照阅读。
> 配套阅读：[LangChain 学习笔记](./langchain-learning-notes.md)、[LangChain 与 LangGraph 从组件到 Agent 编排](./langchain-langgraph-guide.md)。
> 版本基线：`@langchain/langgraph` 声明 `^1.4.13`（实际安装 1.4.18）、`@langchain/core` `^1.2.14`、`zod` `^3.25.76`，见 [package.json](../services/chat/package.json)。

---

## 0. 这份笔记怎么读

如果你刚接触 LangGraph，先记住一句话：

> **LangGraph 不是「更聪明的 Prompt」，而是一个以「状态」为中心的工作流运行时。**

它解决的是「这一步之后该走哪、什么时候循环、什么时候停」的问题；模型调用、提示词、工具仍然由 LangChain 提供。

本项目里 LangGraph 被用在三个层次，本笔记也按这个顺序展开：

| 层次 | 文件 | 你在学什么 |
| --- | --- | --- |
| 主图 | [requirement-analysis-graph.ts](../services/chat/src/llm/graph/requirement-analysis-graph.ts) | StateGraph、条件边、意图路由、把子图当节点使用 |
| 子图 | [analysis-subgraph.ts](../services/chat/src/llm/graph/analysis-subgraph.ts)、[summary-subgraph.ts](../services/chat/src/llm/graph/summary-subgraph.ts)、[experts.ts](../services/chat/src/llm/graph/experts.ts) | ReAct 循环、Critic-Refine 循环、fan-out/fan-in 并行 |
| 持久化 | [runnable-memory.service.ts](../services/chat/src/llm/memory/runnable-memory.service.ts) | checkpointer、`thread_id`、`getState` / `updateState` |

先看一张总览图，后面每一节都只是把它拆开：

```text
HTTP 请求
  └─ AdvancedAnalysisService.analyze()          读取历史、检索文档、落库
       └─ OrchestratorService.orchestrate()     业务契约层（status / report / steps）
            └─ createAnalysisGraph(...).invoke()   ← 本篇主角：一张状态图
                 ├─ classifier（意图分类）
                 │    ├─ analyze → extract → clarify → analysis → risk → summary
                 │    ├─ query   → queryHandler
                 │    └─ chat    → chatHandler
                 ├─ analysisStep 内部：ReAct 子图（agent ⇄ tools）
                 └─ summaryStep  内部：Critic-Refine 子图（actor → critic ⇄ refine）
```

注意一个工程上的关键分层：**图是内部实现，`OrchestratorResult` 才是对外契约**。所以即使整个流程从「手写 if/else 编排」换成了 LangGraph，接口字段也没有变。这一点在 [orchestrator.service.ts](../services/chat/src/llm/agents/orchestrator.service.ts) 顶部的注释里写得很明白。

---

## 1. 心智模型：图 = 状态 + 节点 + 边

### 1.1 三个角色

| 概念 | 一句话解释 | 本项目例子 |
| --- | --- | --- |
| State（状态） | 一次执行中所有节点共享的「结构化黑板」 | `RequirementAnalysisState` |
| Node（节点） | 读状态、做事、返回「状态补丁」的 async 函数 | `classifier`、`extractStep` |
| Edge（边） | 决定下一个执行谁 | `addEdge` / `addConditionalEdges` |

一个很容易误解的点：

```text
节点不是「返回值」，
而是「对状态某个字段的更新指令」。
```

节点返回的 `{ extracted }` 不会成为下一次调用的参数，而是被 reducer 合并进全局 State，下个节点从 State 里读。

### 1.2 最小可运行骨架

把项目里的写法抽到最小，就是下面这几行（**示意代码**，不是仓库原文）：

```ts
const State = Annotation.Root({
  messages: Annotation<BaseMessage[]>({
    reducer: (prev, next) => prev.concat(next),
    default: () => [],
  }),
});

const graph = new StateGraph(State)
  .addNode('step', async (state) => ({ messages: [new AIMessage('ok')] }))
  .addEdge(START, 'step')
  .addEdge('step', END)
  .compile();

const finalState = await graph.invoke({ messages: [new HumanMessage('hi')] });
```

`START` / `END` 是常量，不是字符串字面量。项目里所有图都遵守这条，避免把 `"__end__"` 拼错。

---

## 2. 状态：Annotation.Root 与 reducer

### 2.1 为什么不能用一个普通对象当状态

普通对象只能「覆盖」。但对话场景通常需要「追加」：

- 每轮消息要**追加**到 `messages`；
- 工具轮次计数要**覆盖**；
- 评审意见要**覆盖**成最新一条。

LangGraph 用 **channel + reducer** 表达这个差异。你可以把每个字段想成一个有「合并规则」的单元格。

### 2.2 项目中两种 reducer 语义

**追加型**：直接复用官方 `MessagesAnnotation`。

```ts
export const RequirementAnalysisState = Annotation.Root({
  ...MessagesAnnotation.spec,
  // ...
});
```

`MessagesAnnotation.spec` 已经带好了 `messages` 的追加 reducer，所以节点里只返回**新增的那条消息**：

```ts
return { messages: [response] };
```

如果你在节点里返回「完整历史」，历史会被 reducer 再追加一次，几轮之后上下文直接翻倍。这个坑在 [runnable-memory.service.ts](../services/chat/src/llm/memory/runnable-memory.service.ts#L122-L125) 里有明确注释。

**覆盖型**：显式写 `reducer: (_previous, next) => next`。

项目里的 `intent`、`toolLoopCount`、`critique`、`reviseCount`、`activeExperts` 都是覆盖语义：只关心最新值，不保留历史版本。

### 2.3 一个真实的版本坑：`default` 必须配 `reducer`

在 `@langchain/langgraph` 1.4 里：

```ts
// 这样写在 v1.4 中 default 会被忽略（类型检查也过不去）
Annotation<string>({ default: () => '' })
```

项目的做法是**显式给出「后写覆盖」reducer + default**：

```ts
critique: Annotation<string>({
  reducer: (_previous, next) => next,
  default: () => '',
}),
```

这段经验在三个文件里重复出现（主图、summary 子图、expert 子图），不是复制粘贴偷懒，而是每个**独立编译**的图都需要自己声明默认值。

### 2.4 状态字段要「刻意收敛」

看 `RequirementAnalysisState` 的字段清单，你会发现它只保留**业务流程需要的数据**：

- `extracted` / `clarified` / `risk`：结构化中间产物；
- `analysisResult` / `summary`：文本结论；
- `intent`：路由依据；
- `critique` / `reviseCount`：与子图共享的控制字段。

而这些东西**不在** State 里：

| 不放进去的东西 | 原因 | 放在哪 |
| --- | --- | --- |
| 节点耗时、成败 | 是运行期观测数据，不是业务数据 | `onNodeRun` 回调 |
| 已生成 token | 不断增长，放进 State 会被 checkpoint 反复持久化 | `AnalysisStreamSink` 回调 |
| 检索到的文档 | 只服务于本次输入拼接 | `AdvancedAnalysisService` 局部变量 |

这是一个很值得抄的设计：**State 越干净，图越容易被测试和恢复。**

---

## 3. 节点与边：主图拆解

### 3.1 主图长什么样

来自 [requirement-analysis-graph.ts](../services/chat/src/llm/graph/requirement-analysis-graph.ts#L26-L39) 的 ASCII 图：

```text
                         ┌─(analyze)─ extractStep → clarifyStep → analysisStep
START → classifier ──────┤                        → riskStep → summaryStep → END
                         ├─(query)─── queryHandler ────────────────────────→ END
                         └─(chat)──── chatHandler  ────────────────────────→ END
```

对应代码（节选）：

```ts
new StateGraph(RequirementAnalysisState)
  .addNode('classifier', wrapNode('classifier', onNodeRun, classify))
  .addNode('queryHandler', ...)
  .addNode('chatHandler', ...)
  .addNode('extractStep', ...)
  .addNode('clarifyStep', ...)
  .addNode('analysisStep', ...)
  .addNode('riskStep', ...)
  .addNode('summaryStep', ...)
  .addEdge(START, 'classifier')
  .addConditionalEdges('classifier', routeByIntent)
  .addEdge('extractStep', 'clarifyStep')
  .addEdge('clarifyStep', 'analysisStep')
  .addEdge('analysisStep', 'riskStep')
  .addEdge('riskStep', 'summaryStep')
  .addEdge('summaryStep', END)
  .addEdge('queryHandler', END)
  .addEdge('chatHandler', END)
  .compile()
```

### 3.2 节点只做一件事

| 节点 | 职责 | 返回的补丁 |
| --- | --- | --- |
| `classifier` | 用结构化输出判断 `analyze/query/chat`，失败降级关键词 | `{ intent }` |
| `queryHandler` | 查询类问题直接回答 | `{ queryResponse, summary }` |
| `chatHandler` | 闲聊直接回答 | `{ chatResponse, summary }` |
| `extractStep` | 抽取结构化字段 | `{ extracted }` |
| `clarifyStep` | 判断信息是否足够 | `{ clarified }` |
| `analysisStep` | 调 ReAct 子图产出分析结论 | `{ analysisResult, toolLoopCount }` |
| `riskStep` | 风险评估 | `{ risk }` |
| `summaryStep` | 调 Critic-Refine 子图产出报告 | `{ summary, critique, reviseCount }` |

注意 `queryHandler` / `chatHandler` 额外写了 `summary`：这是为了兼容「只读 `summary` 字段」的旧调用方。状态字段的兼容成本，比接口层改一遍低。

### 3.3 条件边：路由函数保持纯函数

```ts
export function routeByIntent(
  state: AnalysisStateValue,
): 'extractStep' | 'queryHandler' | 'chatHandler' {
  switch (state.intent) {
    case 'query': return 'queryHandler';
    case 'chat':  return 'chatHandler';
    default:      return 'extractStep';
  }
}
```

为什么要拆成「`classifier` 节点 + `routeByIntent` 路由」两步，而不是在边里直接调用模型？

1. 分类是**有成本**的动作（一次模型调用），应该是一个可观测、可测试、可缓存的节点；
2. 路由函数保持纯函数，输入 State、输出节点名，单测不需要模型；
3. 职责分离：节点「写状态」，边「读状态做选择」。

### 3.4 节点命名的硬约束

LangGraph v1.4 不允许**节点 id 与状态字段同名**。本图状态里有 `risk`、`summary`，所以节点统一加 `Step` 后缀：

```text
extractStep / clarifyStep / analysisStep / riskStep / summaryStep
```

但对内上报的逻辑名仍然是 `extract / clarify / analysis / risk / summary`，由 `wrapNode` 的 `name` 参数决定。**注册名**和**观测名**分离，界面上的 `steps` 就不会出现 `xxxStep` 这种实现细节。

### 3.5 `invoke` 的输入是一个「初始状态」

主图入口：

```ts
const finalState = await graph.invoke({
  messages: [new HumanMessage(analysisInput)],
});
```

几个细节：

- 只传 `messages` 即可，其余字段由 `default` 或 `undefined` 起步；
- 返回的是**终态**，所以可以从里面取 `finalState.summary`、`finalState.intent`；
- 输入状态的形状必须与图声明的 State 兼容，TypeScript 会帮你挡掉拼错的字段。

### 3.6 「图跑完了」不等于「业务完成」

这是本项目一个很值得注意的设计：

- 图本身在 `analyze` 分支上是**线性跑完**的；
- 「是否需要澄清」不是图里的条件边，而是图跑完后在 `OrchestratorService` 里读 `clarified` 做终态判定：

```ts
const decision = toClarifyDecision(finalState.clarified ?? {});
if (decision.needsClarification) {
  return { status: 'need_clarification', /* ... */ };
}
```

这提醒我们：**不要为了「图形漂亮」把所有业务判断都塞进边里**。有些判断属于「本次执行的业务结论」，放在图外反而更清晰，也更容易改。

---

## 4. 子图：局部复杂，整体清晰

### 4.1 为什么需要子图

看主图会发现：`analysisStep` 和 `summaryStep` 内部都有「循环」。如果把循环直接画进主图，主图会变成一团回边，难以阅读。

项目采用的策略是：

> **把带循环的部分封装成子图，主图只保留「一次调用一步」的线性结构。**

| 子图 | 循环形态 | 循环闸门 |
| --- | --- | --- |
| ReAct 分析子图 | `agent → tools → agent` | `toolLoopCount < MAX_TOOL_LOOPS`（6） |
| Critic-Refine 汇总子图 | `actor → critic → refine → critic` | `reviseCount < MAX_REVISIONS`（2） |
| Supervisor 多专家子图 | fan-out 并行，aggregator fan-in | `activeExperts` 决定扇出范围 |

### 4.2 子图状态：只有「两边都定义」的键才会传递

`AnalysisSubgraphState` 与主图共享三个键：

```text
messages / toolLoopCount / analysisResult
```

这不是巧合：只有主图与子图都声明了同名字段，LangGraph 才会在两者之间传递。主图里保留 `toolLoopCount` 的唯一目的，就是让子图的计数能回到主图，供对外观测（`OrchestratorResult.toolLoopCount`）使用。

### 4.3 为什么用「节点内手动 invoke 子图」，而不是直接挂子图

项目在两个地方都选择了手动调用：

```ts
const result = await analysisSubGraph.invoke({
  messages: state.messages,
  toolLoopCount: state.toolLoopCount,
});
return {
  analysisResult: result.analysisResult,
  toolLoopCount: result.toolLoopCount,
};
```

原因写在注释里，也很关键：

> 如果直接把子图 `addNode` 挂上去，子图内部产生的 `messages` 会顺着共享通道冒泡回主图，导致同一批消息被重复追加。

而手动 invoke 相当于加了一层「防腐层」：**只取子图的最终产物，不带走子图的过程消息**。

代价是：子图的中间状态不会出现在主图的 checkpoint 里。本项目主图没有 checkpointer，所以这个代价可以接受；如果将来要做「单个节点的恢复/回放」，这种边界就需要重新设计。

### 4.4 子图只编译一次

在 `createAnalysisGraph` 里：

```ts
const analysisSubGraph = createAnalysisSubGraph(model, undefined, extraTools);
const summarySubGraph = createSummarySubGraph(model, stream);
```

两个子图在构建主图时编译一次，`analysisStep` / `summaryStep` 每次执行复用同一个编译产物。这避免了「每次请求都重新 register node / compile」的开销。

注意主图本身是在 `OrchestratorService.orchestrate()` 里**每次请求构建**的（因为要注入本次的 `stream` / `analysisRunner`）。这是一个可以接受的折中：构建图是纯内存操作，而编译子图更重。

---

## 5. ReAct 循环：`analysis-subgraph.ts`

### 5.1 结构

```text
START → agent ──(有 tool_calls 且未达上限)──→ tools ──┐
          ↑                                           │
          └───────────────────────────────────────────┘
          │
          └──(无 tool_calls 或已达上限)──→ finalize → END
```

对应代码（节选）：

```ts
new StateGraph(AnalysisSubgraphState)
  .addNode('agent', async (state) => {
    const response = await modelWithTools.invoke([
      new SystemMessage(systemPrompt),
      ...state.messages,
    ]);
    return { messages: [response] };
  })
  .addNode('tools', async (state) => {
    const result = await toolNode.invoke(state);
    return {
      messages: result.messages,
      toolLoopCount: state.toolLoopCount + 1,
    };
  })
  .addNode('finalize', async (state) => ({
    analysisResult: extractAnalysis(state.messages),
  }))
  .addEdge(START, 'agent')
  .addConditionalEdges('agent', routeAfterAgent)
  .addEdge('tools', 'agent')
  .addEdge('finalize', END)
  .compile();
```

### 5.2 三个容易混淆的 API

| API | 它做什么 | 它不做什么 |
| --- | --- | --- |
| `model.bindTools(tools)` | 把工具签名附着到请求上，告诉模型「有哪些工具」 | 不执行任何工具 |
| `ToolNode(tools)` | 读取最后一条 AIMessage 的 `tool_calls`，执行并产出 ToolMessage | 不负责判断「该不该调」 |
| `routeAfterAgent(state)` | 判断「继续调工具」还是「收口」 | 不执行模型、不改状态 |

### 5.3 循环闸门：为什么必须有计数器

ReAct 的失败模式很固定：模型一直觉得「信息还不够」，无限调工具。只靠提示词「信息足够就停」是不可靠的，所以项目用了**双保险**：

1. 提示词层：明确「同一工具、同一参数最多调一次」「信息足够后直接输出结论」；
2. 运行时层：`toolLoopCount` 每跑一轮 `tools` 就 +1，达到 `MAX_TOOL_LOOPS = 6` 后，路由强制走 `finalize`。

路由代码：

```ts
if (hasToolCalls(lastMessage) && state.toolLoopCount < MAX_TOOL_LOOPS) {
  return 'tools';
}
return 'finalize';
```

`test-subgraph.ts` 的 Case 4 用一个「永远返回 tool_calls」的假模型验证了这条闸门：必然跑满 6 轮后收口，不会死循环。

### 5.4 finalize：从消息历史里「捞」结论

ReAct 循环中间那些 AIMessage 往往 `content` 为空（只有 `tool_calls`）。`finalize` 会从后往前找**最后一条有文本的 AI 消息**；如果一条都没有（比如被上限强制退出），返回一段降级文案，保证 `analysisResult` 永远是非空字符串。

这是一个很实用的细节：**下游节点不应该处理 `undefined`**。在子图边界上把空值收敛掉，主图就更简单。

### 5.5 工具来源可以混装

```ts
const tools = [...analysisTools, ...extraTools];
```

内置工具和 MCP 工具被合并成一份清单，同时用于 `bindTools` 和 `ToolNode`。模型不需要知道工具来自哪里，执行机制也完全一致。

但提示词层还要额外补一句 MCP 工具的用途——因为工具签名只说明「叫什么、参数是什么」，不说明「什么时候值得用」。`buildAnalystSystemPrompt` 做的就是这件事。

---

## 6. Critic-Refine 循环：`summary-subgraph.ts`

### 6.1 结构

```text
START → actor ──→ critic ──(通过／达上限)──→ END
                    ↑                        │
                    └────────(未通过)────────┘
                              refine
```

代码上有一个值得注意的写法：

```ts
.addConditionalEdges('critic', shouldRefine, {
  [END]: END,
  refine: 'refine',
})
```

第三个参数是「路由结果 → 目标节点」的映射表。好处是路由函数可以返回语义化字符串（`refine`）或 `END`，由映射统一翻译成图内部标识。

### 6.2 让「是否通过」变成布尔值

评审节点用结构化输出：

```ts
const critiqueSchema = z.object({
  pass: z.boolean(),
  critique: z.string(),
  issues: z.array(z.string()).optional(),
});
```

这样 `shouldRefine` 不需要解析自然语言，只需要看 `critique` 是否为空：

```ts
if (state.reviseCount >= MAX_REVISIONS) return END;
if (!state.critique || state.critique.trim() === '') return END;
return 'refine';
```

注意顺序：**硬上限放在最前面**。它是唯一不依赖评审结果的兜底，保证无论 Critic 多严格，流程一定终止。

### 6.3 软闸门同样重要

Critic-Refine 最常见的翻车方式是「评审方无限挑刺」。项目在提示词里明确：

- 只检查 4 条核心要素；
- 避免主观评价（如「语言不够优美」）；
- 不要过度严格。

再配合 `MAX_REVISIONS = 2` 的硬上限，形成「软约束 + 硬兜底」。

### 6.4 refine 的收敛策略

`REFINE_SYSTEM_PROMPT` 要求「只改被指出的问题，其余保持不变」。这不是礼貌问题，而是收敛性问题：如果每次修订都整篇重写，修订就可能引入新问题，Critic 再次打回，循环永远不收敛。

### 6.5 流式与「重写」的配合

`refineNode` 会先调用 `stream?.onReset?.()`：

```ts
stream?.onReset?.();
```

因为修订是整篇重写：前端如果不清空初版，用户会看到「初版 + 修订版」首尾相接，像两份矛盾的报告。

这提醒我们：**流式输出不只是 `onToken`**。当输出可能被整体替换时，还需要一个「重置」信号。

---

## 7. 并行：Supervisor + 多专家（`experts.ts`）

### 7.1 结构

```text
                     ┌─(被选中)─→ functionalExpert  ─┐
                     ├─(被选中)─→ performanceExpert ─┤
START → supervisor ──┤                                ├─→ aggregator → END
                     ├─(被选中)─→ securityExpert    ─┤
                     └─(被选中)─→ complianceExpert  ─┘
```

### 7.2 fan-out 的开关：条件边返回数组

```ts
export function routeToExperts(state: SupervisorStateValue): ExpertNodeName[] {
  const active = state.activeExperts.length > 0
    ? state.activeExperts
    : ['functional'];
  return active.map((name) => EXPERT_NODE_NAME[name]);
}
```

返回**节点名数组**，LangGraph 会把数组里的节点放进同一个 superstep 并行执行。未被选中的专家不会被路由到，既不执行也不消耗 token。

### 7.3 fan-in 的隐含语义：barrier

四位专家都有一条指向 `aggregator` 的边。因为它们在同一个 superstep 完成，`aggregator` 只会在下一个 superstep **执行一次**，相当于一个 barrier。

这带来一个约束：`aggregator` 里不能假设「某位专家一定跑过」，只能合并 `activeExperts` 里列出的专家：

```ts
const sections = active.map((name) => {
  const text = state[EXPERT_OUTPUT_FIELD[name]] ?? '';
  return `## ${EXPERT_LABEL[name]}\n\n${text || '（该专家未产出结论）'}`;
});
```

如果把四个字段无脑拼进去，报告里会出现一堆「本需求无需性能评审」的噪声。

### 7.4 参数化工厂：同一份模板，四种配置

四位专家共享同一个 `createExpertSubGraph`：

```ts
createExpertSubGraph({
  model,
  tools: [searchRequirementTool, checkConflictsTool],
  systemPrompt: FUNCTIONAL_EXPERT_PROMPT,
  outputField: 'functionalResult',
  label: EXPERT_LABEL.functional,
});
```

差异只在「工具集 / 提示词 / 输出字段」。这比复制四份图代码更不容易漂移。

`buildExpertResultPatch` 用 `switch` 而不是 `{ [outputField]: text }`，是为了让 TypeScript 推断出「四个单字段对象」的联合类型，避免退化成索引签名后到处 `as`。这是一个小的类型技巧，但很值得学。

### 7.5 这个子图当前没有接入主流程

重要边界：`createAnalysisSupervisorSubGraph` 在仓库里**只有定义，没有业务调用点**。主图的 `analysisStep` 目前调用的是：

- 内置 ReAct 子图（默认）；或
- `DeepAnalysisService`（`features.deepAnalysis` 开启时）。

所以阅读 `experts.ts` 时，应当把它当作「并行编排的教学实现」，而不是「线上正在跑的路径」。这也是读源码时最重要的习惯：**先确认调用点，再判断它是不是主流程。**

---

## 8. 运行期旁路：观测、流式、可替换执行器

### 8.1 节点观测：不要在 State 里塞耗时

`wrapNode` 在节点执行前后计时，通过回调上报：

```ts
onNodeRun?.({
  agent: name,
  status: 'succeeded',
  durationMs: Date.now() - startedAt,
});
```

失败时先上报 `failed`，再原样抛出，让 LangGraph 正常终止图执行。对应地在 `OrchestratorService` 里：

```ts
(run) => {
  usedAgents.push(run.agent);
  steps.push({ ...run });
  options.onStep?.(step);
}
```

于是 `steps` 天生「只记录实际跑过的节点」：`query` 意图不会出现 `extract`，`chat` 意图不会出现 `risk`。这比事后猜「应该跑了哪些节点」可靠得多。

### 8.2 流式输出：为什么用回调而不是 State

`AnalysisStreamSink` 只有两个方法：

```ts
export interface AnalysisStreamSink {
  onToken?(chunk: string): void;
  onReset?(): void;
}
```

它不进入 State，原因在 [streaming.ts](../services/chat/src/llm/streaming.ts#L1-L12) 顶部写得很清楚：

- token 是运行期临时现象，不是业务流程数据；
- 放进 State 会让 checkpoint / 子图合并多背一份不断增长的字符串；
- 用回调旁路传出后，State 只保存最终结果。

还有一个工程细节：项目把 `stream?.onToken` 包成局部箭头函数再传下去，避免裸方法引用丢失 `this`。

### 8.3 可替换执行器：一个节点内的「策略模式」

`analysisStep` 支持两种实现：

```ts
if (analysisRunner) {
  return analysisRunner(state.messages);
}
// 默认：内置 ReAct 子图
```

`AnalysisRunner` 的接口被收敛成：

```ts
type AnalysisRunner = (messages: BaseMessage[]) => Promise<AnalysisRunResult>;
// AnalysisRunResult = { analysisResult: string; toolLoopCount: number }
```

这带来三个好处：

1. 主图不需要知道结论是 `ToolNode` 循环产出的，还是 `deepagents` 的自主循环产出的；
2. 单测可以塞一个假执行器；
3. NestJS 服务不会「泄漏」进图里——图只认识函数，不认识 DI 容器。

这是把「图」和「业务服务」解耦的一个标准做法：**依赖通过参数注入，接口尽量小。**

---

## 9. 持久化与记忆：两条不同的路

### 9.1 主图没有 checkpointer

`createAnalysisGraph(...).compile()` 没有传 `checkpointer`。这意味着：

- 每次 `invoke` 都是一次独立执行；
- 没有「暂停/恢复」「时间旅行」「按 thread 存状态」；
- 对话历史由 `DbChatMessageHistory` 从 PostgreSQL 读取，再拼进输入。

为什么不给主图加 checkpointer？因为本项目的「会话记忆」边界在数据库，`OrchestratorService` 也是无状态的。给主图加 checkpointer 会引入第二套状态存储，反而容易不一致。

### 9.2 单节点记忆图：checkpointer 的标准用法

`RunnableMemoryService` 展示了另一种场景：只需要「记住对话」，不需要复杂编排。

```ts
new StateGraph(MessagesAnnotation)
  .addNode('assistant', assistant)
  .addEdge(START, 'assistant')
  .compile({ checkpointer });
```

调用时用 `thread_id` 区分会话：

```ts
await graph.invoke(
  { messages: [new HumanMessage(input)] },
  { configurable: { thread_id: sessionId } },
);
```

几个配套 API：

| API | 用途 |
| --- | --- |
| `getState({ configurable: { thread_id } })` | 读取某会话最新 checkpoint，不触发模型 |
| `updateState(config, patch)` | 手动追加消息 / 修正状态 |
| `checkpointer.deleteThread(threadId)` | 清空某会话 |

### 9.3 一个常见误解

> 「挂了 checkpointer 就等于有记忆。」

不对。checkpointer 只是**存状态**；你还要决定：

- 哪些消息进状态（`messages`）；
- 发给模型前是否裁剪（`trimmed` 版本）；
- `thread_id` 从哪来（本项目是 `sessionId`）。

`RunnableMemoryService` 里，`full` 和 `trimmed` 两个图共享同一个 `MemorySaver`，所以两种模式看到的是同一段历史；裁剪只影响「发给模型的那一份」，不影响存储。这个分层非常值得记住：

```text
历史事实（存储）  ≠  本次请求的上下文预算（裁剪）
```

### 9.4 MemorySaver 的边界

`MemorySaver` 把 checkpoint 放在进程内存里：

- 服务重启即丢失；
- 多实例之间不共享。

生产环境应换成数据库版 checkpointer，接口一致，替换实现即可。本项目则更彻底：主业务直接走 PostgreSQL 消息表，不依赖 LangGraph 的持久化。

---

## 10. 测试与调试

### 10.1 单元测试：假 Agent + 假模型

[requirement-analysis-graph.spec.ts](../services/chat/src/llm/graph/requirement-analysis-graph.spec.ts) 的做法：

- 五个子 Agent 全部用 `vi.fn()` 假实现；
- 模型用假对象，同时满足三种调用形态：
  - `withStructuredOutput` → 意图分类 / Critic 评审；
  - `invoke` → actor / refine / query / chat；
  - `bindTools(...).invoke` → ReAct 子图的 agentNode。

好处：不发外部请求、不花 token、可以精确断言「走了哪条路径」。

断言路径的方式很值得抄：**给图注入 `onNodeRun` 回调，把节点名 push 进数组**，然后断言数组内容，而不是去解析日志。

### 10.2 两个真模型脚本

| 脚本 | 目的 | 命令 |
| --- | --- | --- |
| [test-graph.ts](../services/chat/src/llm/graph/test-graph.ts) | 7 个意图路由用例，验收线 ≥ 85% | `cd services/chat` 后 `bun run src/llm/graph/test-graph.ts` |
| [test-subgraph.ts](../services/chat/src/llm/graph/test-subgraph.ts) | 5 个 ReAct 子图用例，含「工具轮次上限」 | `bun run src/llm/graph/test-subgraph.ts` |

它们不是 vitest 用例，而是**一次性脚本**：靠退出码表达成功/失败，方便 CI 或手动验收。

`test-subgraph.ts` 的 Case 4 特别值得看：它构造了一个「永远返回 tool_calls」的假模型，验证子图必然在 `MAX_TOOL_LOOPS` 轮后收口。**测试循环，必须测试「循环会不会停」。**

### 10.3 调试时先看什么

1. **路径**：`steps` / `usedAgents` 是否符合预期？`query` 意图却跑了 `extract`，说明分类或路由错了。
2. **终态**：`finalState` 里目标字段是否有值？没有值先看对应节点是否真的执行。
3. **子图边界**：主图有 `analysisResult`，但子图里是空？检查两边是否都声明了这个键。
4. **模型侧**：结构化输出报 400？先确认是否显式传了 `method: 'functionCalling'`。

---

## 11. 踩坑清单

按「最容易在真实项目里炸」的顺序排列：

| # | 坑 | 现象 | 本项目写法 |
| --- | --- | --- | --- |
| 1 | `Annotation({ default })` 不带 reducer | 默认值不生效，字段是 `undefined` | `default` + 覆盖型 reducer |
| 2 | 节点 id 与状态字段同名 | 图编译/注册报错 | 节点加 `Step` 后缀，观测名另存 |
| 3 | 节点返回完整 `messages` | 历史翻倍膨胀 | 只返回新增消息 |
| 4 | 直接挂子图导致 messages 冒泡 | 主图消息被重复追加 | 节点内 `subgraph.invoke()`，只取产物 |
| 5 | 条件边返回未注册的节点名 | 运行时找不到节点 | 用常量 / 映射表，路由函数返回联合类型 |
| 6 | 循环没有硬上限 | 模型反复调工具，请求不返回 | `toolLoopCount` / `reviseCount` + 强制收口 |
| 7 | 结构化输出未指定 `functionCalling` | DeepSeek 返回 400 | 显式 `{ method: 'functionCalling' }` |
| 8 | 把耗时/token 放进 State | checkpoint 膨胀、状态语义混乱 | 回调旁路 |
| 9 | 以为主图有持久化 | 找不到 checkpoint / 无法恢复 | 主图 `.compile()` 无 checkpointer，历史走 DB |
| 10 | 以为 `experts.ts` 在线上跑 | 找不到调用点，误判主流程 | 先 grep 调用点，再判断状态 |

第 7 条在本项目出现了三次（分类器、Critic、Supervisor），注释里都写了同一句经验：LangChain 默认按「模型名不以 `gpt-` 开头即支持 `json_schema`」做启发式判断，会对 DeepSeek 误发它不支持的 `response_format`。

---

## 12. 练习题（基于本项目改，不动业务）

1. **加一个节点**：在 `analyze` 链的 `riskStep` 之后加一个 `priorityStep`，输出 `{ priority: 'P0' | 'P1' | 'P2' }`，并让 `summaryStep` 的输入带上它。
   - 关键点：State 字段、节点名不能与字段同名、主图与 summary 子图都要声明这个键（如果子图要用）。
2. **改一条路由**：让 `analyze` 意图在 `clarified.needsClarification === true` 时直接走 `END`，而不是跑完整条链。
   - 关键点：这会改变「图跑完后再判定」的现有语义；想一想 `OrchestratorService` 里哪些代码需要跟着改。
3. **给主图加 checkpointer**：用 `MemorySaver`，以 `conversationId` 作为 `thread_id`。
   - 关键点：输入是否还要每次带完整历史？`DbChatMessageHistory` 会不会变成两份真相？
4. **把专家子图接进主图**：让 `analysisStep` 在某个开关下调用 `createAnalysisSupervisorSubGraph`。
   - 关键点：返回契约仍是 `{ analysisResult, toolLoopCount }`，否则主图下游会断。
5. **写一个会失败的测试**：构造一个「Critic 永远不通过」的假模型，断言修订次数恰好停在 `MAX_REVISIONS`。
   - 关键点：这类测试比「正常路径」更能保护循环闸门。

---

## 13. 一页速查

```text
定义状态      Annotation.Root({ ...MessagesAnnotation.spec, x: Annotation<T>({ reducer, default }) })
建图          new StateGraph(State)
加节点        .addNode('id', async (state) => patch)
线性边        .addEdge('a', 'b') / .addEdge(START, 'a') / .addEdge('z', END)
条件边        .addConditionalEdges('a', router)            // router 返回节点名或数组
              .addConditionalEdges('a', router, { [END]: END, b: 'b' })
编译          .compile() / .compile({ checkpointer })
执行          await graph.invoke(initialState, { configurable: { thread_id } })
读状态        await graph.getState(config)
改状态        await graph.updateState(config, patch)
工具循环      model.bindTools(tools) + new ToolNode(tools) + tools → agent 回边
并行          router 返回节点名数组；下游节点等同一 superstep 完成后执行一次
子图          graph.invoke(subState)，只取需要的产物，别让 messages 冒泡
```

最后用一句话收尾：

> **LangGraph 的价值不在于「让模型更聪明」，而在于把「什么时候循环、什么时候分支、什么时候停」从自然语言里拿出来，变成可读、可测、可观测的代码。**
