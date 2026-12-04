# 第一部分：LangChain 与 LangGraph，从组件到 Agent 编排

> 核对日期：2026-11-03。本文以当前仓库源码为准，是学习讲解，不是功能实施计划。
> 阅读对象：已经了解 TypeScript、NestJS，希望理解项目中 LLM 应用如何工作的开发者。
> 配套：[第二部分：记忆系统](./memory-system-guide.md) · [第三部分：RAG](./rag-guide.md)。

## 1. 先建立整体认识

这个项目不是训练大模型，而是在已有模型之上构建应用：

```text
用户请求
  -> NestJS：身份、接口、依赖注入
  -> 业务服务：读取历史、检索文档、组织输入
  -> LangGraph：决定执行哪些节点、如何分支和循环
  -> LangChain：提示词、模型、解析器、工具等组件
  -> 模型服务 / 本地工具 / MCP 服务
  -> 业务服务：整理结果、保存消息、返回界面组件
```

三个核心问题分别是：

| 问题 | 主要负责者 | 例子 |
| --- | --- | --- |
| 这一步怎么调用模型或工具？ | LangChain | `prompt.pipe(model).pipe(parser)` |
| 下一步做什么，什么时候结束？ | LangGraph | 分类后走分析、直答或闲聊 |
| 谁可以调用，结果存哪里？ | NestJS 与业务服务 | JWT、Prisma、SSE、消息落库 |

两者不是互斥框架。LangChain 提供组件和高层 Agent 能力，LangGraph 提供有状态工作流运行时；也可以只用 LangGraph 配普通函数或其他模型 SDK。

**本项目已覆盖核心概念和部分进阶模式，但并非所有示例都已接入主业务。**

## 2. 当前能力与源码地图

状态约定：

- **业务接入**：当前业务调用链确实使用。
- **独立示例**：存在可阅读的代码或测试，但不能据此断言主流程已使用。
- **扩展知识**：帮助进一步学习，不代表项目已实现。

| 能力 | 入口 | 状态与边界 |
| --- | --- | --- |
| 模型工厂与依赖注入 | [model.factory.ts](../services/chat/src/llm/model.factory.ts)、[llm.module.ts](../services/chat/src/llm/llm.module.ts) | 业务接入，Nest 容器共享模型客户端 |
| `invoke` / `batch` / `stream` | [llm.service.ts](../services/chat/src/llm/llm.service.ts) | 基础演示入口，部分能力复用于业务 |
| LCEL 调用链 | [requirement.chain.ts](../services/chat/src/llm/requirement.chain.ts) | 提示词、模型与解析器组合 |
| 结构化抽取 | [requirement.service.ts](../services/chat/src/llm/requirement.service.ts) | 结构化抽取接口；主图分类与评审也使用结构化输出 |
| 主分析图 | [requirement-analysis-graph.ts](../services/chat/src/llm/graph/requirement-analysis-graph.ts) | 业务接入，意图路由与子图调用 |
| ReAct 分析 | [analysis-subgraph.ts](../services/chat/src/llm/graph/analysis-subgraph.ts) | 关闭 `deepAnalysis` 后使用的分析路径 |
| Deep Agent | [deep-analysis.service.ts](../services/chat/src/llm/agents/deep-analysis.service.ts) | 当前 YAML 开启，替换 `analysisStep` |
| 评审与修订 | [summary-subgraph.ts](../services/chat/src/llm/graph/summary-subgraph.ts) | 业务接入，最多修订两次 |
| Supervisor 多专家 | [experts.ts](../services/chat/src/llm/graph/experts.ts) | 有实现；未发现 `createAnalysisSupervisorSubGraph` 的业务调用点 |
| MCP 桥接 | [mcp-to-langchain.ts](../services/chat/src/mcp/mcp-to-langchain.ts) | 工具扩展入口；能否实际使用取决于连接结果 |
| 主图检查点与中断恢复 | 主分析图目前 `.compile()` 未传检查点 | 扩展知识；独立记忆示例不等于主图具备恢复能力 |

依赖版本依据 [package.json](../services/chat/package.json)：`langchain` 为 `1.5.14`，`@langchain/langgraph` 声明为 `^1.4.13`，`deepagents` 为 `1.15.1`。带 `^` 的值是版本范围，不是对当前安装精确版本的声明。

官方文档会持续变化。例如当前官方 Graph API 文档包含 `StateSchema` 风格，而本项目使用 `Annotation.Root`。学习时先理解语义，不要把不同版本示例直接混用。

## 3. LangChain：把一次模型调用拆开理解

### 3.1 模型客户端不是模型本体

`createChatModel()` 创建 `ChatOpenAI` 客户端，把模型名、温度、输出上限、密钥和 `baseURL` 交给它。

虽然类叫 `ChatOpenAI`，配置成兼容地址后也能调用 DeepSeek。它负责组织 HTTP 请求和统一返回结构，不会把 DeepSeek 权重加载到 NestJS 内存。

```text
ChatOpenAI 实例
  = 模型服务的客户端配置与调用能力
  != 模型权重
  != 某个用户的会话记忆
```

因此多个 Agent 可以共享一个客户端，但使用不同提示词。共享客户端不意味着自动共享聊天记录。

NestJS 通过 `CHAT_MODEL` 这个 `Symbol` 令牌注入对象。`import type` 只提供编译期类型，运行时会擦除；真正决定容器取哪个对象的是注入令牌与 provider 注册。

### 3.2 消息协议比字符串拼接多了什么

| 消息 | 作用 |
| --- | --- |
| `SystemMessage` | 应用设定的行为与输出规则 |
| `HumanMessage` | 用户输入 |
| `AIMessage` | 模型输出，也可能携带 `tool_calls` |
| `ToolMessage` | 工具执行结果，通过 `tool_call_id` 对应调用 |

消息角色不是装饰文字，而是模型接口协议的一部分。把所有历史拼成一段 `HumanMessage` 可以工作，但与保留真实角色数组不同：角色边界变成文本说明，工具调用的结构也不会自动保留。

本项目主业务确实采用“历史转文本，再放入本轮输入”的方式，详见第二篇。

### 3.3 Prompt、Runnable、LCEL 的关系

`ChatPromptTemplate` 把变量变成消息；模型把消息变成回答；解析器把回答变成调用方需要的格式。

```text
{ input: "登录需要短信验证码" }
  -> ChatPromptTemplate
  -> ChatPromptValue / 消息
  -> ChatOpenAI
  -> AIMessage
  -> StringOutputParser
  -> string
```

项目核心写法如下，省略了导入和 DI，增加了说明性注释：

```ts
// 每个组件都遵循 Runnable 调用协议，上一段输出交给下一段。
const chain = requirementPromptTemplate
  .pipe(model)
  .pipe(new StringOutputParser());

// 此时才执行模板渲染、模型请求和结果解析。
const answer = await chain.invoke({ input: '登录需要短信验证码' });
```

`pipe()` 是组装过程，不会立刻发请求。`StringOutputParser` 提取文本，不会凭空把自然语言变成业务合法对象。

Runnable 常见接口：

- `invoke(input)`：处理一次输入。
- `batch(inputs)`：处理多个输入；并不保证供应商只收到一次 HTTP 请求。
- `stream(input)`：以增量方式消费输出；具体粒度取决于组件与供应商。

一次流式 chunk 也不一定等于一个 token，业务回调叫 `onToken` 不改变这一点。

### 3.4 结构化输出：类型约束和事实正确是两回事

项目的 `RequirementService.extract()` 使用：

```ts
// Schema 会参与输出约束和解析，不只是 TypeScript 提示。
const structured = model.withStructuredOutput(RequirementResultSchema, {
  method: 'functionCalling',
});

// 返回解析后的对象，而非需要调用方自己 JSON.parse 的普通字符串。
const result = await structured.invoke(messages);
```

理解四个层次：

1. TypeScript 类型：帮助开发者在编译时发现错误。
2. Zod Schema：能在运行时检查字段与数据类型。
3. 模型协议：通过工具调用或供应商原生结构化输出约束返回形式。
4. 业务验证：检查编号是否存在、金额是否合法、结论是否有依据。

Schema 能要求 `needsClarification` 是布尔值，却不能保证模型判断正确。

本项目显式选择 `functionCalling`，是针对当前适配器与 DeepSeek 配置的兼容性处理，不应推广成“所有非 GPT 模型永远不支持原生 JSON Schema”。

同时，项目并非所有 Agent 都使用这条路径。[sub-agents.ts](../services/chat/src/llm/agents/sub-agents.ts) 采用“提示词要求 JSON + 字符串解析”，主图再调用 `parseJsonOutput`。这更通用，但格式可靠性与完整 Schema 校验需要额外处理。

## 4. 工具调用：模型提议，应用执行

一次完整工具循环：

```text
用户：查一下 REQ-20240415-002
  -> 模型收到工具名称、用途、参数 Schema
  -> AIMessage.tool_calls：search_requirement({ reqId: ... })
  -> 应用按名称找到工具，校验并执行
  -> ToolMessage：查询结果 + tool_call_id
  -> 模型再次读取对话
  -> 最终回答，或继续提出工具调用
```

`bindTools()` 只告诉模型有哪些工具，不会执行它们。执行发生在手写分发逻辑或 `ToolNode` 中。

项目存在两种学习入口：

- `LlmService.toolLoop()`：手写循环，最多五步，适合看清消息如何追加。
- `createAnalysisSubGraph()`：用 LangGraph 节点与条件边表达循环，工具执行轮次上限为六。

六轮工具执行不等于最多六次模型调用。一般还需要初始判断和工具执行后的再判断。

### 工具描述为什么重要

Schema 告诉模型“参数是什么”，description 告诉模型“什么时候该用”。例如“按需求编号查询详情”比“查询工具”更能帮助模型选择。

但提示词中的“同参数最多调用一次”只是软约束。真正的硬限制需要代码维护计数、去重、超时与预算。

### 当前工具的真实性边界

[analysis.tools.ts](../services/chat/src/llm/tools/analysis.tools.ts) 的需求查询基于模拟数据，冲突检查基于关键词规则，不是真实需求管理平台。

[business.tools.ts](../services/chat/src/llm/tools/business.tools.ts) 有真实文件操作能力，是另一类工具。Deep Agent 默认的虚拟文件存在图状态中，与这类磁盘写入不同。

虚拟文件不写磁盘，也不能推导“整个 Agent 都没有副作用”：MCP 或后来加入的工具仍可能操作外部系统。

## 5. LangGraph：状态、节点、边和 Reducer

### 5.1 图不是流程图图片，而是可执行程序

```text
State：这次任务目前知道什么
Node：这一步计算什么，返回哪些更新
Edge：更新后激活哪个节点
Reducer：更新怎样合并进已有状态
```

节点可以调用 LLM，也可以只做普通计算。不要把所有节点都叫作自主 Agent。

简化示例，沿用本项目的 Annotation 写法：

```ts
// 普通字段默认覆盖；消息字段采用框架提供的消息合并规则。
const State = Annotation.Root({
  ...MessagesAnnotation.spec,
  summary: Annotation<string>(),
  rounds: Annotation<number>({
    reducer: (_oldValue, newValue) => newValue,
    default: () => 0,
  }),
});

// 返回局部更新即可，不需要复制整份状态。
const finish = async (_state: typeof State.State) => ({
  summary: '分析完成',
});
```

注意 `rounds` 的 reducer 是覆盖，不是累加。节点自己计算 `state.rounds + 1` 后，框架把新值写回。

### 5.2 MessagesAnnotation 不只是数组 concat

消息 reducer 通常追加新消息，同时还支持按消息 ID 更新、处理删除消息等语义，不能简单等同于 `old.concat(next)`。

实践原则仍是：**节点只返回自己新产生的消息**。

```ts
// 只提交本节点的新回复，避免重复回传旧上下文及不必要的合并。
return { messages: [response] };
```

“返回全部历史必然每次翻倍”也不够准确：若保留相同消息 ID，框架可能执行更新；若重新创建消息、丢失 ID，则容易重复追加。理解 ID 与 reducer，比死记“追加数组”更可靠。

### 5.3 并发时为什么要考虑 Reducer

两个节点同时更新不同字段，通常容易合并；同时更新同一个普通字段，则不能假设框架会自动选择正确值。

```text
功能专家 -> functionalResult
安全专家 -> securityResult
聚合节点 -> analysisResult
```

项目专家示例采用独立结果字段。若改成所有专家写 `results`，则要设计合并规则，并考虑去重、稳定顺序和重放。

LangGraph 按 super-step 推进，同一 super-step 的节点可并行运行，再合并更新。它不是任意异步回调共享并随时修改同一个对象。

## 6. 项目主图的一次真实执行

入口关系：

```text
ConversationController：先校验会话归属
  -> AdvancedAnalysisService：历史 + 检索 + 本轮输入
  -> OrchestratorService：构造图、注入依赖与回调
  -> graph.invoke(...)
  -> 将终态转换成 completed / failed / need_clarification
```

主图结构：

```text
START -> classifier
           |-- chat  -> chatHandler  -> END
           |-- query -> queryHandler -> END
           `-- analyze
                 -> extractStep
                 -> clarifyStep
                 -> analysisStep
                 -> riskStep
                 -> summaryStep
                 -> END
```

| 节点 | 主要读取 | 主要写入 |
| --- | --- | --- |
| classifier | 从 messages 提取输入 | intent |
| extractStep | 输入 | extracted |
| clarifyStep | 输入、extracted | clarified |
| analysisStep | messages，以及内置路径的工具轮次 | analysisResult、toolLoopCount |
| riskStep | 输入、extracted | risk |
| summaryStep | 输入、extracted、analysisResult、risk | summary、critique、reviseCount |

**图上的执行顺序，不等于每个节点读取了此前全部结果。** 例如当前 `riskStep` 的调用参数没有直接传 `analysisResult`。`State` 中存在一个字段，也不意味着某个提示词会自动读取它。

分类节点先尝试结构化输出，失败时退回关键词规则。query 分支是模型直答，不应因为名字叫 query 就理解为“自动查询需求数据库”。

### 6.1 analysisStep 的可替换实现

[langchain.yaml](../services/chat/config/langchain.yaml) 当前设置 `features.deepAnalysis: true`：

```text
true  -> DeepAnalysisService.run()
false -> createAnalysisSubGraph() 的 ReAct 工具循环
```

Deep Agent 配置了 `requirement-researcher` 子 Agent，可以通过任务委托收集资料。它只替换分析节点，其余抽取、澄清、风险与汇总步骤仍由主图安排。

这与 `experts.ts` 中“Supervisor 选择功能、性能、安全、合规专家”是两套不同实现，不能混为同一条已接入流程。

主图在每次 `orchestrate()` 中创建；它内部的子图在这次创建过程中编译。Deep Agent 则在服务构造函数里创建并复用。不能笼统说“所有图全进程只编译一次”。

### 6.2 父子图通过什么交换信息

当前是“节点内手动调用子图”：

```ts
// 显式映射输入；子图内部可保留自己的工具消息。
const child = await analysisSubGraph.invoke({
  messages: state.messages,
  toolLoopCount: state.toolLoopCount,
});

// 只把业务需要的结论回填父图，不回传全部工具对话。
return {
  analysisResult: child.analysisResult,
  toolLoopCount: child.toolLoopCount,
};
```

这种方式不要求父子图所有字段同名，包装节点可以转换输入输出。直接把已编译子图挂成节点时，才需要进一步研究共享状态字段和检查点命名空间等规则。

### 6.3 Critic-Refine 循环

```text
actor：生成报告
  -> critic：返回 pass 与 critique
       |-- 通过 -> END
       `-- 未通过 -> refine：修订 -> critic
                                  最多修订两次
```

这是应用层自我评审模式，不是在训练强化学习中的 Actor-Critic 算法。

当前 critic 主要看到待评审报告，不是把全部原始证据再独立核验一遍。因此“评审通过”不等于事实正确，也不能替代 RAG 的逐条证据核验。

达到修订上限后会停止，即使仍有意见。停止条件应与质量通过条件分开理解。

## 7. 流式输出和错误处理

项目主图仍用 `graph.invoke()`，最终文本在部分节点内通过 `model.stream()` 逐块输出，再通过回调和 SSE 发给前端。

```text
模型输出 chunk
  -> onToken 回调
  -> SSE 文本事件
  -> 前端增量渲染
```

所以“使用 invoke 就不可能流式输出”是不成立的：外层等待终态，内层可以通过另一条通道持续发送内容。

`refine` 会重写整份报告，因此先调用 `onReset` 清除旧稿，避免把初稿与修订稿拼接成一篇。

需要进一步考虑的边界：

- 已显示的初稿可能尚未通过评审，UI 应区分草稿与最终结果。
- 客户端断开，不意味着服务端模型或工具已取消；取消信号需要逐层传递。
- `steps` 记录外层节点，不等于完整记录 Deep Agent 内部所有调用。
- 主流程异常转成 `failed`，不是持久化恢复；“提示人工复核”也不等于已经创建人工工单。

## 8. 当前没有完成的关键闭环

### 8.1 澄清不是 LangGraph 中断

当前分析链仍会从澄清继续跑到汇总，再由 [OrchestratorService](../services/chat/src/llm/agents/orchestrator.service.ts) 判断 `needsClarification`，丢弃报告并返回问题。

这与下面的扩展方案不同：

```text
澄清节点发现信息不足
  -> interrupt 暂停并保存检查点
  -> 用户补充
  -> 使用同一 thread_id 恢复
  -> 从暂停位置继续
```

暂停恢复需要检查点、恢复入口、身份校验和副作用幂等，不只是增加一个判断。

### 8.2 多 Agent 不自动提高质量

拆分可能带来职责清晰和上下文隔离，也会增加模型调用、传递损失、延迟与成本。

一个实用决策顺序：

1. 单次模型调用能完成且可验证：先用单次调用。
2. 顺序明确、需要稳定处理：用固定工作流。
3. 中间步骤依赖结果：用条件分支和循环。
4. 任务真正可分且需要专门上下文：再引入多个 Agent。

不要用节点数量代替效果指标。

## 9. 扩展知识：下一阶段值得掌握什么

### 9.1 动态分发与汇合

条件边可以选择固定节点；`Send` 常用于根据输入数量动态分发任务，例如把 N 份文档交给同一分析节点，再汇总结果。

动态 fan-out 需要回答：并发上限多少、结果如何合并、部分失败怎么处理、怎样避免重复计算。`Command` 则可把状态更新与路由控制组合起来，也用于中断恢复场景。

以上不是当前专家工厂已经采用 `Send` / `Command` 的声明。

### 9.2 重试、降级与幂等

| 情况 | 常见策略 | 不能忽略的代价 |
| --- | --- | --- |
| 短暂网络错误 | 有上限的指数退避 | 延迟与重复计费 |
| Schema 解析失败 | 一次纠正或替代路径 | 多次尝试仍可能错误 |
| 不支持某种协议 | 调整适配方式 | 不能靠无限重试解决 |
| 写工具响应超时 | 根据幂等键查询结果 | 不能盲目再次执行写操作 |
| 单个专家失败 | 明确失败或标记部分结果 | 不能伪装成完整报告 |

### 9.3 状态恢复不保证副作用只发生一次

检查点保存的是工作流状态。外部数据库、邮件、付款接口不自动与检查点形成同一事务。

恢复时某个节点可能重跑。应把高风险操作独立成节点，设计幂等键、结果记录和人工确认，必要时采用 outbox 等模式。

### 9.4 可观测性与评测

日志回答“发生了什么”，trace 展示“调用如何嵌套”，评测回答“做得好不好”。

建议观察 requestId、threadId、节点耗时、调用次数、工具参数摘要、token usage、失败阶段。敏感原文和密钥不要默认写日志。

最有价值的对比是固定输入集上的：单次调用、固定图、ReAct、Deep Agent。比较答案质量、必要事实遗漏率、费用、P95 延迟和失败率，而不是只比较报告长度。

LangSmith 是可选的追踪与评测工具，不是使用 LangGraph 的前提。当前源码未显示一套显式配置好的 LangSmith 评测闭环，不能据此断言运行环境绝无外部追踪配置。

## 10. 学习实验与自测

以下为建议实验，本次文档工作没有执行真实模型调用，也没有修改配置。

### 实验一：追踪一次工具循环

阅读 `LlmService.toolLoop()`，手写三段消息：HumanMessage、带 tool_calls 的 AIMessage、对应 ToolMessage。检查调用 ID 如何关联。

预期收获：能解释“绑定工具”“提出调用”“执行工具”“模型读取结果”四个动作。

### 实验二：对比两条分析路径

在隔离实验环境中固定输入与模型参数，分别运行 `deepAnalysis=true/false`。

记录工具轮次、总模型请求数、延迟和事实完整度。不要把 Deep Agent 外层日志中的轮次当作所有子 Agent 调用的完整总账。

### 实验三：验证分支而不是只验证返回文本

相关测试：

- [requirement-analysis-graph.spec.ts](../services/chat/src/llm/graph/requirement-analysis-graph.spec.ts)
- [deep-analysis.service.spec.ts](../services/chat/src/llm/agents/deep-analysis.service.spec.ts)
- [llm.service.spec.ts](../services/chat/src/llm/llm.service.spec.ts)

在 `services/chat` 目录可运行：

```powershell
# 使用假模型验证图路由与结果适配，不代表真实模型质量通过。
bun run test src/llm/graph/requirement-analysis-graph.spec.ts src/llm/agents/deep-analysis.service.spec.ts src/llm/llm.service.spec.ts
```

### 自测题与参考答案

1. 同一个 ChatOpenAI 实例为什么不会自动记住用户？  
   客户端配置复用不等于输入历史复用，历史必须由应用或检查点加载。
2. 为什么五条 LCEL 链不必然是五个自主 Agent？  
   链可能只执行预定的提示词与解析，自主选择工具或步骤才体现更强的 Agent 行为。
3. State 有 `analysisResult`，risk 为什么不一定看到？  
   模型只看到节点实际构造的输入，不直接读取整张 State。
4. 评审后停止是否等于评审通过？  
   不等于，达到修订上限也是停止条件。
5. 当前澄清能否恢复同一次主图执行？  
   不能据此认为能；目前是业务状态流转后重新发起分析，不是主图 interrupt/resume。

## 11. 阅读顺序与参考资料

推荐源码顺序：`model.factory.ts` -> `requirement.chain.ts` -> `requirement.service.ts` -> `llm.service.ts` 的工具循环 -> 主分析图 -> 分析子图 -> 汇总子图 -> 编排服务。

补充资料：

- [LangGraph Graph API 官方文档](https://docs.langchain.com/oss/javascript/langgraph/graph-api)：节点、状态、Reducer、super-step、动态路由。
- [LangGraph Persistence 官方文档](https://docs.langchain.com/oss/javascript/langgraph/persistence)：图状态持久化与跨线程 Store。
- [项目原始学习笔记](./langchain-learning-notes.md)：保留历史学习过程，具体行为以当前源码为准。
- [项目全链路复盘](./project-walkthrough.md)：适合从接口到前端整体回顾。

**一句话总结：LangChain 让组件能组合，LangGraph 让执行可编排；真正的工程深度在状态边界、失败恢复、工具安全与效果验证。**
