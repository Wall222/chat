# 第四部分：结构化输入输出，从 Schema 到业务闭环

> 核对日期：2026-11-12。以当前项目源码为准，本文是学习文档，不是功能已实施的声明。
> 阅读对象：了解 TypeScript，希望理解 LangChain、LangGraph 和前后端如何交换可靠数据的开发者。
> 配套：[LangChain 与 LangGraph](./langchain-langgraph-guide.md) · [记忆系统](./memory-system-guide.md) · [RAG](./rag-guide.md)。

## 1. 先理解：结构化到底解决什么问题

自然语言适合表达意图，但程序需要明确字段才能判断、存储和执行。

用户说：

```text
用户可以通过手机号登录，验证码 5 分钟内有效。
```

需求抽取的一个示意结果：

```json
{
  "requirements": [
    {
      "action": "通过手机号登录",
      "constraints": ["验证码 5 分钟内有效"],
      "entities": ["用户", "手机号", "验证码"]
    }
  ]
}
```

这里的 JSON 是示例，不是真实模型调用记录。它符合项目 `RequirementResultSchema` 的字段形状。

结构化后，程序可以遍历 `requirements`、展示约束、关联实体，而不必从回答的措辞中猜测信息在哪里。

但必须区分：

| 层次 | 回答的问题 | 不能保证什么 |
| --- | --- | --- |
| JSON 语法 | 是不是可解析的 JSON？ | 不保证字段存在或类型正确 |
| Schema 校验 | 字段、类型、枚举、长度是否合规？ | 不保证内容忠于事实 |
| 业务校验 | 编号存在吗？操作符合当前阶段吗？ | 不自动提供身份和资源权限 |
| 权限与执行控制 | 此人可以操作此资源吗？是否重复提交？ | 不替代前面的数据校验 |

**结构化的目标是让数据可消费、可验证，不是让模型天然可信。**

## 2. 本项目里有哪几种“输入”和“输出”

不要只把结构化理解成“让大模型返回 JSON”。项目至少有六个数据边界：

```text
浏览器请求
  -> HTTP 请求对象 / UIAction
  -> 提示词变量对象
  -> SystemMessage + HumanMessage
  -> 模型回答 / tool_calls
  -> 解析和校验后的节点结果
  -> LangGraph State
  -> 业务响应 / UI 组件 / SSE 事件
  -> 浏览器渲染和下一次操作
```

| 边界 | 项目例子 | 当前约束方式 |
| --- | --- | --- |
| HTTP 请求 | `{ input: string }` | 部分接口仅有 TypeScript 注解，不能视为运行时校验 |
| UI 操作 | `{ type: 'confirmation', confirmed: true, componentId: ... }` | Controller 调用 `uiActionSchema.safeParse` |
| Prompt 输入 | `{ input, extracted }` | 模板替换变量，不等于业务验证 |
| 模型输出 | `{ requirements: [...] }`、`{ intent, reasoning }` | 部分调用使用 `withStructuredOutput` |
| 工具参数 | `{ reqId: 'REQ-20240415-002' }` | LangChain 工具的 Zod Schema |
| 业务与界面输出 | `status`、`report`、`components` | 业务代码构造，前端按约定消费 |

同一对象可以是上一层的输出、下一层的输入。应关注“谁生成、谁验证、谁消费”，而不是只记住“结构化输出”这个 API 名称。

### 源码地图

| 内容 | 主要源码 |
| --- | --- |
| 共享需求 Schema | [packages/contracts/src/index.ts](../packages/contracts/src/index.ts) |
| 独立抽取接口与服务 | [llm.controller.ts](../services/chat/src/llm/llm.controller.ts)、[requirement.service.ts](../services/chat/src/llm/requirement.service.ts) |
| Prompt 与文本解析链 | [requirement.prompts.ts](../services/chat/src/llm/prompts/requirement.prompts.ts)、[sub-agents.ts](../services/chat/src/llm/agents/sub-agents.ts) |
| 主图分类、节点结果与解析 | [requirement-analysis-graph.ts](../services/chat/src/llm/graph/requirement-analysis-graph.ts) |
| 评审结构化输出 | [summary-subgraph.ts](../services/chat/src/llm/graph/summary-subgraph.ts) |
| 澄清决策与最终状态 | [orchestrator.service.ts](../services/chat/src/llm/agents/orchestrator.service.ts) |
| UI Schema 与状态机 | [ui-schemas.ts](../services/chat/src/llm/ui-protocol/ui-schemas.ts)、[ui-flow.service.ts](../services/chat/src/llm/ui-protocol/ui-flow.service.ts) |
| UI 操作入口与重新分析 | [conversation.controller.ts](../services/chat/src/conversation/conversation.controller.ts)、[conversation-interaction.service.ts](../services/chat/src/conversation/conversation-interaction.service.ts) |
| 工具与 MCP Schema 转换 | [analysis.tools.ts](../services/chat/src/llm/tools/analysis.tools.ts)、[mcp-to-langchain.ts](../services/chat/src/mcp/mcp-to-langchain.ts) |

依赖声明见 [services/chat/package.json](../services/chat/package.json)：`zod: ^3.25.76`、`@langchain/openai: ^1.6.2`、`@langchain/core: ^1.2.14`。范围版本不等于当前安装的精确版本；下文示例沿用项目的 Zod 3 风格。

## 3. TypeScript、Zod 与 JSON Schema 的分工

### 3.1 TypeScript 类型：约束开发过程

```ts
type RequestBody = { input: string };
```

这让编辑器知道 `input` 应该是字符串，但类型在运行时会被擦除。下面这种断言不会校验服务器实际收到的内容：

```ts
const value = JSON.parse('{"input":123}') as RequestBody;
// value.input 在静态类型上是 string，运行时却是 number。
```

项目 `LlmController.structured()` 的 `@Body() body: { input: string }` 也是类型声明，不会自动验证请求。该方法未显式调用请求 Schema；[main.ts](../services/chat/src/main.ts) 中也未注册全局 `ValidationPipe`。

即使引入 NestJS `ValidationPipe`，也需要相应的 DTO 和校验规则；不能期待它从内联 TypeScript 类型恢复运行时约束。

### 3.2 Zod：运行时可执行的规则

项目共享契约的核心代码：

```ts
import { z } from 'zod';

export const RequirementSchema = z.object({
  action: z.string(),
  constraints: z.array(z.string()),
  entities: z.array(z.string()),
});

export const RequirementResultSchema = z.object({
  requirements: z.array(RequirementSchema),
});

export type RequirementResult = z.infer<typeof RequirementResultSchema>;
```

`z.infer` 从 Schema 推导 TypeScript 类型，减少“接口定义一份、校验规则另一份”的漂移。

```ts
// 教学片段：RequirementResultSchema 来自上面的定义。
const raw: unknown = {
  requirements: [{ action: '登录', constraints: [], entities: ['用户'] }],
};

const result = RequirementResultSchema.safeParse(raw);
if (result.success) {
  console.log(result.data.requirements);
} else {
  console.log(result.error.issues);
}
```

`parse()` 不通过就抛异常；`safeParse()` 返回成功或失败的判别联合，适合在 HTTP 边界转换成明确的 400 响应。两者执行的是同样的 Schema 规则。

当前需求 Schema 的真实边界：

- `z.string()` 允许空字符串，若不允许要增加 `.trim().min(1)`。
- `z.array(...)` 允许空数组，当前 `requirements: []` 也能通过。
- Zod 3 的普通 `z.object()` 默认剔除未知字段，不是自动拒绝；拒绝额外字段需要 `.strict()`。
- 它没有验证抽取结果是否忠于原文，也没有要求实体必须能在原文中找到。

### 3.3 JSON Schema：跨语言描述数据

Zod 是 JavaScript/TypeScript 中可执行的校验器；JSON Schema 是可传输的数据结构描述，模型供应商和 MCP 可以使用它。

与当前需求契约对应的简化示意：

```json
{
  "type": "object",
  "properties": {
    "requirements": {
      "type": "array",
      "items": {
        "type": "object",
        "properties": {
          "action": { "type": "string" },
          "constraints": { "type": "array", "items": { "type": "string" } },
          "entities": { "type": "array", "items": { "type": "string" } }
        },
        "required": ["action", "constraints", "entities"]
      }
    }
  },
  "required": ["requirements"]
}
```

这不是框架实际请求的完整抓包。实际转换还受适配器、严格模式和供应商支持子集影响。

尤其注意：Zod 的自定义 `refine`、跨字段规则和 `transform`，不能假设都能完整转成模型服务可执行的 JSON Schema。复杂业务规则仍要在本地验证。

## 4. 结构化输入：把数据组织好，不只是包一层对象

### 4.1 HTTP 输入先校验，再交给模型

以下是建议写法，本次没有改动 Controller：

```ts
import { BadRequestException } from '@nestjs/common';
import { z } from 'zod';

const ExtractRequestSchema = z.object({
  input: z.string().trim().min(1).max(20_000),
}).strict();

function parseExtractRequest(body: unknown) {
  const parsed = ExtractRequestSchema.safeParse(body);
  if (!parsed.success) {
    throw new BadRequestException('input 必须是非空字符串，且长度符合限制');
  }
  return parsed.data;
}
```

`20_000` 是教学示例限制，不是项目已有配置，也不是 token 上限。字符长度、HTTP 请求体大小和模型上下文窗口需要分别管理。

### 4.2 Prompt 变量对象不等于模型直接收到业务对象

在项目中：

```text
{ input: "支持手机号登录" }
  -> prompt.formatMessages({ input })
  -> SystemMessage + HumanMessage
  -> 模型协议请求
```

`ChatPromptTemplate` 负责把变量填进消息。它知道哪些变量需要提供，却不会自动判断需求是否真实、完整、有权限。

主图的澄清节点还有一次显式转换：

```text
state.extracted：JavaScript 对象
  -> JSON.stringify(payload, null, 2)
  -> extracted：提示词中的一段文本
  -> clarifyAgent.invoke({ input, extracted })
```

因此 `JSON.stringify` 是序列化，不是校验；模型看到 JSON 文本，也不代表运行时共享了同一个对象。

### 4.3 消息角色与数据边界

`SystemMessage` 放应用规则，`HumanMessage` 放用户内容，`ToolMessage` 放工具结果。不要把来自用户、RAG 或外部工具的文本升级成高优先级系统指令。

JSON 包装、分隔符和“以下仅为资料”能够帮助模型识别边界，但不能彻底消除提示词注入。工具白名单、权限、敏感操作确认必须由代码执行。

项目 `requirement.prompts.ts` 使用默认 f-string 风格模板：模板中直接书写 JSON 示例时，要把字面量花括号写为 `{{`、`}}`；真实变量保持 `{input}`。

把 JSON 文本作为 `{extracted}` 的变量值传入时，不需要把值内部的花括号再整体转义，因为变量值不会被自动当成新模板递归渲染。

## 5. 模型结构化输出：四种方式不要混淆

| 方式 | 实际得到什么 | 可靠性与边界 | 项目状态 |
| --- | --- | --- | --- |
| Prompt 要求 JSON + `StringOutputParser` | 文本 | 可能带解释、代码围栏或非法 JSON | 抽取、澄清、风险子链使用 |
| JSON mode | 通常为 JSON 文本 | 在供应商支持的协议条件下约束 JSON 形式，不保证业务字段匹配 | 本文未发现主流程显式采用 |
| 原生 JSON Schema 输出 | 按供应商支持的 Schema 约束生成 | 依赖模型、协议、严格模式与 Schema 支持范围 | 扩展知识，不是当前主路径 |
| Function calling + 解析器 | 从工具调用参数中解析出对象 | 依赖工具调用能力，仍需校验并处理错误 | 独立抽取、分类器、critic 使用 |

`withStructuredOutput` 是框架提供的统一接口，不是一种新的模型能力。底层采用哪种协议，要看 `method` 和具体适配器。

`StructuredOutputParser` 一类解析器也不是供应商原生受限生成。即使能生成格式说明并验证输出，模型生成过程中仍可能违反格式。

### 5.1 项目独立抽取接口的完整链路

入口是 `POST /api/langchain/structured`，请求体：

```json
{
  "input": "用户可以通过手机号登录，验证码 5 分钟内有效。"
}
```

[RequirementService.extract()](../services/chat/src/llm/requirement.service.ts) 的关键步骤：

```ts
// 源码核心节选；prompt、this.model 来自服务内部。
const messages = await prompt.formatMessages({ input });

const structured = this.model.withStructuredOutput(
  RequirementResultSchema,
  { method: 'functionCalling' },
);

return structured.invoke(messages);
```

逐步理解：

1. 用 Prompt 把输入组织成消息。
2. 根据 Schema 创建新的 Runnable，不修改原模型实例，也没有开始请求。
3. `invoke()` 发起请求，模型按工具参数的形式表达结果。
4. 框架提取参数，并使用传入的 Zod Schema 解析校验。
5. 服务返回 `RequirementResult`，Controller 再包装为 `{ result }`。

所以 HTTP 响应的外层是：

```text
{ result: { requirements: [...] } }
```

不是直接 `{ requirements: [...] }`。调用端应区分 HTTP 包装层和模型结果 Schema。

这里使用 function calling 的目的是传回数据，不是让模型真的执行“创建需求”的业务函数。它与 ReAct 中查询数据库、写文件的工具执行循环不同。

源码显式选择 `functionCalling`，用于规避项目当前 DeepSeek/OpenAI 兼容配置下的协议误选问题。不要把这概括成“所有非 GPT 模型都不支持原生 JSON Schema”；更换供应商或版本后，应按实际支持能力重新验证。

### 5.2 两套“需求抽取”并不是同一个契约

| 路径 | 输出字段 | 校验强度 |
| --- | --- | --- |
| `RequirementService.extract()` | `requirements[].action/constraints/entities` | `RequirementResultSchema` |
| 主图 `extractStep` | 提示词约定 `goal/actors/actions/constraints/entities/scenarios` | 当前只检查 JSON 顶层是对象 |

主图调用的是 `agents.extractAgent.invoke()`，不是 `RequirementService.extract()`。

不能因为共享包定义了一个强类型 Schema，就认为所有名为“抽取”的节点都受到它约束。契约是否生效，要沿调用链找到实际绑定或 `parse` 的位置。

## 6. 主图中的结构化结果：格式如何影响路由

### 6.1 分类器：把自然语言决策变成枚举

主图的分类 Schema 包含：

```ts
const intentClassificationSchema = z.object({
  intent: z.enum(['analyze', 'query', 'chat']),
  reasoning: z.string().describe('判断该意图的一句话中文理由'),
});
```

返回结果经解析后，只有 `intent` 被写入 State；`reasoning` 不写入 State。条件边再依据枚举选择节点。

这比在长回答里判断“有没有出现查询二字”更易消费，但不保证分类准确。模型或解析失败时，当前代码会退回关键词分类；降级结果不等于同等质量的模型判断。

### 6.2 手工 JSON 解析：当前只守住了两层

`sub-agents.ts` 中的抽取、澄清、风险链为：

```text
Prompt -> Model -> StringOutputParser -> string
```

随后主图 `parseJsonOutput()`：

1. 去除首尾空白和简单的 Markdown 代码围栏。
2. 调用 `JSON.parse()`。
3. 拒绝 `null`、数组及其他非对象顶层值。
4. 返回 `Record<string, unknown>`。

它没有逐字段验证。例如下面这个值是合法 JSON 对象，因此能通过这一层：

```json
{
  "needsClarification": "true",
  "questions": 123
}
```

之后 `toClarifyDecision()` 会采用 `payload.needsClarification === true`，字符串 `"true"` 不等于布尔值 `true`；`questions` 不是数组时会变成 `[]`。

这说明当前规范化逻辑并不是完整 Schema 校验。缺字段、拼错字段和错误类型可能被当成“不需要澄清”，而不是显式失败。

对于布尔值 `true` 且没有有效问题的情况，该函数会抛错，由编排层返回 `failed`。澄清判定发生在图执行结束之后，不是澄清节点即时暂停。

### 6.3 Critic：字段合法仍可能业务矛盾

评审 Schema 为 `pass: boolean`、`critique: string` 和可选的 `issues: string[]`。

它不能仅凭字段类型拒绝：

```json
{
  "pass": false,
  "critique": ""
}
```

当前 critic 节点把通过结果归一化为空意见，而后续路由也以意见是否为空判断是否修订。因此“不通过但没有意见”这种跨字段矛盾，需要额外规则，而不仅是 `z.boolean()` 和 `z.string()`。

评审格式合规也不证明报告事实正确。当前 critic 主要读取待评审报告，不能代替对原始需求与检索证据的独立核验。

### 6.4 LangGraph State 不是自动校验器

`Annotation<AgentPayload>()` 描述状态字段与类型；Reducer 描述状态怎样合并。它们不会自动把 `unknown` 数据按完整业务 Schema 校验。

应区分三类对象：

```text
LLM 输出 Schema：模型应该产出什么
Graph State：工作流需要保存什么
HTTP Response：调用方需要收到什么
```

例如分类器输出 `reasoning`，State 不保存它；最终响应又增加 `status`、`steps`、`report`。三者相互映射，不必也不应该强行完全一致。

## 7. 工具调用：模型的输出，是工具的输入

项目工具 `search_requirement` 声明：

```ts
schema: z.object({
  reqId: z.string().describe('需求编号，例如 REQ-20240315-001'),
})
```

调用流程：

```text
工具名称、description、参数 Schema
  -> model.bindTools(...)
  -> AIMessage.tool_calls：名称 + 参数 + 调用 ID
  -> ToolNode / 应用分发
  -> 校验参数并执行工具
  -> ToolMessage：结果与调用 ID
  -> 模型继续回答
```

`bindTools()` 只绑定工具定义，不会执行工具。`schema` 校验的是参数，不自动校验工具返回值。

当前 `reqId` 只有字符串约束，没有正则表达式约束。description 中“形如 REQ-...”是语义提示，不会在运行时拒绝 `"abc"`。

[analysis.tools.ts](../services/chat/src/llm/tools/analysis.tools.ts) 使用模拟需求库，返回 `JSON.stringify(...)` 形式的结果。这里返回 JSON 字符串是项目实现选择，不是所有 `ToolMessage` 都只能支持这一种表示。

### MCP 转换可能损失约束

当前桥接器把 MCP `inputSchema` 转成 Zod，再构造 `DynamicStructuredTool`：

- 支持基本字符串、数字、整数、布尔、数组、对象、字符串枚举与必填字段。
- 没有完整保留 `minLength`、`format` 等全部 JSON Schema 关键字。
- 无法识别的类型退化成 `z.unknown()`。
- 工具结果的内容块被压成文本；图片等信息不完整保留。

因此“本地 Schema 通过”不代表原始 MCP 契约的全部限制通过。服务端应继续验证业务参数；桥接转换不是权限检查，也不是无损转换。

## 8. UI 结构化输入输出：从组件到状态机

### 8.1 用判别联合描述不同操作

项目 `uiActionSchema` 使用 `z.discriminatedUnion('type', ...)`。例如确认动作：

```json
{
  "action": {
    "type": "confirmation",
    "componentId": "submit-analysis",
    "confirmed": true
  }
}
```

操作入口 `POST /api/conversations/:id/action` 先验证会话归属，再执行：

```ts
// Controller 核心节选。
const parsed = uiActionSchema.safeParse(body?.action);
if (!parsed.success) {
  throw new BadRequestException(`非法的 UI 操作：${parsed.error.message}`);
}

return this.interaction.handleAction(userId, conversationId, parsed.data);
```

`type` 是判别字段，决定该对象应具有 `values`、`confirmed` 还是 `message` 等字段。在 TypeScript 的 `switch` 中也能据此收窄类型。

### 8.2 结构校验后仍有状态校验

当前业务路径：

```text
会话归属检查
  -> action Schema 校验
  -> 读取 interactionState，拒绝不存在的流程
  -> UIFlowService 检查阶段与操作类型
  -> 构造下一阶段组件
  -> 保存消息、更新交互状态或重新发起分析
```

阶段与操作不匹配时会拒绝。例如 `idle` 不能直接接受 `confirmation`。

但不能据此断言业务输入已完整验证：

- `componentId` 当前被要求是字符串，状态机没有把它与当前组件实例做精确匹配。
- `selection.values` 是字符串数组，当前状态机取第一个值，未严格拒绝不在选项列表中的值。
- 表单 `values` 是 `Record<string, string | number>`，没有逐字段强制必填、日期格式和优先级枚举。
- 前端组件声明的 `required`、`min` 等展示约束，不会自动变成后端提交校验。

这些都是“通用 UIAction Schema”与“具体业务表单 Schema”的区别，不能靠一个宽泛的 `record` 全部解决。

### 8.3 当前组件不是由模型直接生成

[UIFlowService](../services/chat/src/llm/ui-protocol/ui-flow.service.ts) 不调用模型，而是按阶段返回 `selection`、`form`、`confirmation`、`steps` 等组件。

[AdvancedAnalysisService](../services/chat/src/llm/advanced-analysis.service.ts) 在需要澄清时使用 `uiFlow.startResponse().components`，其他普通回复的 `components` 可以是空数组。

`ui-schemas.ts` 定义了 `aiUIResponseSchema`，但当前服务源码中未发现把它绑定到模型调用或在响应出口执行 `.parse()` 的使用点。文件中的能力说明不能当成已经接入的证据。

而且该 Schema 要求至少一个组件，并不直接等同于允许 `components: []` 的普通聊天响应契约。

前端 [ComponentRenderer.tsx](../clients/chat-web/src/components/ai-ui/ComponentRenderer.tsx) 按 `type` 映射到本地 React 组件；未知类型返回 `null`。这不是让模型生成并执行任意 JSX。

用户确认后，`buildCollectedInput()` 会把结构化表单转换成中文文本，再交给模型分析。**当前不是“表单对象无损直达模型 Schema”的全程结构化链路。**

## 9. 怎样设计更可靠的 Schema

### 9.1 先定义消费者需要做什么

如果下游只需要判断分支，优先用枚举、布尔值和简短理由；如果要查找证据，就增加稳定的引用字段。不要要求模型返回大量无人使用的字段。

| 设计问题 | 建议 |
| --- | --- |
| 缺失信息怎样表达？ | 明确区分 `null`、缺字段、空字符串和空数组 |
| 枚举值是什么？ | 用 `enum`，不要只把候选词写在 description 中 |
| 字符串能为空吗？ | 必要时 `.trim().min(1)`，并设置合理上限 |
| 是否允许多余字段？ | 明确 `.strict()`、默认剔除或透传策略 |
| 字段之间是否关联？ | 用本地 `superRefine` 或业务验证函数 |
| 结果来自哪段证据？ | 可增加来源 ID、原文引用，并核验真实来源 |
| 模型能否表达“不知道”？ | 提供明确的未知状态，避免迫使它编造值 |

`optional()` 表示允许缺失，`nullable()` 表示允许 `null`，两者不同。JSON 也没有 `undefined` 值。供应商对可选字段的协议支持可能不同，不能直接套用另一家服务的示例。

### 9.2 改进示例：给澄清结果增加字段与跨字段校验

下面是建议实现，不是当前源码；可用于手工 JSON 路径的本地校验：

```ts
import { z } from 'zod';

const ClarifySchema = z.object({
  needsClarification: z.boolean(),
  questions: z.array(z.string().trim().min(1)).max(3),
  reasons: z.array(z.string().trim().min(1)),
}).strict().superRefine((value, ctx) => {
  if (value.needsClarification && value.questions.length === 0) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['questions'],
      message: '需要澄清时，至少提供一个问题',
    });
  }
  if (!value.needsClarification && value.questions.length > 0) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['questions'],
      message: '无需澄清时，问题列表应为空',
    });
  }
});

type ClarifyResult = z.infer<typeof ClarifySchema>;

function parseClarifyJson(raw: string): ClarifyResult {
  const value: unknown = JSON.parse(raw);
  return ClarifySchema.parse(value);
}
```

此函数要求纯 JSON，不实现自动去围栏或修复；调用方应分别处理语法和 Schema 错误。

如果采用 `withStructuredOutput`，可以将基础字段 Schema 提供给模型协议，再在本地执行跨字段校验。不要假设 `superRefine` 会被完整传给供应商强制执行。

对于 UI 表单，同理应该为标题、优先级、描述等定义独立的提交 Schema，并在服务端验证选项、当前组件 ID 和流程版本。

### 9.3 避免“修复”掩盖业务错误

可以有限度去除代码围栏，也可以把验证错误反馈给模型进行一次受控纠正。但不应默认把 `"true"` 强制变成 `true`、把未知枚举改成默认值，或把缺失的重要字段补成空值后继续执行。

规范化是否合理取决于业务语义。尤其 `z.coerce.boolean()` 采用 JavaScript 真值转换，非空字符串 `"false"` 也可能转成 `true`，不能用它解析人类表达的真假值。

## 10. 流式输出、失败处理与协议演进

### 10.1 流式 JSON 不是每个分片都可解析

模型可能先输出：

```text
{"requirements":[{"action":"通过手机
```

这是中间片段，不是完整 JSON。最终 Schema 通过之前，不能把它当成完整结果触发副作用。

当前项目走的是另一种方式：

```text
token：{ content: "报告的文本片段" }
reset：清空旧稿
step：节点执行记录
done：最终业务响应
error：错误信息
```

Controller 将这些事件序列化为 SSE 帧；前端需要先拼接网络片段、识别完整事件，再解析 `data`。一个网络 chunk 不等于一个事件，也不等于一个模型 token。

`token` 事件的外壳是 JSON，不代表里面的报告文本是业务结构化 JSON。[api.ts](../clients/chat-web/src/lib/api.ts) 对 `done` 使用类型断言，也不等于运行时执行完整响应 Schema。

### 10.2 错误应该按阶段区分

| 错误 | 推荐处理 | 项目现状举例 |
| --- | --- | --- |
| 用户输入格式错误 | 拒绝并明确字段问题 | 非法 UIAction 返回 400 |
| 供应商不支持协议 | 修正配置或明确选择兼容路径 | 显式使用 `functionCalling` |
| 输出被截断或非 JSON | 标记失败，必要时有限重试 | 主图 JSON 解析失败抛错 |
| JSON 合法但字段错误 | Schema 拒绝，不写入业务状态 | 手工解析路径仍有缺口 |
| 字段合法但语义矛盾 | 本地跨字段和业务校验 | 澄清与 critic 可继续完善 |
| 外部资源不存在或无权限 | 查询真实数据、验证身份 | Schema 本身无法判断 |
| 操作超时且可能已执行 | 用幂等键确认结果，再决定是否重试 | 不能靠重新调用模型解决 |

网络重试不等于结构化纠错重试。需要明确次数、总耗时和费用预算；对于写操作，还要考虑重复执行。

日志宜记录节点、Schema 版本、错误字段路径、重试次数与请求标识，不宜默认保存所有用户原文、工具结果和敏感数据。

### 10.3 契约变化需要兼容策略

新增必填字段、删除枚举值、改变字段类型都可能破坏旧客户端、历史消息和缓存。

建议给持久化结果或跨服务响应设置版本，明确旧数据迁移和未知类型降级方式。模型内部 Schema 与对外 API 可以通过映射隔离，不必同步暴露全部内部变化。

这些是后续工程建议，本文没有新增版本字段或修改现有接口。

## 11. 学习实验与验证清单

### 实验一：区分三种成功

分别把以下数据交给 `JSON.parse` 和相应 Zod Schema：

| 输入 | JSON 解析 | 项目需求 Schema |
| --- | --- | --- |
| `{"requirements":[]}` | 通过 | 通过，因为未要求至少一条 |
| `{"requirements":"登录"}` | 通过 | 不通过，字段不是数组 |
| `{"requirements":[{"action":"登录","constraints":[],"entities":[]}]}` | 通过 | 通过，但尚未验证原文是否支持“登录” |
| `{"requirements":` | 不通过 | 无法进入正常对象校验 |

再思考：如果原文讨论退款，但模型返回“登录”，哪一层能发现？答案是证据或业务语义验证，不是仅检查字段类型的 Schema。

### 实验二：补齐模型边界用例

建议覆盖下列测试，不代表现有用例全部已覆盖：

- 必填字段缺失、多余字段、错误类型、未知枚举、空数组。
- `needsClarification: "true"` 与真正的布尔值 `true`。
- `pass: false` 但 `critique` 为空的跨字段矛盾。
- 代码围栏、解释前缀、截断 JSON、超长数组。
- 模型不返回预期工具调用、拒绝回答、适配协议不支持。
- UIAction 结构合法，但组件 ID 过期、选项不存在或阶段不匹配。
- JSON 字段全部合规，但实体和约束没有原文依据。

### 实验三：沿已有测试理解边界

相关测试：

- [requirement-analysis-graph.spec.ts](../services/chat/src/llm/graph/requirement-analysis-graph.spec.ts)：图路由、节点结果、非法 JSON 等。
- [ui-protocol.spec.ts](../services/chat/src/llm/ui-protocol/ui-protocol.spec.ts)：主要测试 UIFlowService 状态流转，不是一套完整 Schema 校验测试。
- [conversation.controller.spec.ts](../services/chat/src/conversation/conversation.controller.spec.ts)：UIAction 入口校验与委托。
- [conversation-interaction.service.spec.ts](../services/chat/src/conversation/conversation-interaction.service.spec.ts)：交互状态和重新分析的衔接。

在 `services/chat` 目录运行：

```powershell
bun run test src/llm/graph/requirement-analysis-graph.spec.ts src/llm/ui-protocol/ui-protocol.spec.ts src/conversation/conversation.controller.spec.ts src/conversation/conversation-interaction.service.spec.ts
```

这些测试使用假模型或服务替身，不能证明真实供应商支持某协议，也不能证明抽取准确率。真实模型评测应另设固定样本集，分别统计解析成功率、Schema 通过率、字段准确率、业务通过率和延迟成本。

## 12. 最后记住这几句话

1. TypeScript 约束开发者，Zod 验证运行时数据，JSON Schema 描述跨系统契约。
2. `StringOutputParser` 返回字符串；`JSON.parse` 检查语法；Schema 才检查字段。
3. `withStructuredOutput` 返回解析后的对象，不代表模型内容一定正确。
4. Function calling 既可承载结构化结果，也可提出真实工具调用；是否执行由应用决定。
5. 有 Schema 定义不等于已经接入校验，要找调用链上的绑定、`parse` 或 `safeParse`。
6. 本项目独立抽取与主图抽取是两套契约；UI 组件当前主要由确定性代码生成。
7. 越接近数据库写入、权限操作和流程决策，越不能只依赖模型或提示词保证正确。

推荐阅读顺序：共享需求 Schema -> `RequirementService` -> 主图 `parseJsonOutput` -> `toClarifyDecision` -> `uiActionSchema` -> UI 状态机 -> 工具和 MCP 桥接。

延伸资料：[LangChain JavaScript 结构化输出](https://docs.langchain.com/oss/javascript/langchain/structured-output)、[Zod](https://zod.dev/)、[JSON Schema](https://json-schema.org/learn/getting-started-step-by-step)。官方文档会持续更新，具体 API 应结合本项目依赖版本核对。

**一句话总结：让模型产出结构只是起点；把结构验证、业务规则、权限和实际执行连起来，才是可靠的输入输出闭环。**
