# 看懂这个项目，只需要 5 个概念

## 这份文档怎么用

这不是完整教程，也不替代代码。它只做一件事：给你 5 个能互相咬合的地基概念，让你再看项目时知道「这句话在说什么」。

一次只读一节，读完合上，用自己的话复述一遍。卡住就回来问，不要硬撑。

## 地基 1：LLM 不记事

一句话：模型本身没有记忆，每次调用都是「把一叠消息发过去，拿回一条回复」。

类比：它像一个每次见面都失忆的顾问。你要它记得上一轮，就必须把上一轮的对话重新放到桌上。

项目里的样子：`messages` 表存历史，`DbChatMessageHistory` 每次把历史读成 `BaseMessage[]`，再拼进本次请求。

```ts
const history = await new DbChatMessageHistory(
  messageService,
  conversationId,
).getMessages();

// history 里的每一条，都会跟着本轮问题一起发给模型
```

要记住的一句话：记忆不是模型的能力，是应用层把历史重新发了一遍。

## 地基 2：消息只有角色和内容，工具调用是一次「请求」

一句话：一条消息就是 `{ role, content }`。工具调用不是模型执行函数，而是模型返回「我想调用谁、参数是什么」。

类比：模型是坐在玻璃后面的顾问。它不能自己开门去查档案，只能递一张纸条：「帮我查 REQ-001」。真正跑腿的是你的代码。

项目里的样子：`analysis.tools.ts` 定义工具；`analysis-subgraph.ts` 里 `model.bindTools(tools)` 把工具清单告诉模型，`ToolNode` 负责执行模型递出来的纸条。

```ts
// 模型返回的不是答案，而是一张「调用申请」
{ name: "search_requirement", args: { reqId: "REQ-20240315-001" } }
```

跑腿完成后，结果会作为一条 `tool` 消息回填，模型再基于它继续推理。

要记住的一句话：工具是「给模型看的能力清单」，执行永远发生在你的进程里。

## 地基 3：LCEL 是管道

一句话：`prompt | model | parser` 是一条管道，上一段的输出就是下一段的输入。

类比：流水线。模板负责把变量填进提示词，模型负责生成，解析器负责把 `AIMessage` 变成字符串。

项目里的样子：`sub-agents.ts` 里的五个 Agent 都是同一条管道。

```ts
export const extractAgent = extractPrompt
  .pipe(model)
  .pipe(new StringOutputParser());
```

`invoke` 是跑一次，`stream` 是边跑边吐，`batch` 是一批一起跑。管道不变，跑法可变。

要记住的一句话：LCEL 不神秘，它只是把「拼提示词 → 调模型 → 解析」串成了一条可复用的线。

## 地基 4：LangGraph 是带共享白板的流程图

一句话：State 是白板，节点读写白板，边决定下一步。

类比：一张流程图上放了一块白板。每个工位从白板上取自己要的东西，干完把自己的结果写回白板；箭头决定下一个工位是谁。

项目里的样子：`requirement-analysis-graph.ts` 定义白板 `RequirementAnalysisState`，五个节点往上面写 `extracted`、`analysisResult`、`risk`、`summary`。

```ts
new StateGraph(RequirementAnalysisState)
  .addNode("extractStep", extractNode)
  .addNode("clarifyStep", clarifyNode)
  .addEdge("extractStep", "clarifyStep")
  .compile();
```

条件边就是 if/else：`routeByIntent` 读白板上的 `intent`，返回下一个节点名。

循环没有天然出口，所以项目里每个循环都有硬上限：工具最多 6 轮，报告最多修订 2 次。

要记住的一句话：节点只改白板，边只做选择，不要把流程写进节点里。

## 地基 5：Agent 就是一个循环

一句话：Agent 等于「模型要工具就执行，执行完再问模型」，直到模型不再要工具。

类比：你和一个助理反复对话。他说「帮我查一下」，你查完把结果告诉他，他再决定下一步，直到他说「结论有了」。

项目里的样子：`analysis-subgraph.ts` 的 `agent → tools → agent → finalize`。

```text
START → agent ──(有 tool_calls)──→ tools ──┐
          ↑                                 │
          └─────────────────────────────────┘
          │
          └──(没有 tool_calls)──→ finalize → END
```

`finalize` 从后往前找最后一条有文本的 AI 消息，把它作为分析结论。

要记住的一句话：Agent 的复杂度不在「智能」，在「循环什么时候停」。

## 其余名词，都是这 5 个的变体

ReAct 就是地基 5 的循环。

ToolNode 是帮你执行「模型递纸条」的官方节点。

Critic-Refine 是两个节点来回跑：一个写报告，一个挑毛病。

Deep Agent 是把地基 5 的循环交给一个会自己规划的实现。

Supervisor 多专家是条件边一次返回多个节点名，让它们并行跑。

RAG 是调模型之前先查资料，把资料拼进提示词。

SSE 是把循环过程中的 token 实时推给浏览器。

NestJS DI 是保证模型和服务只创建一份的容器。

Prisma 是把会话和消息存进数据库的 ORM。

## 跟着一条请求走一遍

用户输入一句话。

后端先读历史（地基 1），再去当前用户的文档里检索资料（RAG）。

然后把「历史 + 本轮输入 + 参考资料」拼成一段文本，交给状态图（地基 4）。

状态图先判断意图：分析、查询还是闲聊。

如果是分析，依次跑抽取、澄清、分析、风控、汇总。

分析这一步内部是一个 Agent 循环（地基 5），可能调用工具查需求详情。

汇总这一步内部是「生成 → 评审 → 修订」的循环。

每一步完成都会通过 SSE 推一个 `step` 事件，最终报告的每个 token 推一个 `token` 事件。

最后把用户原话和报告写进 messages 表，推一个 `done` 事件。

## 只读这 4 个文件

先看 [analysis-subgraph.ts](../services/chat/src/llm/graph/analysis-subgraph.ts)。只看 `agent`、`tools`、`finalize` 三个节点和 `routeAfterAgent`，这是最小的 Agent 循环。

再看 [requirement-analysis-graph.ts](../services/chat/src/llm/graph/requirement-analysis-graph.ts)。只看 `createAnalysisGraph` 里的五个 `addNode` 和条件边，不用管提示词长什么样。

接着看 [advanced-analysis.service.ts](../services/chat/src/llm/advanced-analysis.service.ts)。只看 `analyze` 方法的六个步骤，理解业务怎么把前面几件事串起来。

最后看 [conversation.controller.ts](../services/chat/src/conversation/conversation.controller.ts)。只看 `chatStream`，理解 `step`、`token`、`reset`、`done` 四种事件。

## 读完自测

合上文档，用自己的话回答这 5 个问题。

为什么模型需要我们把历史再发一遍？

模型说「我要调用 search_requirement」之后，真正执行它的是谁？

`prompt | model | parser` 里，上一段的输出去了哪里？

LangGraph 的节点应该修改什么，边应该决定什么？

Agent 循环靠什么停下来？

如果这 5 个都能答出来，再回去看那份完整复盘，你会发现自己不再被名词卡住了。
