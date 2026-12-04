# 第二部分：记忆系统，从聊天记录到可恢复工作流

> 核对日期：2026-11-03。本文以当前源码为准，明确区分业务接入、独立示例和扩展建议。
> 配套：[第一部分：LangChain 与 LangGraph](./langchain-langgraph-guide.md) · [第三部分：RAG](./rag-guide.md)。
> 学习目标：解释清楚“信息存在哪里、如何选入上下文、如何恢复执行”，而不是把所有持久化都叫作记忆。

## 1. 模型为什么看起来能记住

在本项目使用的聊天调用方式下，每次模型请求都需要应用提供所需上下文。模型不会因为服务端复用了同一个客户端，就自动获得上一轮对话。

例如：

```text
第一轮用户：这个项目必须使用 PostgreSQL。
第二轮用户：那数据库怎么选？
```

如果第二轮只发送“那数据库怎么选？”，模型不知道第一轮的约束。

常见的应用层记忆机制是：

```text
历史信息持久化
  -> 当前请求读取相关信息
  -> 选择、裁剪或压缩
  -> 与当前输入一起发给模型
  -> 保存新产生的信息
```

因此：

**模型看见什么，取决于应用这次发了什么，而不是数据库里总共存了什么。**

## 2. 四种容易混淆的“记忆”

| 类型 | 保存内容 | 典型用途 | 当前项目 |
| --- | --- | --- | --- |
| 聊天历史 | 用户与助手说过的话 | 会话回放、构造下一轮输入 | PostgreSQL 消息表，主业务已用 |
| 工作流检查点 | 图状态、待执行任务及相关执行信息 | 暂停恢复、失败恢复、状态检查 | 独立 `MemorySaver` 示例；主分析图未挂检查点 |
| 跨会话长期记忆 | 偏好、事实、长期约束及其来源 | 换会话仍记得用户偏好 | 未发现完整业务实现 |
| 外部知识库 | 文档、规范、产品资料 | RAG 检索依据 | 文档与 pgvector 分片已用 |

“短期”和“长期”主要描述使用范围和生命周期，不只是介质：

- 放进数据库的会话历史仍可属于 thread-scoped 短期记忆。
- `MemorySaver` 名字带 Saver，却只保存在内存中。
- 向量数据库可以存长期记忆，也可以存普通知识文档；用途由数据与访问方式决定。

此外，项目还有 **UI 交互状态**：记录表单流程走到哪里。它是业务状态，不等于模型记忆，也不等于 LangGraph 检查点。

## 3. 项目源码地图

| 文件 | 职责 | 接入状态 |
| --- | --- | --- |
| [schema.prisma](../services/chat/prisma/schema.prisma) | Conversation、Message、interactionState 的数据结构 | 主业务 |
| [message.service.ts](../services/chat/src/message/message.service.ts) | 消息读写及 LangChain 消息转换 | 主业务 |
| [db-chat-history.ts](../services/chat/src/message/db-chat-history.ts) | 实现 `BaseListChatMessageHistory` 接口 | 主业务显式调用 |
| [advanced-analysis.service.ts](../services/chat/src/llm/advanced-analysis.service.ts) | 读取历史、拼输入、执行分析、写结果 | 主业务 |
| [runnable-memory.service.ts](../services/chat/src/llm/memory/runnable-memory.service.ts) | MemorySaver、thread_id、full/trimmed | 独立记忆接口 |
| [message-trimmer.ts](../services/chat/src/llm/context/message-trimmer.ts) | 按条数截取上下文并清理工具配对 | 独立工具与测试，未发现主业务调用 |
| [conversation-compressor.ts](../services/chat/src/llm/context/conversation-compressor.ts) | 总结早期消息，保留近期消息 | 独立工具与测试，未发现主业务调用 |
| [conversation-interaction.service.ts](../services/chat/src/conversation/conversation-interaction.service.ts) | 持久化交互流程，确认后重新分析 | 主业务 |

**当前主业务并不是“数据库历史 + MemorySaver + 裁剪 + 压缩”全部串联。** 它主要使用数据库历史；另外几项是独立能力或示例。

## 4. 第一条链路：PostgreSQL 聊天历史

### 4.1 数据模型如何分工

```text
Conversation
  id
  userId
  title
  interactionState
  updatedAt
     |
     +-- Message[]
           conversationId
           role: USER / ASSISTANT
           content
           metadata
           createdAt
```

`Conversation` 管会话归属和流程状态，`Message` 管一条条对话事实。

当前消息角色只有 USER 和 ASSISTANT，不是包含所有 LangChain 消息类型的通用执行日志。system、tool 类型不能直接经 `DbChatMessageHistory` 写入这张表。

`metadata` 可存结构化信息，例如界面组件。但是“字段允许存某种 JSON”不等于每次调用都已经保存了 token usage、引用和完整工具轨迹。

### 4.2 MessageService 的三件事

**写入：** `addMessage()` 在事务中插入一条消息，同时更新所属 Conversation 的 `updatedAt`。这样会话列表能按最新消息时间排序。

**读取：** `getHistory()` 默认读取全量历史；有 limit 时先倒序取最近 N 条，再反转回对话顺序。

**转换：** `getHistoryAsLangChainMessages()` 把 USER 变成 HumanMessage，把 ASSISTANT 变成 AIMessage。

读取转换目前主要恢复 content，不会自动从数据库 metadata 完整还原模型 usage、工具调用或业务组件。前端回放组件走的是数据库消息中的 metadata，而不是这个 LangChain 消息转换函数。

### 4.3 DbChatMessageHistory 为什么值得存在

它继承 `BaseListChatMessageHistory`，提供统一接口：

```text
getMessages() -> MessageService 读库并转换
addMessage()  -> MessageService 写库
clear()       -> MessageService 删除该会话的消息
```

历史对象只持有 `conversationId` 和服务依赖，不持有缓存消息数组。每次调用 `getMessages()` 都重新读数据库。

这体现的是适配器模式：上层按 LangChain 的历史接口调用，下层实际使用 Prisma。

**继承抽象类不会自动给模型注入历史。** 当前代码由 `AdvancedAnalysisService` 显式读取和拼接，并没有因为创建这个对象就自动包装每一次模型调用。

### 4.4 一轮主业务对话的顺序

```text
1. Controller 校验当前用户拥有 conversationId
2. DbChatMessageHistory 读取已有消息
3. SearchService 用本轮输入检索用户文档
4. buildAnalysisInput(历史, 本轮输入)
5. OrchestratorService 执行图
6. 保存本轮用户原话
7. 保存最终助手文本与必要组件
```

步骤 2 发生在本轮输入落库之前，因此历史里不会再重复出现这句新输入。

项目主业务采用的上下文形态大致如下：

```text
以下是本次分析所依据的历史对话：
用户：必须使用 PostgreSQL。
助手：已记录数据库约束。

--- 本轮任务 ---
请生成数据存储方案。

--- 参考文档 ---
相关知识库片段……
```

这段文本随后进入图输入。它包含历史语义，但不是原始角色消息数组的完整重放。

### 4.5 为什么写回原话而不是组合后的 Prompt

假设每轮把“旧历史 + 新问题”整体写成一条用户消息：

```text
第 1 轮：A
第 2 轮：A + B
第 3 轮：A + (A + B) + C
```

历史会重复膨胀，模型也可能把之前的答案误认成用户新输入。

因此分层必须清楚：

- 存储层记录事实：用户原话与助手最终答复。
- 上下文层生成副本：本轮需要给模型看的信息组合。
- 工作流层记录过程：需要时通过独立检查点与执行日志保存。

### 4.6 当前链路的边界

主业务通过 `history.getMessages()` 读取全量历史，没有在这条路径中调用按 token 裁剪或摘要压缩工具。随着对话增长，输入会越来越长。

此外，单条消息与会话时间更新有事务，但一轮“用户消息 + 助手消息”是两次独立追加，不是统一事务。并发请求的顺序、重复提交、模型成功后写库失败等问题，需要另行设计，不能从“用了 Prisma 事务”推导整个请求完全原子。

## 5. 第二条链路：LangGraph MemorySaver

### 5.1 独立记忆接口

[advanced.controller.ts](../services/chat/src/llm/advanced.controller.ts) 中提供：

| 接口 | 作用 |
| --- | --- |
| `POST /api/memory/chat` | 传 sessionId、input、可选 mode 发起多轮聊天 |
| `GET /api/memory/history/:sessionId` | 读取当前检查点中的历史 |
| `DELETE /api/memory/history/:sessionId` | 删除该 thread 的检查点 |

这些是教学接口。该 Controller 本身没有像会话接口那样挂 `JwtAuthGuard` 和资源归属校验；没有外层保护时，不应对不可信网络开放。

**sessionId 能分组，不代表能授权。** 知道另一个人的标识，不应就能读写其记忆。

### 5.2 thread_id 如何建立连续性

核心调用，省略导入和类结构：

```ts
// 相同 thread_id 让图查找同一条执行线程的状态。
const result = await graph.invoke(
  { messages: [new HumanMessage(input)] },
  { configurable: { thread_id: sessionId } },
);
```

图在编译时使用 `.compile({ checkpointer })`。每次只传本轮新消息，框架从该线程检查点恢复已有状态，再按 reducer 合并新消息。

```text
thread A 已有：[用户 A1, 助手 A1]
本轮输入：    [用户 A2]
节点执行后：  [用户 A1, 助手 A1, 用户 A2, 助手 A2]

thread B：另一份状态
```

分组隔离依赖 thread_id；安全隔离还需要从登录用户推导 namespace 或校验会话归属。

### 5.3 full 与 trimmed 共用什么

服务持有一个 `MemorySaver`，创建两张配置不同的图：

```text
同一个 MemorySaver
  |-- fullGraph    -> 全部历史发给模型
  `-- trimmedGraph -> 裁剪后的历史发给模型
```

同一个 sessionId 切换 mode，读取的是同一份保存状态。

trimmed 模式使用 LangChain 的 `trimMessages`，按本地近似 token 计数限制历史预算到 2000。系统提示词是在裁剪之后单独拼入，所以 **2000 不是整个模型请求的精确总 token 上限**。

实现中的估算规则大致是 CJK 字符按一个 token、其余字符按四个字符一个 token。这是近似预算，不是 DeepSeek 的真实 tokenizer 或账单。

### 5.4 裁剪为什么不删除历史

节点中的逻辑是：

```ts
// 只构造本次模型调用使用的历史副本，不覆盖检查点里的全部消息。
const history = trim ? await trimmer.invoke(state.messages) : state.messages;
const response = await model.invoke([
  new SystemMessage(SYSTEM_PROMPT),
  ...history,
]);

// 向状态提交新回复；消息 reducer 负责合并。
return { messages: [response] };
```

因此可能同时成立：

- `getHistory()` 还能查到很久以前的一条消息。
- 模型本次回答没有记住它，因为它不在裁剪后的上下文中。

这不是数据库丢数据，而是上下文选择策略造成的信息不可见。

### 5.5 getState、updateState、deleteThread

| 方法 | 作用 | 是否调用模型 |
| --- | --- | --- |
| `getState(config)` | 读取线程状态快照 | 否 |
| `updateState(config, update)` | 按 reducer 更新状态并形成新检查点 | 否 |
| `graph.invoke(input, config)` | 执行图 | 取决于节点，本示例会 |
| `deleteThread(sessionId)` | 删除该线程检查点 | 否 |

项目的 `appendMessage()` 用 `updateState` 追加已有的问答，避免为了保存报告再让模型生成一次。

清空 MemorySaver 不会清空 PostgreSQL 消息表；清空消息表也不会自动删除另一条链路的检查点。它们不是同一份存储的两个名字。

### 5.6 检查点究竟保存什么

一般来说，检查点不仅包含消息，还可保存图中定义的业务状态、下一步执行相关信息及版本元数据。具体结构取决于图和 checkpointer 实现。

本示例图主要只有 messages，所以看起来像一份历史列表。但换成复杂图后，检查点可以包含 extracted、审批决定、处理中任务等。

`MemorySaver` 只把这些保存在当前进程内存里：

- 服务重启后丢失。
- 多个服务进程各有一份，不能自动共享。
- 全量历史与检查点持续增长，需要保留策略。

因此这里演示了 persistence 接口，不等于已经实现持久磁盘存储。

## 6. 上下文管理：裁剪与压缩不是一回事

### 6.1 项目有两种不同的裁剪器

| 实现 | 预算依据 | 当前使用范围 |
| --- | --- | --- |
| `RunnableMemoryService` 内的 `trimMessages` | 近似 token，历史预算 2000 | 独立记忆接口 |
| `trimMessagesForContext()` | 非系统消息条数，默认 20 | 独立工具与测试 |

条数不是 token 数。一条巨大工具结果，可能比二十条短聊天更占上下文。

自定义裁剪器默认保留 SystemMessage，并按 tool_call_id 清理缺失配对的工具消息。这能解决窗口截断造成的一类协议问题，但不能当成任意消息输入的完整协议验证器，例如顺序错误、重复响应仍需要额外校验。

### 6.2 工具消息为什么要成组保留

合法的工具轮次通常包含：

```text
AIMessage：请求工具 a(id=1)、b(id=2)
ToolMessage：工具 a 的结果，tool_call_id=1
ToolMessage：工具 b 的结果，tool_call_id=2
```

只保留工具结果而丢掉调用，会失去对应关系；保留两个调用但只剩一个结果，也可能被模型服务拒绝。

按消息条数裁剪时，最好把“模型调用意图 + 对应工具响应”看成一个不可拆单元，而不是孤立文本行。

### 6.3 compressConversation 的实际行为

[conversation-compressor.ts](../services/chat/src/llm/context/conversation-compressor.ts) 做的是：

```text
所有消息
  -> 分离 SystemMessage
  -> 非系统消息拆成：早期部分 + 最近 10 条
  -> 早期部分交给摘要模型
  -> 返回：原系统消息 + 摘要 SystemMessage + 最近 10 条
```

默认摘要目标为 500 token，通过提示词提出要求，不是本地强制截断或严格上限。

短历史直接返回，不额外调用模型。压缩器本身没有保存摘要到数据库，也没有接入主业务自动执行。

### 6.4 不能把“先裁剪再压缩”当成通用原则

文件注释描述过先裁剪再压缩的组合，但要按目标分析：

```text
原始历史 -> 直接丢掉最早 80 条 -> 再总结剩余内容
```

已经丢掉的 80 条不会被摘要找回来。如果需要保留其中事实，较合理的扩展策略是：

```text
完整历史
  |-- 早期片段 -> 增量摘要
  `-- 最近片段 -> 原样保留
       -> 摘要 + 最近片段 + 当前问题
       -> 最后按总预算做安全裁剪
```

这是扩展建议，不是当前已接入的流程。压缩前仍可以清除冗余或无价值内容，但应清楚哪些信息被永久排除。

### 6.5 摘要有损，而且涉及信任边界

摘要可能遗漏数字、把猜测改写成事实、混淆用户要求与助手建议。重要约束适合额外保存为结构化事实，并保留来源。

当前压缩器把摘要放入 `SystemMessage`。这方便注入上下文，但用户内容经摘要进入高优先级消息，需要谨慎处理提示词注入：摘要是待参考的数据，不应成为新的系统指令。

当前 `toRoleContent()` 还把工具消息简化成 role/content，没有完整保留 tool_call_id 与 tool_calls。不能假设这个示例适合直接压缩任意完整工具轨迹；生产接入可把工具轮次转成明确标注的普通摘要材料，或保留完整协议后再调用模型。

## 7. 主业务的“交互恢复”是什么

项目可以在刷新页面后继续填写需求表单，依赖两类数据：

- `Message.metadata.components`：恢复界面上曾显示的组件。
- `Conversation.interactionState`：知道交互流程当前处于哪个阶段。

确认提交后，`ConversationInteractionService` 把结构化信息转成新输入，再调用 `AdvancedAnalysisService.analyze()`。

```text
当前方式：
一轮图执行结束 -> 保存交互状态 -> 用户补充 -> 发起新一轮分析

LangGraph 中断恢复方式：
图执行到中断 -> 保存检查点 -> 用户补充 -> 恢复同一线程执行
```

两种方式都可能满足业务，但语义、成本和恢复粒度不同。不要把“表单可继续”描述成“主分析图已经支持 interrupt”。

## 8. 扩展知识：长期记忆如何设计

以下内容未在当前主业务形成完整实现。

### 8.1 从整段聊天提取可复用事实

例如用户说：“以后代码示例都用 TypeScript，但这次部署脚本用 Python。”

不应简单写成“用户永远只用 TypeScript”。需要区分长期偏好、任务例外和信息来源。

一个可讨论的数据结构：

```ts
// 设计示意，非当前数据库模型。
interface MemoryFact {
  userId: string;                // 读取与写入都必须校验归属。
  scope: 'user' | 'project';     // 防止某项目约束污染用户的所有项目。
  key: string;
  value: string;
  sourceMessageId: string;       // 能回查事实由哪条消息产生。
  updatedAt: string;
  expiresAt?: string;            // 临时信息不能无限保留。
  status: 'active' | 'superseded';
}
```

这种事实存储可以是关系表或 LangGraph Store，不必强制使用向量数据库。需要语义查找大量记忆时，再考虑向量索引。

### 8.2 记忆写入是一项决策

建议区分：

1. 用户明确要求记住的事实。
2. 多次稳定表达的偏好。
3. 当前任务临时条件。
4. 助手推测但未经用户确认的内容。

前三者也有不同保存期限，第四类不应直接晋升为用户事实。

写入流程可包含提取、Schema 校验、归属校验、去重、冲突解决和必要的用户确认。记忆不是越多越好，过时或错误的记忆会持续污染回答。

### 8.3 读取要相关，不是全部塞进去

长期记忆读取通常结合：

- userId 与项目作用域。
- 当前任务类型。
- 更新时间与过期状态。
- 显式键查询或语义相关性。
- 来源可靠性。

例如生成 SQL 方案时需要“本项目使用 PostgreSQL”，不一定需要用户过去的所有写作偏好。

删除和更正同样重要：用户撤回事实时，需要处理主表、索引、缓存与摘要副本，不能只删一条聊天记录就宣称已完全遗忘。

## 9. 扩展知识：数据库检查点与暂停恢复

### 9.1 Checkpointer 与 Store 分工

| 维度 | Checkpointer | Store |
| --- | --- | --- |
| 核心对象 | 某条 thread 的图状态 | 跨 thread 的应用数据 |
| 典型内容 | 消息、分析结果、下一步状态 | 用户偏好、项目事实 |
| 使用方式 | 执行配置中的 thread_id | 应用设计 namespace/key 并读写 |
| 恢复执行 | 主要职责之一 | 单独使用不恢复图执行 |

两者可同时存在，不是升级替代关系。业务消息表还可以继续负责界面回放与审计。

### 9.2 interrupt / resume 的正确理解

概念流程，不是当前已存在的接口：

```text
已认证请求 -> 校验 thread 归属
  -> 执行图
  -> 澄清节点 interrupt(问题)
  -> 检查点持久化，返回等待状态

用户回答 -> 再次校验 thread 归属
  -> 同一 thread_id + Command({ resume: 回答 })
  -> 图从中断语义继续
```

恢复时，中断所在节点可能从头执行，并由框架把恢复值交给 `interrupt`。因此中断前的外部写操作可能重跑，必须考虑幂等。

不能把 `interrupt` 当成保存 JavaScript 调用栈、暂停任意一行后原地继续的调试器。

### 9.3 引入持久检查点还需要什么

- 固定兼容的 checkpointer 依赖版本并初始化数据库。
- 明确 conversationId 与 thread_id 的映射关系。
- 恢复与历史读取都做资源归属校验。
- 定义同一 thread 并发请求的排队或冲突策略。
- 设计外部工具幂等、超时和失败重试。
- 规定状态版本迁移与旧线程兼容策略。
- 清理过期检查点，保护敏感消息与工具结果。

“换成数据库 Saver”只解决存储介质问题，不自动完成上述工程工作。

## 10. 预算、成本与性能

一次调用可用的历史预算应由总窗口倒推：

```text
历史预算
  = 模型上下文窗口
  - 系统指令
  - 当前输入
  - 工具定义
  - RAG 资料
  - 预留输出
  - 安全余量
```

如果每轮都发送全部历史，假设每轮新增约 m token，n 轮累计输入量近似为：

```text
m * (1 + 2 + ... + n) = m * n * (n + 1) / 2
```

这是简化估算，尚未计算工具结果、多 Agent 重复读取、供应商缓存计价等因素，但说明累计成本可能接近平方增长。

压缩有额外模型成本，适合在达到阈值后增量执行，并保存摘要覆盖到哪条消息，避免每轮重算全部历史。

缓存不等于记忆：缓存用于减少相同计算；记忆用于提供跨请求信息。缓存键还必须包含用户作用域与模型、提示词等版本，不能跨用户复用私人上下文结果。

## 11. 学习实验与自测

以下为建议实验。本次仅编写文档，未运行真实模型，也未清空任何用户记忆。

### 实验一：存储不等于可见

在本地测试会话早期写入一个唯一标记，随后加入足够多的消息，再问该标记。

分别检查完整历史、模型实际输入和最终回答。可以使用假模型捕获输入，避免把模型偶然答对当作裁剪未发生。

预期：裁剪模式可能保留数据库或检查点记录，却不把早期标记发给模型。

### 实验二：比较重启行为

分别创建独立 `/api/memory` 测试线程和数据库会话，在受控环境重启服务后读取。

预期：MemorySaver 历史丢失；数据库历史在数据库和卷仍保留的前提下存在。不要使用真实重要会话做删除实验。

### 实验三：检查工具配对裁剪

构造包含一条 AI 工具调用和对应 ToolMessage 的消息列表，使窗口刚好截断一半。

观察 `trimMessagesForContext()` 清理结果；再构造多工具部分返回的情况，验证不会只保留残缺轮次。

相关测试：[chapter10-token-economics.spec.ts](../services/chat/test/chapter10-token-economics.spec.ts)。

在 `services/chat` 目录可运行：

```powershell
# 使用假摘要模型测试裁剪和压缩，不调用真实模型。
bun run test test/chapter10-token-economics.spec.ts
```

### 自测题与参考答案

1. 历史入库后，模型为什么仍可能失忆？  
   可能没读取、被裁剪、被摘要遗漏，或者拼入后模型未正确利用。
2. MemorySaver 与 PostgreSQL 消息表有什么根本差异？  
   前者按 thread 保存图检查点，当前介质是内存；后者保存用户与助手消息事实。
3. 为什么 thread_id 不能代替 userId 校验？  
   标识资源与授权访问资源是两件事。
4. 主业务是否已经自动摘要长历史？  
   未发现接入调用；存在压缩工具及其测试不等于业务使用。
5. 用户更新数据库选型后，旧摘要怎么办？  
   应识别事实更新并重新生成或修订派生摘要，不能保留相互冲突的有效约束。
6. 为什么检查点不能保证工具只执行一次？  
   图状态持久化与外部副作用通常不在同一事务中，恢复时节点可能重跑。

## 12. 阅读顺序与参考资料

推荐顺序：

1. `schema.prisma` 与 `MessageService`：先理解事实如何保存。
2. `DbChatMessageHistory` 与 `AdvancedAnalysisService`：理解保存的信息怎样进入模型。
3. `RunnableMemoryService`：理解 thread、检查点、读取与更新状态。
4. 裁剪器与压缩器：理解上下文预算如何改变信息可见性。
5. 交互服务：对比业务状态恢复与图中断恢复。

官方扩展阅读：

- [LangGraph Persistence](https://docs.langchain.com/oss/javascript/langgraph/persistence)：Checkpointer 与 Store 的分工。
- [LangGraph Graph API](https://docs.langchain.com/oss/javascript/langgraph/graph-api)：State 与 Reducer 的更新语义。
- [LangGraph Interrupts](https://docs.langchain.com/oss/javascript/langgraph/interrupts)：暂停、恢复与节点重执行的注意事项，具体 API 需匹配安装版本。

**一句话总结：聊天记录保存发生过什么，上下文管理决定模型本次知道什么，检查点保存流程进行到哪里，长期记忆保存跨任务仍值得保留什么。**
