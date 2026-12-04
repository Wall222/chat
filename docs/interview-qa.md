# 项目面试题与参考答案（22 题）

> 面向「AI 应用 / LLM 应用 / Agent 开发」岗位，围绕本仓库的真实实现整理。
> 每题包含：考察点、可直接口述的参考答案、项目代码落点、常见追问。
> 建议用法：先只看问题自述 1 分钟，再对照答案补齐遗漏；不要逐字背，记住「取舍 + 证据」。

---

## 1. 用 2 分钟介绍一下这个项目

**考察点**：能不能把业务、架构、个人贡献和难点讲清楚，而不是堆技术名词。

**参考答案**

这是一个「需求分析 Agent 工作台」。用户在网页里描述一条软件需求，系统先判断意图（分析新需求 / 查询已有需求 / 闲聊），只有 `analyze` 才进入多 Agent 流水线：抽取 → 澄清 → 分析（可调工具）→ 风控 → 汇总；汇总报告还会被评审 Agent 打回重写，最多 2 次。全过程通过 SSE 把「当前步骤」和「报告逐字输出」推给前端，对话与结果落 PostgreSQL，刷新不丢；信息不足时会下发可交互组件（选择卡片 / 表单 / 确认框），用户操作后回到分析链路。

技术栈是 Bun Workspaces + Turborepo 的单仓：Next.js 16 前端、NestJS 12 后端、LangChain + LangGraph 做模型与编排、Prisma + PostgreSQL/pgvector 做持久化与检索、独立 MCP Server 子进程提供扩展工具。

我讲三个难点：

1. **流程与契约解耦**：LangGraph 图是内部实现，对外只暴露稳定的 `OrchestratorResult`，所以从手写 if/else 换成状态图、再把 analysis 节点换成 Deep Agent，接口都没变。
2. **循环必须可终止**：ReAct 工具有 6 轮硬上限，Critic-Refine 有 2 次修订硬上限，不能靠模型「自觉停」。
3. **流式与持久化的一致性**：token 不进 State，走回调旁路；用户侧只存原话，不存拼接后的上下文，避免历史自我复制。

**项目落点**：[project-walkthrough.md](./project-walkthrough.md)、[orchestrator.service.ts](../services/chat/src/llm/agents/orchestrator.service.ts)

**追问**：你个人负责哪部分？——按真实情况回答，重点说「为什么这么设计」和「踩过什么坑」，不要虚构线上量级。

---

## 2. 为什么需要 NestJS、LangChain、LangGraph 三层？它们各自负责什么？

**考察点**：是否理解「工程框架」和「LLM 框架」的边界，而不是把所有逻辑塞进 Chain。

**参考答案**

三层职责不同：

- **NestJS**：HTTP 边界、鉴权、依赖注入、模块生命周期、数据库与 SSE。它回答「请求怎么进来、资源怎么管」。
- **LangChain**：模型、提示词、输出解析、工具、Runnable/LCEL。它回答「一次模型调用怎么做」。
- **LangGraph**：状态、节点、边、循环、并行、持久化。它回答「多步之间怎么走、什么时候停」。

关键点是**不要让上层框架泄漏到下层**。本项目的图只认识 `ChatOpenAI` 和几个函数，不认识 NestJS 容器；`analysisStep` 通过 `AnalysisRunner = (messages) => Promise<{analysisResult, toolLoopCount}>` 注入执行器，所以内置 ReAct 子图和 Deep Agent 可以互换，单测也能塞假实现。

**项目落点**：[requirement-analysis-graph.ts](../services/chat/src/llm/graph/requirement-analysis-graph.ts#L95-L104)、[orchestrator.service.ts](../services/chat/src/llm/agents/orchestrator.service.ts#L171-L177)

**追问**：什么时候不需要 LangGraph？——流程只有 2-3 步线性调用、没有循环/分支/恢复需求时，直接 LCEL 更简单；引入图是有抽象成本的。

---

## 3. 一条用户消息从浏览器到模型、再回到页面，完整链路是什么？

**考察点**：能不能讲清数据形态变化与失败边界。

**参考答案**

1. 前端 `fetch` POST `/api/conversations/:id/chat/stream`，带 Bearer JWT 和 `{ input }`。
2. `JwtAuthGuard` 解析出 `userId`；Service 做会话归属校验，区分 404 与 403；校验 input 非空。
3. 写 SSE 响应头并 `flushHeaders`；监听 `request.close`，客户端断开只停止推送，不取消分析。
4. `AdvancedAnalysisService.analyze()`：读 `messages` 表得到历史 → pgvector 检索本人文档（topK=3）→ 拼成「历史 + 本轮任务」的分析输入。
5. `OrchestratorService` 把检索上下文并入输入（声明需求优先），构建并 `invoke` 状态图。
6. 图内 `classifier` 分流；`analyze` 走五步，`analysisStep` 调 ReAct 子图或 Deep Agent，`summaryStep` 调 Critic-Refine 子图。
7. 节点完成通过 `wrapNode` 回调 `onStep` → SSE `step`；报告生成通过 `onToken` → SSE `token`；修订前 `onReset` → SSE `reset`。
8. 图返回终态后映射成 `OrchestratorResult`，生成 `reply`；用户原话与助手结论落库（有组件时写进 `metadata`）。
9. 同步交互状态 → SSE `done`（完整结果）→ `response.end()`。
10. 前端用 `done` 的 payload 结束本轮，再重新拉一次消息历史，与数据库对齐。

失败边界要分清：**建连前**的参数/鉴权错误走普通 HTTP 错误；**建连后**的异常只能发 `error` 事件，因为响应头已经发出，不能再改状态码。

**项目落点**：[conversation.controller.ts](../services/chat/src/conversation/conversation.controller.ts#L160-L223)、[advanced-analysis.service.ts](../services/chat/src/llm/advanced-analysis.service.ts#L128-L206)

**追问**：为什么前端不直接把流式文本塞进消息列表？——流式文本是「尚未落库的临时内容」，单独放 `streamingText`，结束后统一重拉历史，避免界面与数据库两份真相。

---

## 4. 为什么用 LangGraph，而不是手写 if/else 或 AgentExecutor？

**考察点**：技术选型的判断力，能否说出代价。

**参考答案**

手写 if/else 也能跑，但 LangGraph 带来四个实际收益：

1. **流程显式化**：节点和边就是代码结构，新增一步不用在多处 if 里找插入点。
2. **可观测**：每个节点可以统一包一层计时/成败回调，`steps` 天然只记录实际跑过的节点。
3. **可测试**：路由函数是纯函数，节点依赖可注入假模型/假 Agent，不花 token 就能断言路径。
4. **可组合**：ReAct 循环、Critic-Refine 循环、fan-out/fan-in 可以封装成子图，主图保持线性可读。

不用 AgentExecutor 的原因：它更像「黑盒循环」，对状态、终止条件、并行、子图边界的控制力弱；LangChain 官方现在也把 LangGraph 作为多步 Agent 的推荐方案。

代价也要说：学习成本、节点命名约束（v1.4 节点名不能等于状态字段名）、抽象泄漏（调图内部要看 checkpoint/消息通道语义），以及简单场景会过度设计。

**项目落点**：[requirement-analysis-graph.ts](../services/chat/src/llm/graph/requirement-analysis-graph.ts#L24-L40)

**追问**：固定编排和模型动态路由怎么选？——流程稳定、合规要求高、需要可评测时选固定编排；任务开放、步骤无法预先枚举时让模型规划，但要加预算和终止条件。本项目是混合：主链固定，只有 `analysisStep` 允许 Deep Agent 自主规划。

---

## 5. LangGraph 的 State 和 Reducer 你是怎么设计的？有什么坑？

**考察点**：是否真正理解「状态补丁」而不是把它当普通对象。

**参考答案**

State 用 `Annotation.Root` 定义，每个字段是一个带合并规则的 channel。本项目有两类语义：

- **追加型**：`messages` 复用 `MessagesAnnotation.spec`，节点只返回新增消息，框架负责追加。
- **覆盖型**：`intent`、`toolLoopCount`、`critique`、`reviseCount`、`activeExperts` 显式写 `reducer: (_prev, next) => next`，只保留最新值。

设计原则是**状态刻意收敛**：只放业务流程需要的数据。节点耗时/成败走 `onNodeRun` 回调，token 走 `AnalysisStreamSink`，检索文档放 Service 局部变量。原因是 State 会被 checkpoint 反复持久化，运行期观测数据放进去只会让状态膨胀、语义混乱。

两个真实的坑：

1. `Annotation<T>({ default })` 在 v1.4 里只给 default 不给 reducer 会被忽略，必须「default + 覆盖型 reducer」一起写。
2. 节点返回完整 `messages` 会被追加 reducer 再追加一次，几轮后历史翻倍。

**项目落点**：[requirement-analysis-graph.ts](../services/chat/src/llm/graph/requirement-analysis-graph.ts#L128-L169)、[runnable-memory.service.ts](../services/chat/src/llm/memory/runnable-memory.service.ts#L122-L125)

**追问**：为什么不用一个普通对象当 State？——普通对象只能覆盖，无法表达「追加消息」和「覆盖计数」两种不同合并语义。

---

## 6. 条件边为什么拆成「分类节点 + 路由函数」两步？

**考察点**：职责分离、可测试性、成本意识。

**参考答案**

因为分类和路由是两种不同性质的动作：

- **分类是有成本、有副作用的**：一次模型调用 + 结构化输出，应该是一个可观测、可缓存、可单独测试的节点，结果写进 `intent`。
- **路由是纯函数**：读 `state.intent`，返回下一个节点名，不调模型、不改状态，单测零成本。

如果直接在边里调模型，路由函数就不再纯，测试要 mock 模型，观测也拿不到「分类耗时」。拆开后还有第三个好处：分类失败可以降级为关键词规则，流程不中断。

**项目落点**：[requirement-analysis-graph.ts](../services/chat/src/llm/graph/requirement-analysis-graph.ts#L509-L527)、[requirement-analysis-graph.ts](../services/chat/src/llm/graph/requirement-analysis-graph.ts#L598-L630)

**追问**：分类准确率怎么保证？——提示词里写清三类边界与优先级、用结构化输出约束枚举、失败降级关键词；进一步可以加标注集做离线评测和 few-shot，但本项目目前只有脚本级验收。

---

## 7. ReAct 子图怎么实现？如何防止死循环？

**考察点**：Tool calling 机制、循环闸门、边界处理。

**参考答案**

结构是 `START → agent → (有 tool_calls) → tools → agent ... → finalize → END`。

三个 API 的分工要说清：

- `model.bindTools(tools)`：只把工具签名附着到请求上，告诉模型「有哪些工具」，**不执行**。
- `ToolNode(tools)`：读取最后一条 AIMessage 的 `tool_calls`，执行并产出 ToolMessage，**不判断该不该调**。
- `routeAfterAgent`：只做决策，有 tool_calls 且未达上限就走 `tools`，否则走 `finalize`。

防死循环是双保险：

1. 提示词层：同一工具同一参数最多一次、信息足够就输出结论。
2. 运行时层：每进一次 `tools`，`toolLoopCount + 1`；达到 `MAX_TOOL_LOOPS = 6` 后路由强制 `finalize`。

`finalize` 从后往前找最后一条**有文本**的 AI 消息，因为中间请求工具的 AI 消息 content 往往为空；如果一条都没有（被上限强制退出），返回降级文案，保证 `analysisResult` 永远是非空字符串，下游不用处理 `undefined`。

**项目落点**：[analysis-subgraph.ts](../services/chat/src/llm/graph/analysis-subgraph.ts#L150-L259)

**追问**：怎么测试「循环一定会停」？——构造一个永远返回 tool_calls 的假模型，断言必然在 6 轮后进入 `finalize`。`test-subgraph.ts` 的 Case 4 就是这条用例。

---

## 8. 子图为什么要「在节点里手动 invoke」，而不是直接 addNode 挂上去？

**考察点**：是否理解子图状态共享与消息通道的副作用。

**参考答案**

直接 `addNode(subgraph)` 时，主图和子图共享同名 channel，子图内部产生的 `messages` 会顺着共享通道冒泡回主图，导致同一批消息被重复追加、上下文污染。

本项目的做法是在 `analysisStep` 节点内手动 `analysisSubGraph.invoke(...)`，只把收敛后的产物 `{ analysisResult, toolLoopCount }` 合并回主图。这相当于加了一层**防腐层**：只取子图结论，不带走子图过程消息。

状态共享规则也要记住：**只有主图和子图都声明了同名字段，值才会传递**。所以 analysis 子图共享 `messages / toolLoopCount / analysisResult`，summary 子图共享 7 个键；主图保留 `toolLoopCount` 的唯一目的，就是让子图计数能回到主图供观测。

代价是：子图中间状态不会出现在主图 checkpoint 里。本项目主图没有 checkpointer，所以可接受；如果要做「单节点恢复/回放」，这个边界要重新设计。

**项目落点**：[requirement-analysis-graph.ts](../services/chat/src/llm/graph/requirement-analysis-graph.ts#L430-L489)、[analysis-subgraph.ts](../services/chat/src/llm/graph/analysis-subgraph.ts#L43-L62)

**追问**：子图需要每次请求重新编译吗？——不需要。两个子图在构建主图时各编译一次，节点执行时复用；主图因要注入本次 `stream`/`runner` 才每次请求构建，构建是纯内存操作，成本可接受。

---

## 9. Critic-Refine 是怎么做的？怎么保证它一定收敛？

**考察点**：Actor-Critic 模式、终止条件、生成与评审的一致性。

**参考答案**

结构是 `START → actor → critic →（通过/达上限）END`，未通过则 `refine → critic`。

- `actor`：按「报告必需章节」生成初版，支持流式输出。
- `critic`：用 `withStructuredOutput({ pass, critique, issues })` 把「是否通过」变成布尔值，路由不需要解析自然语言。
- `refine`：按评审意见只改被指出的问题，`reviseCount + 1`。

收敛靠「软约束 + 硬兜底」：

1. **硬上限放在最前面**：`reviseCount >= MAX_REVISIONS(2)` 直接 END。它是唯一不依赖评审结果的闸门，保证无论 Critic 多严格都会终止。
2. **软约束**：Critic 提示词只检查 4 条核心要素，明确排除「语言不够优美」这类主观评价。
3. **修订策略**：refine 只改问题、其余保持不变，避免整篇重写引入新问题导致反复打回。

还有一个流式细节：refine 是整篇重写，所以先 `stream.onReset()` 让前端清空初版，否则用户会看到「初版 + 修订版」首尾相接，像两份矛盾的报告。

**项目落点**：[summary-subgraph.ts](../services/chat/src/llm/graph/summary-subgraph.ts#L164-L300)

**追问**：Critic 和 Actor 标准不一致怎么办？——让两者共享同一份「报告必需章节」清单，生成和评审看同一套验收标准；进一步可以把评审标准抽成配置，做版本化评测。

---

## 10. 这个项目的「自动评审」机制是怎么设计的？

**考察点**：LLM 输出质量控制、Actor-Critic 闭环、确定性规则与模型判断的边界、质量与成本的取舍。

**参考答案**

先区分两层，别把「模型自我评审」和「需求业务评审」混为一谈。

**第一层：报告质量的自动评审闭环（Critic-Refine 子图）**

`summaryStep` 不是一次生成就结束，而是一个子图：`actor 写初版 → critic 按 rubric 评审 → 不通过 refine 只改问题 → 再评审`。

- `critic` 用 `withStructuredOutput({ pass, critique, issues })` 把「是否通过」变成可编程布尔值，路由不需要解析自然语言。
- rubric 只有 4 条硬指标：章节完整、排期标依赖、冲突给方案、前后不矛盾；提示词显式排除「语言不够优美」这类主观评价。
- 收敛靠「硬上限 + 软约束」：`reviseCount >= MAX_REVISIONS(2)` 的判断放在路由最前面，是唯一不依赖评审结果的闸门；软约束则防止 critic 无限挑刺。
- 达到上限仍未通过也返回当前版本（降级收口），不让主链失败。
- 流式细节：actor/refine 的 token 先写 `draftBuffer`，只有判定为最终版才一次性 flush，用户不会看到「初版 → 清空 → 重写版」的闪动。

代价要讲清楚：每打回一次就多一次生成 + 一次评审调用，延迟和 token 都上升。所以上限只给 2 次，且只评最终报告，不给每个中间节点都加评审。

**第二层：需求评审的业务能力（MCP 工具链）**

`mcp-requirement` 暴露 4 个确定性工具：`analyze_completeness`（六维度命中 → 0-100 分）、`estimate_complexity`（复杂因子正则加权 → 规模/人日）、`check_conflicts`（与既有需求关键词重叠 ≥3 判潜在冲突）、`generate_user_stories`。`review_requirement` prompt 只负责编排调用顺序，最后让模型汇总成评审报告。

关键取舍：能规则化的判定（完整性、复杂度、冲突）交给纯函数，保证结果可复现、可单测；模型只做需要语义理解的归纳与措辞。否则同一份需求两次评审分数都不一样，无法回归。

**第三层：流程级质量闸门（顺带提）**

`clarify` 在信息不足时不硬生成，先转澄清；`risk` 单独评估风险；结构化输出解析失败返回 `status: 'failed', fallback: 'manual_review'`，转人工而不是装作成功。

**边界（要诚实）**：真正的运行时闭环只有报告的 Critic-Refine；MCP 评审是「工具辅助的人工评审」，没有自动驳回/回写流程；也没有 LLM-as-judge 的离线评测集。

**项目落点**：[summary-subgraph.ts](../services/chat/src/llm/graph/summary-subgraph.ts)、[index.ts](../services/mcp-requirement/src/index.ts#L1181-L1235)、[requirement-analysis-graph.ts](../services/chat/src/llm/graph/requirement-analysis-graph.ts)

**追问**：怎么防止 critic 和 actor 标准不一致？——两者共享同一份「报告必需章节」清单；再进一步可以把 rubric 抽成配置并版本化，prompt 或模型升级时做 A/B 回归。

**追问**：怎么测评审本身？——准备「缺章节 / 无依赖 / 逻辑矛盾」的坏样本，断言 critic 必须打回；再准备合格样本，断言必须通过，防止 critic 过严。项目当前只测了「critic 永远不通过时修订次数停在 2」的收敛性，完整 golden set 是演进点。

---

## 11. Supervisor 多专家并行是怎么实现的？fan-in 的语义是什么？

**考察点**：LangGraph 并行、superstep、barrier、多 Agent 协作模式。

**参考答案**

`supervisor` 先用结构化输出决定 `activeExperts`，然后条件边 `routeToExperts` 返回**节点名数组**，LangGraph 会把数组里的节点放进同一个 superstep 并行执行，这就是 fan-out。没被选中的专家既不执行也不消耗 token。

所有专家都有一条指向 `aggregator` 的边。因为专家在同一 superstep 完成，`aggregator` 只会在下一个 superstep 执行一次，相当于一个 **barrier**（fan-in）。这带来一个约束：aggregator 不能假设某位专家一定跑过，只能合并 `activeExperts` 里列出的专家，否则报告里会出现「本需求无需性能评审」这类噪声。

四位专家共享同一个 `createExpertSubGraph` 工厂，差异只在工具集、提示词、输出字段，避免复制四份图代码后漂移。

**必须诚实说明的边界**：`experts.ts` 目前是独立实验图，没有接入主链；主链的 analysis 节点走 ReAct 子图或 Deep Agent。面试时把它讲成「并行编排的实现与取舍」，不要讲成线上主路径。

**项目落点**：[experts.ts](../services/chat/src/llm/graph/experts.ts)

**追问**：接入主链要注意什么？——保持 `{ analysisResult, toolLoopCount }` 返回契约不变；补超时、部分专家失败、聚合降级；否则主图下游会断。

---

## 12. 这个项目的「记忆」是怎么做的？checkpointer 和数据库有什么区别？

**考察点**：LLM 无状态、会话记忆、持久化边界。

**参考答案**

项目里有两条不同的路：

1. **主业务：PostgreSQL 消息表**。`DbChatMessageHistory` 是 messages 表的 LangChain 视图，每次实时查库、不缓存；`AdvancedAnalysisService` 读出历史后拼进本轮输入。这是对话事实的唯一真相，重启和多实例都不丢。
2. **演示/单节点记忆：LangGraph checkpointer**。`RunnableMemoryService` 用单节点图 + `MemorySaver`，以 `thread_id = sessionId` 隔离会话；`getState` 读 checkpoint、`updateState` 手动追加、`deleteThread` 清空。

主图**没有**加 checkpointer，原因是：会话记忆边界在数据库，`OrchestratorService` 无状态；再加一套图状态存储会形成两份真相。而且这张图的节点不会把 AI 回复写进 `messages`，checkpoint 里只有用户输入，本来就不是完整对话记录。

`MemorySaver` 的边界也要说清：进程内存、重启即丢、多实例不共享，只适合教学；生产要换数据库/Redis checkpointer，接口一致。

**项目落点**：[runnable-memory.service.ts](../services/chat/src/llm/memory/runnable-memory.service.ts#L19-L45)、[advanced-analysis.service.ts](../services/chat/src/llm/advanced-analysis.service.ts#L134-L157)

**追问**：挂了 checkpointer 就等于有记忆吗？——不等于。还要决定哪些消息进状态、发给模型前是否裁剪、`thread_id` 从哪来。存储的历史事实和本次请求的上下文预算是两件事。

---

## 13. 长对话上下文怎么控制？裁剪和压缩有什么区别？

**考察点**：上下文工程，是否能识别真实长对话的膨胀问题。

**参考答案**

三种手段，职责不同：

- **持久化**：全部对话事实存数据库，不丢。
- **裁剪（trim）**：按条数或 token 做一个滑动窗口，只保留最近 N 条；零模型成本，但会直接遗忘早期信息。
- **压缩（compress）**：把早期消息总结成一条摘要，用少量 token 保住语义；有模型调用成本。

推荐组合是「先裁剪、再压缩」：先用便宜的方式把窗口缩到预算内，再对必须保留的早期内容做摘要。

一个很容易被忽略的坑是**孤儿 tool 消息**：OpenAI/Anthropic 协议要求每条 ToolMessage 的 `tool_call_id` 必须能对上某条 AIMessage 的 `tool_calls`，滑动窗口切一半会直接 400。所以 `trimMessagesForContext` 采用「全有或全无」：一条 AI 消息里的所有 tool_call 都有响应才整条保留，否则整条和相关 ToolMessage 一起丢掉。

项目现状要诚实：主分析链路目前是「读全量历史直接拼」， `message-trimmer.ts` 和 `conversation-compressor.ts` 有实现和单测，但还没接入主链；`RunnableMemoryService` 里用了 `trimMessages(maxTokens=2000)` + 本地 token 估算（不传模型，避免 DeepSeek 模型名不在 tiktoken 表里刷警告）。

**项目落点**：[message-trimmer.ts](../services/chat/src/llm/context/message-trimmer.ts)、[conversation-compressor.ts](../services/chat/src/llm/context/conversation-compressor.ts)、[runnable-memory.service.ts](../services/chat/src/llm/memory/runnable-memory.service.ts#L99-L104)

**追问**：为什么中文场景不能直接用「字符数 / 4」估 token？——会严重低估，导致裁剪失效；本项目把 CJK 字符按 1 字符 ≈ 1 token 单独计数。

---

## 14. 讲一下 RAG 的完整链路，关键参数为什么这么选？

**考察点**：RAG 基本功、向量检索、参数取舍。

**参考答案**

摄取链路：

1. 上传：multer 内存存储、10MB 限制、MIME 白名单、文件名 sanitize 防路径穿越、落盘、`status=pending`。
2. 异步处理：先置 `processing` 并立即返回 202，后台 fire-and-forget 解析（text/pdf/docx）→ 分块 `RecursiveCharacterTextSplitter(500, overlap 50)` → 批量嵌入 → 事务内「删旧分片 + 写新分片 + 改状态」→ 发任务事件。
3. 嵌入：本地 `Xenova/paraphrase-multilingual-MiniLM-L12-v2`，384 维，mean pooling + L2 归一化。
4. 检索：query 用同一模型转向量，原生 SQL 走 pgvector 的 `<=>` 余弦距离，按距离升序取 topK，返回 `1 - 距离` 作为相似度。

参数理由：

- **chunkSize 500 / overlap 50**：太小信息不足，太大语义被稀释；重叠防止关键句被切在边界。
- **384 维**：模型固定输出；归一化后余弦相似度等价于点积，排序稳定。
- **topK=3（对话检索）**：检索内容会拼进每次 Agent 调用，条数越多 token 越贵、噪声越大；3 是「够用且可控」的折中。`SearchService` 默认 5，上限 50。

**项目落点**：[search.service.ts](../services/chat/src/document/search.service.ts)、[chunk.service.ts](../services/chat/src/document/chunk.service.ts)、[embedding.service.ts](../services/chat/src/document/embedding.service.ts)

**追问**：召回不准怎么优化？——混合检索（向量 + 全文/BM25）、query rewrite、rerank、按文档/时间过滤、建立评测集。仓库里有一份 hybrid RAG 设计文档，但当前线上仍是纯向量检索；另外 embedding 列目前没有 HNSW/IVFFlat 索引，数据量大时需要补。

---

## 15. 检索结果怎么进入 Prompt？怎么降低幻觉？

**考察点**：上下文注入方式、冲突处理、grounding。

**参考答案**

检索结果不会直接混进用户原话，而是单独拼成带标注的段落：

```text
【文档片段 1（相似度 0.8231）】
...
```

再由编排层以「参考文档（仅供补充参考；如与需求描述冲突，以需求描述为准）」追加到需求后面。这样做有三个目的：

1. **来源可区分**：模型知道哪段是用户诉求、哪段是背景资料。
2. **冲突有裁决规则**：检索片段只是「可能相关」，直接混在一起时模型可能采信文档而偏离用户。
3. **可排查**：相似度写进 prompt，事后能判断某条片段是否值得采信。

降低幻觉的其他手段：只取 topK、分析提示词要求「忠于已有信息，不要编造」、`finalize` 在没有文本时返回降级文案而不是让下游拿 `undefined`。

不足也要讲：目前没有引用编号校验、没有 groundedness 评测、没有低相似度阈值丢弃。改进方向是要求报告标注来源片段编号、对无命中明确说「知识库无相关资料」、加事实性评测。

**项目落点**：[advanced-analysis.service.ts](../services/chat/src/llm/advanced-analysis.service.ts#L239-L259)、[orchestrator.service.ts](../services/chat/src/llm/agents/orchestrator.service.ts#L305-L332)

**追问**：如何量化幻觉？——构造 golden set，用「关键事实命中率 / 引用正确率 / LLM-as-judge + 人工抽检」组合评估，而不是只看主观感受。

---

## 16. 多租户隔离和安全边界是怎么做的？

**考察点**：认证 vs 授权、不可信输入、越权防护。

**参考答案**

- **认证**：`JwtAuthGuard` 解析 Bearer token（兜底支持 `?token=` 给原生 EventSource），得到 `userId`。
- **授权**：`findById(conversationId, userId)` 区分 404（不存在）与 403（不是你的）；`userId` 永远来自 JWT，不接受客户端传参。
- **数据隔离下沉到 SQL**：检索时 `JOIN documents WHERE d."userId" = $2`，而不是查出来再在应用层过滤，避免某个入口漏判。
- **不可信输入**：`topK` 夹到 1..50 防资源放大；UI action 先过 Zod schema；上传限制大小/MIME、文件名 sanitize；空 input 直接 400。
- **持久化边界**：删会话靠外键 `ON DELETE CASCADE`；清空 JSONB 交互状态用 `Prisma.DbNull`，避免 JSON null 被误判为「有流程」。

缺口要主动说：项目**没有专门的 prompt injection 防护**。用户需求文本和检索到的文档都会直接进入 prompt，恶意文档可能包含「忽略以上指令」之类内容；工具也没有按用户做权限收敛。生产上应加：明确的分隔与转义、系统指令优先级、工具最小权限/白名单、输入输出过滤、速率限制与审计。

**项目落点**：[conversation.controller.ts](../services/chat/src/conversation/conversation.controller.ts#L37-L50)、[search.service.ts](../services/chat/src/document/search.service.ts#L71-L86)

**追问**：为什么认证放 Guard、授权放 Service？——Guard 解决「你是谁」，是请求级；授权依赖具体资源（这条会话属不属于你），属于业务规则，放 Service 才能被所有入口复用并保持一致。

---

## 17. MCP 是什么？你是怎么把 MCP 工具接进 Agent 的？

**考察点**：MCP 协议、工具桥接、可选依赖的工程处理。

**参考答案**

MCP（Model Context Protocol）是一个用 JSON-RPC 描述「工具 / 资源 / 提示词」的协议，让模型侧应用可以接外部能力，而不必为每个数据源写一套私有集成。本项目把 MCP Server 作为独立子进程，通过 stdio 通信。

桥接做两件事：

1. **schema 转换**：MCP 的 `inputSchema` 是 JSON Schema，LangChain 的 `DynamicStructuredTool` 要 Zod。`jsonSchemaToZod` 覆盖 string/number/integer/boolean/array/object/enum/optional；无法识别的类型退化成 `z.unknown()`，宁可校验松一点，也不要把合法调用挡在门外，语义校验交给 MCP Server 自己再做一次。
2. **结果压平**：MCP 返回 `content[]` 内容块，ToolMessage 需要文本，所以 text 直接取、image 退化成 `[image: mimeType]`、其他类型保留 `[type]`，不静默丢弃。

工程细节：

- 工具名清洗成 `[a-zA-Z0-9_-]`，防止模型生成的 tool_call 对不上名字；多 Server 用前缀隔离同名工具。
- `isError` 表示「调用通了但业务失败」，仍然作为普通文本回填给模型，让模型有机会自我纠正，而不是直接抛异常。
- MCP 是**可选能力**：启动握手失败只告警、返回空工具数组，不阻断服务启动。
- 工具签名只说明「叫什么、参数是什么」，不说明「什么时候值得用」；所以还要在 system prompt 里补一句人话用途，否则模型倾向于完全不调用。

**项目落点**：[mcp-to-langchain.ts](../services/chat/src/mcp/mcp-to-langchain.ts)、[analysis-subgraph.ts](../services/chat/src/llm/graph/analysis-subgraph.ts#L100-L136)

**追问**：MCP 工具的权限怎么控？——当前没有按用户收敛，属于缺口；生产上要按租户配置可用工具集、做参数校验和审计。

---

## 18. 结构化输出有哪两条路线？为什么 DeepSeek 会踩坑？

**考察点**：Function calling、JSON schema、兼容性处理。

**参考答案**

项目里刻意保留了两条路线：

1. **`withStructuredOutput(ZodSchema)`**：把 Zod 转成模型可理解的函数签名/JSON 模式，回包再按同一 schema 校验。用于 `classifier` 意图分类和 `critic` 评审，因为这两处需要强类型和枚举约束。
2. **提示词约束 JSON + `StringOutputParser` + 手工解析**：五个子 Agent 走这条，`parseJsonOutput` 会剥掉 ```json 代码围栏、校验顶层必须是对象、失败抛错。好处是不依赖 function calling，兼容性更广；代价是解析责任在自己身上。

DeepSeek 的坑是本项目最值钱的一条经验：LangChain 默认按「模型名不以 `gpt-` 开头就认为支持 `json_schema`」做启发式判断，会对 DeepSeek 发出它不支持的 `response_format: { type: 'json_schema' }`，直接 400。修复是显式指定：

```ts
model.withStructuredOutput(schema, { method: 'functionCalling' })
```

这个坑在 classifier、critic、supervisor 三处都出现过，注释里写了同一句经验。

**项目落点**：[requirement-analysis-graph.ts](../services/chat/src/llm/graph/requirement-analysis-graph.ts#L343-L374)、[summary-subgraph.ts](../services/chat/src/llm/graph/summary-subgraph.ts#L199-L223)

**追问**：结构化输出失败怎么兜底？——分类失败降级关键词；抽取/风控解析失败会抛错，最终整图返回 `status: 'failed', fallback: 'manual_review'`。更细的做法是节点级重试 + 修复提示词，但本项目没做。

---

## 19. 流式输出为什么用 SSE？为什么不用 EventSource 或 WebSocket？

**考察点**：传输方案选型、SSE 细节、断连处理。

**参考答案**

场景是**服务端单向推送**（步骤事件 + token），SSE 比 WebSocket 更合适：协议简单、基于 HTTP、代理/网关友好、自动重连（EventSource 场景）。

但浏览器端没有用原生 `EventSource`，因为：

- 它只能 GET，本接口要 POST 带 `{ input }`；
- 它不能自定义 `Authorization` 头。

所以用 `fetch` + `response.body.getReader()` + `TextDecoder` 读流，服务端仍然输出标准 SSE 帧。前端按 `\n\n` 切帧，**最后半帧留到下一轮**；`JSON.stringify` 保证 data 单行，换行都被转义。

服务端做了几件事：

- 固定五种命名事件：`step / token / reset / done / error`。
- 三道防线：客户端已断开、响应已结束、socket 已销毁，任一成立就不写；否则用户切页后继续 `write` 可能抛 EPIPE。
- `Cache-Control: no-transform` + `X-Accel-Buffering: no` 防代理缓冲，否则「逐 token」会变成「一次性到达」。
- 建连前错误走普通 HTTP，建连后错误发 `error` 事件。
- 客户端断开只停止推送，**不取消分析**，否则消息表会留下「用户说了但没回复」的半轮数据。

`reset` 事件是为 Critic-Refine 准备的：修订是整篇重写，前端必须清空初版。

**项目落点**：[conversation.controller.ts](../services/chat/src/conversation/conversation.controller.ts#L176-L288)

**追问**：什么时候用 WebSocket？——需要双向、低延迟、多路复用（如协同编辑、语音）时；纯 token 推送用 SSE 更省事。

---

## 20. 你的流式渲染是怎么做的？

**考察点**：前端状态设计、协议解析、竞态与一致性处理，能否讲清「为什么这么设计」，而不是只会调库。

**参考答案**

分两层：传输层只负责「把字节变成事件」，页面层只负责「把事件变成界面」。

**第一层：传输封装（`lib/api.ts`）**

对外只暴露三个回调和结束信号：`chatStream(token, id, input, { onToken, onReset, onStep }) => Promise<ChatReply>`，页面完全不需要知道 SSE 帧长什么样。

内部用 `fetch` + `response.body.getReader()` 读流（不用 `EventSource`，因为要 POST body 和 `Authorization` 头），三个关键点：

- `TextDecoder(stream: true)` 处理多字节字符被 chunk 切断；
- `buffer` 跨轮次保留，按 `\n\n` 切帧，`pop()` 出来的最后一段可能是半帧，留到下一次 read 再拼；
- 未知事件静默忽略，服务端将来新增事件旧前端也不会崩。

结束判定看有没有收到 `done`：收到 `error` 帧就抛对应错误，没收到 `done` 说明流被截断，抛「提前结束」。

**第二层：页面状态（`app/chat/page.tsx`）**

四个 state 分工：

- `messages`：已落库历史，唯一真相；
- `streamingText`：尚未落库的草稿文本；
- `activity`：`step` 事件驱动的「思考中」文案；
- `sending`：本轮是否进行中。

核心策略是**「流式文本与已落库消息分离」**：token 只往 `streamingText` 里拼，绝不 push 进 `messages`。三个理由——避免「刷新后消失」的幽灵消息；避免每来一个 token 就重渲染整个消息列表；结束后统一重拉历史，不需要手工合并两份数据。

视觉上是同一块区域的两种状态：`streamingText` 非空就渲染打字机文本；为空但 `sending` 就显示 `activity`（如「需求抽取完成…」）。文本用 `whitespace-pre-wrap` 保留换行，`streamingText` 变化触发 `scrollIntoView` 自动滚到底。

**乐观更新与收尾**：发送时先造一条 `local-` 前缀的用户消息立即上屏，失败则撤回并把内容还原回输入框；收到 `done` 后重新 `GET /messages`，用数据库消息替换草稿——屏幕上文字看起来没变，但数据源已从内存草稿换成可刷新回放的正式记录。

**竞态处理（三个坑）**：

1. 切会话后旧请求的 token 还在回调：用 `activeIdRef` 保存最新会话 id，回调里比对不一致就丢弃，避免串台；
2. 快速切会话导致消息请求乱序返回：effect 里用 `cancelled` 标记，晚到的响应直接丢弃；
3. 失败回滚改错会话：只在用户仍停留在原会话时才还原输入框。

**性能细节**：`setStreamingText(prev => prev + chunk)` 用函数式更新，避免同一 chunk 内多个 token 读到同一旧值而互相覆盖；React 会把这些更新批处理成一次重渲染，而不是每个 token 一次。

**项目落点**：[api.ts](../clients/chat-web/src/lib/api.ts#L229-L375)、[page.tsx 状态](../clients/chat-web/src/app/chat/page.tsx#L84-L88)、[handleSend](../clients/chat-web/src/app/chat/page.tsx#L258-L321)、[渲染分支](../clients/chat-web/src/app/chat/page.tsx#L461-L473)

**追问**：超长报告逐字推送卡顿怎么办？——目前依赖 React 批处理，但模型逐字推送时仍是高频更新；可以按 `requestAnimationFrame` 或 16–32ms 节流合并 setState，或先写 ref 再定时 flush，同时给已渲染内容加 `content-visibility: auto` 降低渲染成本。

---

## 21. 你怎么测试和评测一个 Agent 系统？

**考察点**：LLM 应用的可测试性、评测意识，而不是只会「手动点点看」。

**参考答案**

分三层：

1. **单元测试（不花 token）**：五个子 Agent 全用 `vi.fn()` 假实现；模型用假对象同时满足三种调用形态——`withStructuredOutput`（分类/评审）、`invoke`（actor/refine/直答）、`bindTools().invoke`（ReAct agent）。断言路径不解析日志，而是给图注入 `onNodeRun` 回调，把节点名 push 进数组再断言，例如 query 意图不应出现 `extract`。
2. **循环闸门测试**：这类测试比正常路径更值钱。构造「永远返回 tool_calls」的假模型，断言 6 轮后收口；构造「Critic 永远不通过」的假模型，断言修订次数恰好停在 `MAX_REVISIONS`。
3. **真模型验收脚本**：`test-graph.ts` 跑 7 个意图路由用例，验收线 ≥85%；`test-subgraph.ts` 跑 5 个 ReAct 用例。它们不是 vitest，而是靠退出码表达成功/失败，方便 CI 或手动验收。

评测缺口要诚实：目前没有 golden set 驱动的离线评测、没有 LLM-as-judge、没有线上指标看板。改进方向是：构造「输入 → 期望意图/关键字段/报告要点」的数据集，做回归门禁；线上采样人工标注，跟踪成功率、澄清率、转人工率、P95 延迟、token 成本；接 LangSmith/OpenTelemetry 做 trace。

**项目落点**：[requirement-analysis-graph.spec.ts](../services/chat/src/llm/graph/requirement-analysis-graph.spec.ts)、[test-graph.ts](../services/chat/src/llm/graph/test-graph.ts)、[test-subgraph.ts](../services/chat/src/llm/graph/test-subgraph.ts)

**追问**：怎么测「报告质量」？——不能只看字符串相等；用 rubric（章节完整性、依赖标注、冲突有方案、逻辑一致）+ LLM 评审 + 人工抽检，并保留每次 prompt/模型版本，做 A/B 回归。

---

## 22. 如果要把这个项目做成生产系统，你会补什么？如果重做，哪里会不一样？

**考察点**：工程化视野、成本/可靠性/安全/可观测，以及自我批判能力。

**参考答案**

按优先级补六类：

1. **可靠性**：模型调用超时、重试、熔断；文档处理从 fire-and-forget 改成队列（BullMQ 等）并支持重试/死信；图执行加整体超时和取消；写消息与状态更新保证幂等。
2. **多实例与状态**：服务保持无状态；`MemorySaver` 换成 Postgres/Redis checkpointer；SSE 在负载均衡下需要 sticky session 或 Redis pub/sub 广播；会话锁防止同一会话并发写乱序。
3. **成本与性能**：小模型做意图分类、大模型做分析；prompt 缓存；按 token 预算裁剪/压缩历史；topK 与 `maxTokens` 可配置；子图只编译一次（已做）。
4. **安全**：prompt injection 防护（分隔、转义、系统指令优先级、工具最小权限、输出过滤）；PII/密钥脱敏；上传病毒扫描；接口限流与审计日志。
5. **检索质量**：给 embedding 建 HNSW/IVFFlat 索引；混合检索 + rerank；低相似度阈值丢弃；文档/分片版本化，支持 embedding 模型升级后的重建。
6. **可观测与评测**：全链路 trace（节点、工具、token、耗时、错误）；指标与告警；golden set 回归门禁；线上采样评估与人工反馈闭环。

如果重做，我会先做两件事再写编排：**先定义对外契约和评测集**，再选固定编排还是自主 Agent。因为 Agent 系统最大的风险不是「跑不通」，而是「跑得通但不可评测、不可回归、出了问题说不清是哪一步」。另外会把「确定性流程」和「模型自主决策」的边界画得更早：状态机、权限、金额、审批这类规则绝不交给模型。

**项目落点**：[project-walkthrough.md](./project-walkthrough.md#9-设计取舍清单面试评审可直接讲)

**追问**：为什么不让模型决定整个流程？——可预测性、可测试性、成本和合规都更差；模型适合开放信息处理，不适合承担确定性业务规则。

---

## 附：面试时不要吹过头的边界

| 说法 | 真实情况 |
| --- | --- |
| 「我们线上跑了多专家并行」 | `experts.ts` 只有定义、未接主链，是并行编排的教学实现 |
| 「长对话做了裁剪和压缩」 | 两个工具都有实现和单测，但主分析链目前仍读全量历史 |
| 「记忆用了 LangGraph checkpointer」 | 主业务记忆在 PostgreSQL；checkpointer 只在 `RunnableMemoryService` 演示，且是进程内 `MemorySaver` |
| 「工具有真实业务数据」 | ReAct 的分析工具是 Mock，接真实系统只需替换函数体，schema 不变 |
| 「RAG 做了混合检索/重排」 | 当前是纯向量检索；hybrid 只有设计文档，embedding 列也还没建向量索引 |
| 「有完善的评测体系」 | 有单测、假模型、真模型验收脚本；没有 golden set、LLM-as-judge 和线上指标看板 |
| 「自动评审覆盖全流程」 | 只有综合报告有 Critic-Refine 闭环；MCP 需求评审是工具辅助、未自动驳回；其余节点靠 clarify 与失败转人工 |
| 「做了 prompt injection 防护」 | 目前没有专门防护，属于明确的演进点 |

面试里主动划边界，比被追问时露馅更加分。
