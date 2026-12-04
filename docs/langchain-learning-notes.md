# LangChain × NestJS 实践学习笔记

> 本笔记记录本项目从零搭起「LangChain 能力层 + NestJS 服务 + Next.js 页面」的完整过程。
> 目标读者：已经会一点 TypeScript / NestJS，但刚接触 LangChain 的人。
> 每个知识点都配了本项目里**真实存在**的代码，可以直接对照源码阅读。

---

## 0. 先搞清楚：这个项目到底在做什么

**一句话**：把「用户说一段自然语言需求 → 模型输出固定字段的 JSON（可选地调用工具去校验）」这件事，做成一个规范的全栈应用，并把 LangChain 的核心能力逐个演示清楚。

**最终的业务链路**：

```
浏览器页面（文本框 + 提交按钮）
   │  POST /requirement/extract  { input: "用户注册时必须绑定手机号，密码至少8位" }
   ▼
NestJS: AppController → RequirementService
   │  1) 用 Prompt 模板把 input 渲染成 [SystemMessage, HumanMessage]
   │  2) 用 zod schema 约束模型「必须返回固定字段」
   ▼
DeepSeek（OpenAI 兼容接口）
   │  返回 JSON → 经 schema 校验解析
   ▼
{ requirements: [{ action, constraints, entities }] }
   │
   ▼
浏览器 <pre> 里显示格式化后的 JSON
```

> 这是项目**最初**的闭环。后续在此基础上继续长出了：JWT 认证、PostgreSQL 会话持久化、LangGraph 记忆、文件工具沙箱、向量检索、多 Agent 编排、MCP 外部工具接入、逐 token 流式输出，以及一个完整的多页面前端。因此下文第 0–10 章讲「地基」，第 11–23 章讲「在此之上的进阶能力」。

**代码分层**（每一层只干一件事，这也是本项目最重要的设计原则）：

| 层       | 文件                                                                                       | 职责                                   |
| -------- | ------------------------------------------------------------------------------------------ | -------------------------------------- |
| 配置层   | `services/chat/src/config/load-langchain-config.ts`                                        | 读 YAML + 环境变量，启动期强校验       |
| 模型层   | `services/chat/src/llm/model.factory.ts`                                                   | 全项目**唯一**创建 `ChatOpenAI` 的地方 |
| 组装层   | `services/chat/src/llm/llm.module.ts`                                                      | 用 DI 把配置和模型拼起来               |
| 提示词层 | `src/llm/prompts/*.ts`、`requirement.prompt-builder.ts`                                    | 提示词常量与模板                       |
| 能力层   | `llm.service.ts`、`requirement.chain.ts`、`requirement.service.ts`、`tools/basic.tools.ts` | 演示各种 LangChain 用法 / 提供业务能力 |
| 接口层   | `app.controller.ts`、`llm.controller.ts`                                                   | 只负责「取参数 → 调 service → 返回」   |
| 页面层   | `clients/chat-web/src/app/page.tsx`                                                        | 输入与结果展示                         |
| 契约层   | `packages/contracts/src/index.ts`                                                          | 前后端/跨服务共享的 zod schema 与类型  |

**代码分层（进阶能力补充）**——随着项目从「需求抽取」长成完整应用，分层里又加入了这些角色：

| 层             | 文件                                                                                             | 职责                                    |
| -------------- | ------------------------------------------------------------------------------------------------ | --------------------------------------- |
| 记忆层         | `llm/memory/runnable-memory.service.ts`（进程内）、`message/db-chat-history.ts`（数据库）        | 多轮对话的上下文管理                    |
| 检索层         | `llm/embedding/embedding.service.ts`、`vector-store.service.ts`                                  | 文本向量化与语义检索                    |
| 编排层         | `llm/agents/sub-agents.ts`、`orchestrator.service.ts`、`advanced-analysis.service.ts`            | 多 Agent 固定编排与统一分析入口         |
| MCP 层         | `mcp/mcp-client.service.ts`、`mcp/mcp-to-langchain.ts`、`mcp/mcp.module.ts`                      | 连接外部 MCP Server，把工具桥接给 Agent |
| 流式层         | `llm/streaming.ts`、`conversation/conversation.controller.ts`、`clients/chat-web/src/lib/api.ts` | 逐 token 回调 → SSE → 前端打字机        |
| 认证层         | `auth/*.ts`、`user/user.service.ts`                                                              | 注册/登录、JWT 签发与校验               |
| 持久化层       | `prisma/*`、`conversation/*`、`message/message.service.ts`                                       | PostgreSQL 承载会话与消息               |
| 页面层（扩展） | `clients/chat-web/src/app/**`、`src/lib/**`、`src/components/**`                                 | 首页 / 登录 / 会话 / 需求抽取           |

---

## 1. 项目骨架：Monorepo 与依赖边界

```
llm/
├── clients/chat-web/          # 前端 Next.js（端口 3002）
├── services/chat/             # 后端 NestJS（端口 4001）
├── packages/contracts/        # 共享契约包 @autix/contracts
└── infra/compose/             # Docker Compose 开发编排
```

用 Bun Workspaces 管理多包，子包之间通过 `workspace:*` 互相引用：

```jsonc
// services/chat/package.json
{
  "dependencies": {
    "@autix/contracts": "workspace:*", // 本地包直接链接，改完立即生效
    "@langchain/core": "1.2.13",
    "@langchain/openai": "1.6.0",
    "zod": "^3.25.76",
  },
}
```

**为什么要有** **`@autix/contracts`？**
因为「模型该返回什么结构」这件事，前后端和测试都要用同一份定义。放在共享包里就是**单一事实来源**，改一处，所有使用方同步。

---

## 2. 配置层：把「参数」和「密钥」分开

### 2.1 两类配置分开存

**非敏感参数**放 YAML（可以进 Git，可以 review）：

```yaml
# services/chat/config/langchain.yaml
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
```

**敏感信息**放 `.env`（必须被 `.gitignore` 忽略）：

```dotenv
OPENAI_API_KEY=sk-xxxxxx          # 这里放 DeepSeek 的 key
OPENAI_BASE_URL=https://api.deepseek.com/v1
```

> 为什么要分成两份？因为 `.env` 永远不进仓库，而 YAML 要进仓库参与 code review。
> 如果密钥和参数混在一起，要么密钥泄漏，要么参数改动无法评审。

### 2.2 加载器：启动期就校验，不要等运行时报错

`load-langchain-config.ts` 提供两个函数，职责明确不重叠：

```ts
// 读 YAML，做类型校验
export function loadLangChainConfig(
  options: LoadLangChainConfigOptions = {},
): LangChainConfig {
  const configPath = resolve(
    options.configPath ??
      process.env.LANGCHAIN_CONFIG_PATH ??
      "config/langchain.yaml",
  );
  const rawConfig = load(readFileSync(configPath, "utf8"));
  // ...逐字段校验，类型不对直接 throw
  return {
    /* 校验后的强类型对象 */
  };
}

// 读环境变量，只取「当前启用的能力」需要的密钥
export function getApiKeys(
  env: NodeJS.ProcessEnv = process.env,
  config: LangChainConfig = loadLangChainConfig(),
): ApiKeys {
  const keys: ApiKeys = {
    openaiApiKey: requiredEnvironmentValue(env, "OPENAI_API_KEY"),
    openaiBaseUrl: requiredUrl(env, "OPENAI_BASE_URL"),
  };

  // 只有开了 RAG（retrieval）才要求 embedding/向量库的配置
  if (config.retrieval.enabled) {
    keys.embeddingApiKey = requiredEnvironmentValue(
      env,
      "EMBEDDING_API_KEY",
      " when retrieval is enabled",
    );
    // ...
  }
  return keys;
}
```

**设计要点**：

1. **两个函数职责单一、互不调用**：`loadLangChainConfig()` 只管「YAML 长什么样」，`getApiKeys()` 只管「要哪些密钥」。默认参数各取所需，因此可以独立测试、独立复用。
2. **校验是「白名单式」的**：`requiredString / requiredNumber / requiredPositiveInteger / requiredBoolean` 四个小函数分别把住「非空字符串 / 有限数值 / 正整数 / 布尔」四种约束，任何一项不满足立即 `throw`，而不是给个默认值蒙混过去。
3. **按需校验密钥**：不是一次性全要。只有 `retrieval.enabled === true` 时才要求 `EMBEDDING_API_KEY / VECTOR_DB_URL / VECTOR_DB_API_KEY`；没开 RAG 的本地环境就不必填一堆空变量。
4. **URL 做格式校验**：`requiredUrl()` 用 `new URL()` 试解析，能提前拦住「写成 `api.deepseek.com` 漏了协议」这类错误。
5. **错误信息自带字段名**：报错是 `llm.maxTokens must be a positive integer`，而不是笼统的「配置错误」，排查时一眼定位。

### 2.3 血泪坑：`dotenv` 必须在 Nest 启动前加载

`main.ts` 里这一行的位置很讲究：

```ts
import "reflect-metadata";
import { NestFactory } from "@nestjs/core";
import { AppModule } from "./app.module.js";
import "dotenv/config"; // ← 必须在 AppModule 被“求值”之前生效

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  app.enableCors({
    origin: process.env.CORS_ORIGIN || "http://localhost:3002",
  });
  await app.listen(process.env.PORT ?? 4001);
}
```

**原因**：ES Module 的 `import` 会在模块体执行前**按顺序全部求值**。如果 `AppModule` 的依赖图里有代码在顶层就读 `process.env`，而此时 `dotenv/config` 还没执行，就会读到 `undefined`，报出经典的：

```
OPENAI_API_KEY is required
```

**推论（很重要）**：所以本项目**刻意避免**在模块顶层调用 `createChatModel()`，而是把它放进 DI 的 `useFactory`（见第 4 节），这样读配置的时机被推迟到容器启动阶段，`dotenv` 早已生效。

---

## 3. 模型层：全项目唯一的 `ChatOpenAI` 构造点

```ts
// services/chat/src/llm/model.factory.ts
import { ChatOpenAI } from "@langchain/openai";
import {
  getApiKeys,
  loadLangChainConfig,
  type ApiKeys,
  type LangChainConfig,
} from "../config/load-langchain-config.js";

export function createChatModel(
  config: LangChainConfig = loadLangChainConfig(),
  keys: ApiKeys = getApiKeys(process.env, config),
): ChatOpenAI {
  return new ChatOpenAI({
    model: config.llm.model, // 来自 YAML
    temperature: config.llm.temperature,
    maxTokens: config.llm.maxTokens,
    apiKey: keys.openaiApiKey, // 来自 .env
    configuration: {
      baseURL: keys.openaiBaseUrl, // 指向 DeepSeek 的 OpenAI 兼容端点
    },
  });
}
```

**为什么只允许这一个构造点？**

一句话：**把「模型怎么建」收敛到一处，才能保证全局行为一致**。

- **配置一致**：所有能力（简单调用、LCEL 链、记忆、工具、多 Agent、向量嵌入）都注入**同一个** `ChatOpenAI` 实例。若各处自行 `new`，很容易出现「有的地方 `temperature=0.7`、有的地方没设」「有的地方忘了带 `baseURL`」这类极难发现的不一致。
- **连接与资源复用**：`ChatOpenAI` 内部持有 HTTP 连接池与配置，多处创建等于多份副本，白白浪费。
- **凭证只有一个出口**：只有 `model.factory.ts` 会触碰 `keys.openaiApiKey`。要审计「密钥会在哪里被用到」，看这一个文件就够了。
- **可测试**：业务代码统一通过 `@Inject(CHAT_MODEL)` 拿模型，单元测试只要往 DI 里塞一个假模型即可，完全不需要网络（见第 10 章）。

> 这正是依赖注入的核心价值：**「对象由谁创建、在哪里创建」与「用它的代码」解耦**。

**为什么 DeepSeek 能用 OpenAI 的 SDK？**
因为 DeepSeek 提供了 OpenAI 兼容接口 —— 只要把 `baseURL` 指过去、`apiKey` 换成 DeepSeek 的，`ChatOpenAI` 就能直接工作。这也是本项目用 `OPENAI_*` 作为环境变量名的原因。

---

## 4. 组装层：NestJS 依赖注入的写法与坑

```ts
// services/chat/src/llm/llm.module.ts
export const CHAT_MODEL = Symbol("CHAT_MODEL");
export const LANGCHAIN_CONFIG = Symbol("LANGCHAIN_CONFIG");
export const REQUIREMENT_CHAIN = Symbol("REQUIREMENT_CHAIN");

@Module({
  controllers: [LlmController],
  providers: [
    {
      provide: LANGCHAIN_CONFIG,
      useFactory: loadLangChainConfig, // 延迟到容器启动时才读 YAML
    },
    {
      provide: CHAT_MODEL,
      inject: [LANGCHAIN_CONFIG],
      useFactory: (config: LangChainConfig) =>
        createChatModel(config, getApiKeys(process.env, config)),
    },
    {
      provide: REQUIREMENT_CHAIN,
      inject: [CHAT_MODEL],
      useFactory: (model: ChatOpenAI) => createRequirementChain(model),
    },
    LlmService,
    RequirementService,
  ],
  exports: [LlmService, RequirementService],
})
export class LlmModule {}
```

三个关键点：

1. **用 `Symbol` 当 token，而不是字符串**。字符串 token 容易和别的 provider 撞名；`Symbol` 每次求值都唯一，天然避免冲突，还自带「这是一把内部钥匙」的语义。
2. **用 `useFactory` 延迟读取配置**。注意 `LANGCHAIN_CONFIG` 的工厂写的是 `loadLangChainConfig` **函数引用**（没有括号），所以它要到容器实例化 provider 时才执行，此时 `dotenv` 早已生效（呼应 2.3）。同时因为工厂是普通函数、没有「构造函数参数类型」可供 Nest 推断，必须用 `inject: [LANGCHAIN_CONFIG]` **显式声明依赖**。
3. **`exports` 决定复用范围**。`CHAT_MODEL` / `LANGCHAIN_CONFIG` 被导出后，`AdvancedModule` 才能 `imports: [LlmModule]` 并注入同一个模型实例——这是第 16、17 章「单实例」能成立的前提。

业务侧拿到它们只需要一句 `@Inject`：

```ts
@Injectable()
export class RequirementService {
  constructor(@Inject(CHAT_MODEL) private readonly model: ChatOpenAI) {}
}
```

---

## 5. 提示词层：常量 + 模板，分开管理

**第一步**：把提示词文案抽成常量（文案改动不需要碰逻辑代码）。

```ts
// services/chat/src/llm/prompts/requirement.prompt.ts
export const REQUIREMENT_SYSTEM_PROMPT = "你是一名需求结构化抽取助手";

export const REQUIREMENT_USER_TEMPLATE =
  "请从下面文本中抽取 action、constraints、entities：\n{input}";
```

注意 `{input}` 是**占位符**，此刻并没有被替换。

**第二步**：用 `ChatPromptTemplate.fromMessages()` 声明「聊天式消息结构」。

```ts
// services/chat/src/llm/requirement.prompt-builder.ts
import { ChatPromptTemplate } from "@langchain/core/prompts";

export const requirementPromptTemplate = ChatPromptTemplate.fromMessages([
  ["system", REQUIREMENT_SYSTEM_PROMPT], // [角色, 模板内容]
  ["human", REQUIREMENT_USER_TEMPLATE],
]);
```

`fromMessages` 接收的每个元素是 `[角色, 模板]` 元组：

| 角色       | 生成的消息类型  | 用途                         |
| ---------- | --------------- | ---------------------------- |
| `'system'` | `SystemMessage` | 给模型设定身份 / 行为约束    |
| `'human'`  | `HumanMessage`  | 用户输入                     |
| `'ai'`     | `AIMessage`     | 模型历史回复（多轮对话时用） |

**第三步**：填充占位符，得到真正能发给模型的消息数组。

```ts
const messages = await requirementPromptTemplate.formatMessages({ input });
// => [ SystemMessage('你是一名需求结构化抽取助手'),
//      HumanMessage('请从下面文本中抽取 action、constraints、entities：\n<真实输入>') ]
```

> 小技巧：`prompt-invoke` 之类的接口可以只做 `formatMessages` 而不调模型，用来「预览提示词到底长什么样」——调试提示词时非常有用。

---

## 6. 能力层之一：用 `pipe()` 串一条 LCEL 链

```ts
// services/chat/src/llm/requirement.chain.ts
import { StringOutputParser } from "@langchain/core/output_parsers";

export const REQUIREMENT_CHAIN = Symbol("REQUIREMENT_CHAIN");

// 从工厂函数反推类型，避免手写一长串泛型
export type RequirementChain = ReturnType<typeof createRequirementChain>;

export function createRequirementChain(model: ChatOpenAI) {
  return requirementPromptTemplate.pipe(model).pipe(new StringOutputParser());
}
```

**`pipe`** **的规则**：上一环的输出 = 下一环的输入，所以三段的类型必须首尾相接：

```
{ input: string }  --(ChatPromptTemplate 渲染)-->  消息数组
                   --(ChatOpenAI 调用)---------->  AIMessage
                   --(StringOutputParser)------->  string
```

**为什么** **`StringOutputParser`** **是必需的？**
模型返回的是 `AIMessage` 对象（`content` 可能是字符串、也可能是结构化数组）。解析器负责把它规整成**纯字符串**，这样链的输出类型才干净。

**两个实测出来的坑**：

1. **`pipe()` 要求完整 `RunnableInterface`，不能传 `Pick` 出来的精简类型**。
   `LlmService` 里定义了 `type ChatModel = Pick<ChatOpenAI, 'invoke' | 'batch' | 'stream' | 'bindTools'>`，用它做单元测试的假模型很方便。但 `createRequirementChain(model)` 的参数必须写成完整 `ChatOpenAI`——`pipe()` 的入参要求对象带有 `lc_serializable`、`transform`、`getName`、`lc_id` 等成员，`Pick` 的子集不满足，编译期就会报「缺少属性」。**结论**：DI token 仍用 `CHAT_MODEL`（运行时本来就是同一个实例），但涉及 `pipe` 的工厂签名要给全类型。

2. **`ChatPromptTemplate` 里的 `{...}` 会被当成变量占位符**。
   写多 Agent 提示词时特别容易踩（见第 16 章的 `requirement.prompts.ts`）：模板里想输出字面量 JSON 示例 `{ "goal": "x" }`，会被解析成「变量 `"goal"`」，渲染时报缺少变量。**必须写成 `{{ "goal": "x" }}`**（双花括号转义）。这也是本项目的取舍：用 `ChatPromptTemplate` 获得清晰的结构，代价就是要记住转义规则。

---

## 7. 能力层之二：结构化输出（让模型必须返回固定字段）

### 7.1 用 zod 定义「数据长什么样」

```ts
// packages/contracts/src/index.ts
import { z } from "zod";

// 单条需求
export const RequirementSchema = z.object({
  action: z.string(), // 动作，如“绑定手机号”
  constraints: z.array(z.string()), // 约束列表
  entities: z.array(z.string()), // 涉及实体，如“手机号”
});

// 顶层结果：一段文本可能抽出多条需求
export const RequirementResultSchema = z.object({
  requirements: z.array(RequirementSchema),
});

// 类型由 schema 反推，两者永远一致
export type RequirementResult = z.infer<typeof RequirementResultSchema>;
```

**zod 到底解决什么问题？**
TypeScript 的类型在编译后会被**擦除**，运行时什么都不剩。所以拿到外部数据（HTTP 请求体、模型返回的 JSON）时，`interface` 给不了任何保护。zod 把「数据结构」变成**运行时可执行的对象**，一份定义同时提供两种能力： 

| 用途       | 用法                                                               |
| ---------- | ------------------------------------------------------------------ |
| 运行时校验 | `RequirementResultSchema.parse(data)`                              |
| 编译期类型 | `type RequirementResult = z.infer<typeof RequirementResultSchema>` |

### 7.2 把 schema 交给模型

```ts
// services/chat/src/llm/requirement.service.ts
@Injectable()
export class RequirementService {
  constructor(@Inject(CHAT_MODEL) private readonly model: ChatOpenAI) {}

  async extract(input: string): Promise<RequirementResult> {
    // 1) 组装模板并渲染出真实消息
    const prompt = ChatPromptTemplate.fromMessages([
      ["system", REQUIREMENT_SYSTEM_PROMPT],
      ["human", REQUIREMENT_USER_TEMPLATE],
    ]);
    const messages = await prompt.formatMessages({ input });

    // 2) 包一层「结构化输出」——它返回一个新的 Runnable，不修改原 model
    const structured = this.model.withStructuredOutput(
      RequirementResultSchema,
      {
        method: "functionCalling",
      },
    );

    // 3) 调用并返回「已解析的对象」（不是字符串）
    return structured.invoke(messages);
  }
}
```

`withStructuredOutput` 内部做两件事：

1. **请求侧**：把 zod 的 `RequirementResultSchema` 转成 JSON Schema，随请求发给模型，等于告诉它「你必须按这个格式产出」；
2. **响应侧**：拿回模型输出后，再用**同一份 schema** 解析并校验，最终返回**已解析的对象**（`RequirementResult`），而不是一段待解析的字符串。

一份 schema 同时承担「约束模型怎么答」和「校验模型答得对不对」两个职责——这正是它比「让模型输出 JSON 再手写 `JSON.parse`」更可靠的原因。

**为什么不能让** **`model`** **的注入类型写成** **`ChatModel`（那个 Pick）？**
因为 `withStructuredOutput` 定义在 `BaseChatModel` 上，不在 `Pick<ChatOpenAI, 'invoke' | 'batch' | 'stream'>` 里。DI token 仍然用 `CHAT_MODEL`（运行时本来就是同一个 `ChatOpenAI` 实例），只是类型注解给全。

### 7.3 最大的一个坑：必须显式 `method: 'functionCalling'`

不传 `method` 时，LangChain 会用一个**以 GPT 命名习惯为前提的启发式规则**来猜模型能力：

```js
// @langchain/openai/dist/utils/output.js
const hasSupportForJsonSchema =
  !model.startsWith("gpt-3") &&
  !model.startsWith("gpt-4-") &&
  model !== "gpt-4";
if (hasSupportForJsonSchema && !method) return "jsonSchema"; // ← 误判发生在这里
```

`deepseek-chat` 不以 `gpt-` 开头 → 被当作「支持 `json_schema`」→ 发出：

```
response_format: { type: "json_schema", ... }
```

而 DeepSeek 的兼容接口**只支持** **`json_object`**，于是返回 400，前端看到 500：

```
BadRequestError: 400 This response_format type is unavailable now
```

**结论**：对接 OpenAI 兼容的第三方服务时，凡是涉及「结构化输出」，都显式指定方法。这里选 `functionCalling`（走 function calling 路径，DeepSeek 支持）；`jsonMode` 也可用，但它要求提示词里出现 "json" 字样，稳定性略差。

---

## 8. 能力层之三：工具调用（Tool Calling）

### 8.1 核心认知

> **模型只决定「调哪个工具、传什么参数」，它自己不执行任何代码。**
> 真正的执行发生在我们的服务端。

所以工具的定义包含两部分：**给模型看的元信息** + **我们自己的实现**。

```ts
// services/chat/src/llm/tools/basic.tools.ts
import { tool } from "@langchain/core/tools";
import { z } from "zod";

export const checkConstraintValidityTool = tool(
  // ① 我们自己实现：入参已经过 schema 校验，可直接使用
  async ({ constraint }) => {
    const text = constraint.trim();
    const matched = CONSTRAINT_RULES.find((rule) => rule.pattern.test(text));
    // 返回值会被包成 ToolMessage 回填给模型，所以统一序列化成字符串
    return JSON.stringify({ constraint: text, valid: !!matched /* ... */ });
  },
  // ② 给模型看的元信息
  {
    name: "check_constraint_validity",
    description:
      "校验一条需求约束是否合法……需要判断某条约束能否被系统接受时调用。",
    schema: z.object({
      constraint: z.string().describe("待校验的单条约束文本"),
    }),
  },
);

export const lookupEntityDefinitionTool = tool(/* 结构与上面完全对称 */);

export const basicTools = [
  checkConstraintValidityTool,
  lookupEntityDefinitionTool,
];
```

要点：

- **第一个参数是「执行体」，第二个参数是「说明书」**。执行体的入参已过 schema 校验，可直接使用；说明书的 `name` 会被模型在 `tool_calls` 里原样回传（所以后续分发靠它），`description` 决定模型「什么时候想起这个工具」，`schema` 决定它能填哪些参数。
- **`description` 就是提示词**。工具不会「自动被正确使用」：描述里写清「需要判断某条约束能否被系统接受时调用」，模型才会在合适时机选中它。
- **`.describe()` 会进入 JSON Schema**。字段级说明（如 `待校验的单条约束文本`）随 schema 一起发给模型，是低成本提升参数准确率的手段。
- **返回值统一序列化为字符串**。工具结果最终会被包成 `ToolMessage` 回填给模型，结构稳定的字符串比复杂对象更好消费。
- **要区分「纯计算工具」与「有副作用工具」**。`basic.tools.ts` 只做本地查表，安全；`business.tools.ts` 会真实读写磁盘，必须自己兜住安全边界（见第 14 章）。

### 8.2 两个层次：`tool-bind`（只决策）和 `tool-loop`（完整循环）

**`tool-bind`：只绑定，不执行。** 用来观察模型的决策。

```ts
async toolBind(input: string) {
  // 把工具定义挂到这次请求上，返回一个「绑定了工具的模型」新 Runnable
  // 注意：它不修改 this.model，也不会执行任何工具
  const model = this.model.bindTools(basicTools);
  const response = await model.invoke(this.toolMessages(input));

  // tool_calls 是模型给出的「调用意图」列表，原样透出
  return (response.tool_calls ?? []).map((call) => ({
    id: call.id, name: call.name, args: call.args,
  }));
}
```

实测输出（输入「用户注册时必须绑定手机号，密码至少8位」）：

```json
[
  {
    "name": "check_constraint_validity",
    "args": { "constraint": "用户注册时必须绑定手机号" }
  },
  {
    "name": "check_constraint_validity",
    "args": { "constraint": "密码至少8位" }
  },
  { "name": "lookup_entity_definition", "args": { "entity": "手机号" } },
  { "name": "lookup_entity_definition", "args": { "entity": "密码" } }
]
```

**`tool-loop`：完整循环**（ReAct 风格）。

```ts
async toolLoop(input: string) {
  const model = this.model.bindTools(basicTools);
  const messages: BaseMessage[] = this.toolMessages(input);
  const executed: Array<{ name: string; args: unknown; output: string }> = [];

  for (let step = 1; step <= MAX_TOOL_STEPS; step++) {
    const response = await model.invoke(messages);
    messages.push(response);                    // ① 模型回复必须入栈

    const toolCalls = response.tool_calls ?? [];
    if (toolCalls.length === 0) {               // ② 不再要求调用工具 = 给出最终答案
      return { answer: messageText(response), steps: step, executed };
    }

    for (const call of toolCalls) {
      const output = await runBasicTool(call.name, call.args);  // ③ 真正执行
      messages.push(new ToolMessage({                           // ④ 结果回填
        content: output,
        tool_call_id: call.id ?? call.name,   // ← 必须与对应 tool_call 一致
        name: call.name,
      }));
      executed.push({ name: call.name, args: call.args, output });
    }
  }
  throw new ConflictException(`工具调用步数超过上限 ${MAX_TOOL_STEPS}`);
}
```

循环的每一步在干什么：

```
messages: [system, human]
   │  invoke
   ▼
AIMessage(tool_calls=[...])  ──push──▶  messages
   │  逐个执行工具，push ToolMessage(tool_call_id=对应 id)
   ▼
messages: [system, human, AI(tool_calls), Tool(结果), ...]
   │  再次 invoke（这次模型能看到真实结果了）
   ▼
AIMessage(content="最终答案", tool_calls=[])  →  返回
```

**两个关键细节**：

1. **AIMessage 必须入栈**。模型这一轮回复里带着 `tool_calls`，它是后续 `ToolMessage` 建立「一对一对应关系」的依据；不 push 的话，下一轮模型既不知道「我刚才请求过什么」，消息序列也因为缺少 assistant 消息而不合法。
2. **`tool_call_id` 必须与对应的 `tool_call` 一致**。一次请求里模型可能同时要求调多个工具，回填时靠 `tool_call_id` 把「哪条结果对应哪个请求」绑定起来。代码里用 `call.id ?? call.name` 兜底，是因为个别兼容接口可能不给 id。

### 8.3 `runBasicTool`：为什么需要这个统一入口？

```ts
export async function runBasicTool(
  name: string,
  args: Record<string, unknown>,
): Promise<string> {
  switch (name) {
    case checkConstraintValidityTool.name:
      return checkConstraintValidityTool.invoke(args as { constraint: string });
    case lookupEntityDefinitionTool.name:
      return lookupEntityDefinitionTool.invoke(args as { entity: string });
    default:
      // 模型偶尔会「幻觉」出不存在的工具名，兜底返回错误而不是抛异常，
      // 让错误作为工具结果回填，模型有机会自我纠正
      return JSON.stringify({ error: `未找到工具：${name}` });
  }
}
```

两个理由：

1. **类型问题**：`basicTools` 是多个不同泛型参数的 `DynamicStructuredTool` 组成的**联合类型**，在联合类型上直接 `.invoke()`，两套函数签名不兼容，编译期就报错。改用 `switch` 按名字分发可以绕开。
2. **可读性与可维护性**：`switch` 把「哪些工具可被调用」列成显式清单，新增工具时必须加一个分支，不会出现「注册了工具却忘了写执行逻辑」的静默遗漏。

### 8.4 顺便看一眼 `toolMessages`

```ts
private toolMessages(input: string): BaseMessage[] {
  return [
    new SystemMessage('你是一名需求结构化抽取助手，可以调用工具校验约束与查询实体定义'),
    new HumanMessage(input),
  ];
}
```

`bindTools` 只是告诉模型「有哪些能力可用」，**用不用还靠提示词引导**。如果 system 里不提「可以调用工具」，模型很可能直接凭常识作答，`tool-bind` 就会返回空数组。

---

## 9. 全栈闭环：接口 + 页面

### 9.1 后端接口

```ts
// services/chat/src/app.controller.ts
@Controller() // 无前缀，直接挂在根路径
export class AppController {
  constructor(
    private readonly appService: AppService,
    private readonly requirementService: RequirementService, // 由 LlmModule 导出后注入
  ) {}

  @Post("requirement/extract")
  async extractRequirement(@Body() body: { input: string }) {
    return this.requirementService.extract(body.input);
  }
}
```

控制器只做「取参数 → 调 service → 返回」，业务逻辑全在 service 里。这样 service 可以被任意模块复用，也方便 mock 测试。

跨域：前端在 3002、后端在 4001，属于跨源，所以 `main.ts` 里开了 CORS：

```ts
app.enableCors({ origin: process.env.CORS_ORIGIN || "http://localhost:3002" });
```

### 9.2 前端页面

```tsx
// clients/chat-web/src/app/page.tsx
"use client"; // 用了 useState / onClick，必须声明为客户端组件

const DEFAULT_INPUT = "用户注册时必须绑定手机号，密码至少8位";

export default function Home() {
  const [input, setInput] = useState(DEFAULT_INPUT);
  const [result, setResult] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  async function submit() {
    setLoading(true);
    try {
      const response = await fetch(
        `${process.env.NEXT_PUBLIC_API_BASE_URL}/requirement/extract`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ input }),
        },
      );
      const data = await response.json();

      // fetch 只在网络层失败时 reject，HTTP 4xx/5xx 依然会走到这里，
      // 所以要自己判断 response.ok
      if (!response.ok) {
        throw new Error(data?.message ?? `请求失败（HTTP ${response.status}）`);
      }
      setResult(JSON.stringify(data, null, 2));
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setLoading(false);
    }
  }

  return (
    <main
      style={{ padding: 24, display: "flex", flexDirection: "column", gap: 12 }}
    >
      <h1>{APP_NAME} · 需求结构化抽取</h1>

      <textarea
        value={input}
        onChange={(event) => setInput(event.target.value)}
        rows={6}
      />

      <button onClick={submit} disabled={loading}>
        {loading ? "抽取中…" : "提交"}
      </button>

      {error ? <p style={{ color: "crimson" }}>{error}</p> : null}

      {/* 用 pre 展示原始 JSON，保留缩进 */}
      <pre>{result}</pre>
    </main>
  );
}
```

几个细节值得注意：

1. **`"use client"` 是必须的**：用了 `useState` 与事件处理，属于「只能在浏览器运行」的交互逻辑，必须显式声明客户端组件边界。
2. **`fetch` 不会因 4xx/5xx 而 reject**：只有网络层失败才 reject，所以必须自己检查 `response.ok`，并把后端返回的 `message` 透出给用户。
3. **`NEXT_PUBLIC_` 前缀**：只有带该前缀的变量会被内联进浏览器 bundle，因此它只能放公开信息，绝不能放密钥。

> 注意：上面这个是**最初的最小版本**。随着认证、会话持久化等能力落地，前端已经扩展成「多页面应用（首页 / 登录 / 会话 / 需求抽取）+ 统一 API 客户端 + 全局鉴权 Context」，详见第 18 章。这里的代码块保留下来，是为了展示「从最小闭环长大」的演进过程。

后端地址由 `next.config.ts` 兜底，不需要手写 `.env`：

```ts
// clients/chat-web/next.config.ts
env: {
  NEXT_PUBLIC_API_BASE_URL: process.env.NEXT_PUBLIC_API_BASE_URL || "http://localhost:4001",
},
```

> `NEXT_PUBLIC_` 前缀的变量会被**内联进浏览器端的 bundle**，所以它只能放公开信息，绝不能放密钥。

---

## 10. 测试策略：绝不调用真实模型

自动化测试必须离线、确定性。做法是用「假模型」替换 `ChatOpenAI`：

```ts
// services/chat/test/requirement.spec.ts
it("渲染需求提示词，并以 functionCalling 方式请求结构化输出", async () => {
  const expected: RequirementResult = {
    requirements: [
      {
        action: "用户注册",
        constraints: ["必须绑定手机号"],
        entities: ["手机号"],
      },
    ],
  };

  // 假 Runnable：invoke 直接返回构造好的结果
  const invoke = vi.fn().mockResolvedValue(expected);
  // 假模型：只需要 service 真正用到的那一个方法
  const withStructuredOutput = vi.fn().mockReturnValue({ invoke });
  const model = { withStructuredOutput } as unknown as ChatOpenAI;

  const service = new RequirementService(model);
  await expect(service.extract(input)).resolves.toEqual(expected);

  // 断言一：必须显式 functionCalling（否则 DeepSeek 会 400）
  expect(withStructuredOutput).toHaveBeenCalledWith(RequirementResultSchema, {
    method: "functionCalling",
  });

  // 断言二：提示词被正确渲染成 system + human 两条消息
  const messages = invoke.mock.calls[0][0];
  expect(messages[0].content).toBe(REQUIREMENT_SYSTEM_PROMPT);
  expect(messages[1].content).toBe(
    REQUIREMENT_USER_TEMPLATE.replace("{input}", input),
  );
});
```

**这种「只 mock 用到的那一个方法」的写法能成立，是因为**：

> 真实模型调用只放在**手工验证**环节（curl / 浏览器），不放进 CI。

## 11. 认证层：注册 / 登录 / JWT 守护

到目前为止所有接口都是「谁都能调」。一旦引入「会话归属于某个用户」，就必须回答两个问题：**你是谁（认证）** 和 **你能不能操作它（授权）**。本章只解决前者，授权在第 12 章由服务层承担。

### 11.1 密码怎么存：scrypt + 每用户随机盐

```ts
// services/chat/src/user/user.service.ts
async function hashPassword(password: string): Promise<string> {
  // 每个用户独立随机盐：即使两人密码相同，落库的哈希也完全不同
  const salt = randomBytes(16).toString("hex");
  const derived = (await scryptAsync(password, salt, 64)) as Buffer;
  return `${salt}:${derived.toString("hex")}`; // 存储格式 "salt:derivedKey"
}
```

校验时用同一把盐重新派生再比较：

```ts
async function verifyPassword(
  password: string,
  stored: string,
): Promise<boolean> {
  const [salt, hash] = stored.split(":");
  const expected = Buffer.from(hash, "hex");
  const derived = (await scryptAsync(password, salt, 64)) as Buffer;
  if (expected.length !== derived.length) return false;
  // 用 timingSafeEqual 而不是 ===，防止时序攻击
  return timingSafeEqual(expected, derived);
}
```

三个要点：

- **为什么用 scrypt 而不是 bcrypt**：scrypt 是「内存硬」的密钥派生函数，抗 GPU 暴力破解强；且它是 `node:crypto` 内置的，**零新增依赖**，也避开了 bcrypt 在 Windows 上编译原生模块的麻烦。
- **盐必须和哈希一起存**：下次校验要用同一把盐重算。盐本身不保密，作用是让相同密码产生不同哈希（防彩虹表）。
- **为什么用 `timingSafeEqual`**：普通 `===` 在第一个不同字节就返回，攻击者能靠测量响应时间逐字节猜哈希（时序攻击）；`timingSafeEqual` 的执行时间与内容无关。

还有一条铁律：**永远不要把整行 user 返回给客户端**。`toPublicUser()` 会剥掉 `passwordHash`，只暴露 `{ id, username, createdAt }`。

### 11.2 签发 Token

```ts
// services/chat/src/auth/auth.controller.ts
private async issueToken(user: PublicUser) {
  const accessToken = await this.jwtService.signAsync({ userId: user.id });
  return { accessToken, user };
}
```

- **payload 只放 `userId`**：JWT 一旦签发就无法撤回，把 username 这类可变资料写进去只会让数据过期；需要时用 `userId` 现查即可。
- **注册直接返回 token**：省去「注册完再登录一次」的多余步骤，注册即登录。
- **`/api/auth/me`**：用 token 换回自己的信息，同时也是「token 是否还有效」的探针。

### 11.3 校验 Token：JwtAuthGuard

```ts
const token = extractBearerToken(request.headers.authorization);
// 没带 token：先看是否开启了开发期免登录，否则 401
if (!token) {
  /* dev bypass 或 throw Unauthorized */
}

// 带了 token：验签 + 检查过期，失败统一 401
const payload = await this.jwtService.verifyAsync<JwtPayload>(token);
const userId = payload.userId ?? payload.sub; // 兼容两种约定
request.user = { userId };
```

- **Bearer 解析用正则**：HTTP 里 scheme 大小写不敏感（`Bearer` / `bearer` 都合法），且头值可能有多个空格，正则比手写 split 更稳。
- **同时兼容 `userId` 与 `sub`**：`sub` 是 JWT 规范里的「主体」声明，很多签发方习惯用它；两种都接受，就能同时对接标准 JWT 与内部自签 JWT。
- **用 Guard 而不是中间件**：Guard 能拿到 DI 容器（这里需要 `JwtService`）与执行上下文（知道要调用哪个 handler），是 Nest 做认证/授权的标准位置。

### 11.4 `@CurrentUser()`：一个参数装饰器

```ts
@Get()
async list(@CurrentUser() userId: string) { ... }
```

若每个 handler 都写 `@Req() req` 再 `req.user.userId`，会重复样板代码，还要反复处理 `user?` 的可选类型。装饰器把取值收敛到一处，**并且在取不到时直接抛 401**——宁可拒绝请求，也不要用空 userId 去查全部数据。前置条件是必须搭配 `JwtAuthGuard`（守卫负责填 `request.user`）。

### 11.5 开发期免登录（Dev Auth Bypass）

```ts
// services/chat/src/auth/dev-auth.ts
export function isDevAuthBypassEnabled(): boolean {
  return (
    process.env.NODE_ENV !== "production" &&
    process.env.AUTH_DEV_BYPASS === "true"
  );
}
```

**双重条件、缺一不可**：生产环境永远不生效（即使有人误把开关提交进部署配置）；必须显式打开，不给「默认就是开的」留余地。而且它只在**请求没带 token** 时生效——带了 token 依然走正常验签，所以调试多用户场景时仍能精确模拟不同用户。启动时还会打印醒目告警，避免它被误带进生产却无人察觉。

### 11.6 一个易踩的坑：JWT_SECRET 要用 `registerAsync`

```ts
JwtModule.registerAsync({
  useFactory: () => {
    const secret = process.env.JWT_SECRET;
    if (!secret) throw new Error("JWT_SECRET is required");
    return { secret, signOptions: { expiresIn: (process.env.JWT_EXPIRES_IN ?? "7d") as ... } };
  },
}),
```

**原因和第 2.3 节完全一样**：`app.module.ts` 的依赖图在 `dotenv` 加载之前就被求值，若在 `register({ secret: process.env.JWT_SECRET })` 里直接读会拿到 `undefined`。`registerAsync` 把读取推迟到容器实例化 provider 时，此时 env 已就绪，还能顺手 fail fast。

> 顺带一个 DI 细节：`AuthModule` 必须同时 `exports: [JwtAuthGuard, JwtModule, UserModule]`。因为 `@UseGuards(JwtAuthGuard)` 传入的是类引用，Nest 会在**声明该 Controller 的模块**上下文里实例化它——只导出 Guard 而不导出它依赖的 `JwtService` / `UserService`，启动时会报 `Nest can't resolve dependencies of the JwtAuthGuard (?)`。

---

## 12. 会话持久化：把对话历史落进 PostgreSQL

第 13 章的「记忆」用进程内存；而**产品功能**需要历史在重启、换实例后依然存在——这就轮到数据库。本章覆盖 Prisma 建模、模块暴露、消息读写，以及如何把它接进 LangChain。

### 12.1 数据模型（schema.prisma）

```prisma
model User {
  id           String   @id @default(uuid())
  username     String   @unique
  passwordHash String
  createdAt    DateTime @default(now())
  @@map("users")
}

model Conversation {
  id        String   @id @default(uuid())
  userId    String   // ← 注意：不加外键
  title     String
  createdAt DateTime @default(now())
  updatedAt DateTime @updatedAt
  messages  Message[]
  @@map("conversations")
}

model Message {
  id             String       @id @default(uuid())
  conversationId String
  role           MessageRole  // USER | ASSISTANT
  content        String
  metadata       Json?
  createdAt      DateTime     @default(now())
  conversation   Conversation @relation(fields: [conversationId], references: [id], onDelete: Cascade)
  @@index([conversationId])
  @@map("messages")
}
```

三个刻意的设计取舍：

- **`Conversation.userId` 不加外键**：会话不依赖用户表的生命周期（删用户不会连带清空历史），将来接入外部 SSO 也无需改表；归属校验由应用层完成。
- **`Message.conversationId` 加外键 + `onDelete: Cascade`**：删除会话时由数据库自动清理消息，比在应用层写两条 delete 更可靠，不会留下孤儿数据。
- **`@@index([conversationId])`**：高频查询是「按会话拉消息」，给外键建索引。

### 12.2 PrismaModule 用 `@Global()`

```ts
@Global()
@Module({ providers: [PrismaService], exports: [PrismaService] })
export class PrismaModule {}
```

数据库几乎是每个业务模块的基础依赖，标为全局后其它模块无需重复 `imports`，注入 `PrismaService` 即可。**注意全局模块也只自动暴露被 `exports` 的 provider**，不写 exports 依然拿不到。

### 12.3 MessageService：LangChain 消息 ↔ 数据库行

写入消息时，插入 `messages` 行**和**刷新会话的 `updatedAt` 必须一起成功：

```ts
const [message] = await this.prisma.$transaction([
  this.prisma.message.create({
    data: { conversationId, role, content, metadata },
  }),
  // Conversation.updatedAt 上的 @updatedAt 只在「会话行本身被更新」时生效，
  // 插入子表消息不触发它，所以这里显式 touch 一次
  this.prisma.conversation.update({
    where: { id: conversationId },
    data: { updatedAt: new Date() },
  }),
]);
```

- **为什么用事务**：若只成功一半，会话列表（按 `updatedAt` 倒序）就会与实际消息不同步。用批量数组形式的 `$transaction([...])` 一次提交，性能也更好。
- **排序技巧**：会话列表 `orderBy: { updatedAt: "desc" }`，发过消息的会话自动上浮，不需要额外的聚合查询。

读取历史时，`limit` 的语义要小心：

```ts
// 要的是「最近 N 条」，但返回必须按正序（时间流向不能乱）。
// 直接正序 + take 会拿到最旧的 N 条，语义完全相反；
// 所以先 desc + take 锁定最近 N 条，再 reverse 回正序。
```

### 12.4 DbChatMessageHistory：把数据库接进 LangChain

```ts
export class DbChatMessageHistory extends BaseListChatMessageHistory {
  lc_namespace = ["autix", "chat", "message", "db_chat_history"];

  constructor(
    private readonly messageService: MessageService,
    private readonly conversationId: string,
  ) {
    super();
  }

  async getMessages(): Promise<BaseMessage[]> {
    return this.messageService.getHistoryAsLangChainMessages(
      this.conversationId,
    );
  }
  async addMessage(message: BaseMessage): Promise<void> {
    await this.messageService.addMessage(
      this.conversationId,
      toDbRole(message),
      messageText(message),
      toMetadata(message),
    );
  }
  async clear(): Promise<void> {
    await this.messageService.clearHistory(this.conversationId);
  }
}
```

- **为什么继承 `BaseListChatMessageHistory`**：LangChain 的记忆组件都面向这个抽象基类编程，只要实现 `getMessages / addMessage / clear` 三个方法，就能直接塞给 `RunnableWithMessageHistory` 之类的组件。
- **它替代的是 `InMemoryChatMessageHistory`**：后者历史存在数组里，重启即丢、无法跨实例；本类把同一份数据落到 `messages` 表，天然持久化。
- **「历史对象」是一次请求的视图**：`getMessageHistory: (sessionId) => new DbChatMessageHistory(...)` 按需现场构造，实例只持有 `conversationId` 这个坐标，真实数据永远从库里读，因此不存在缓存过期与多实例不一致。
- **角色映射只认 human/ai**：数据库只有 USER/ASSISTANT 两个枚举，遇到 system/tool 直接抛错，而不是硬塞进某个角色——静默错标会让历史语义失真。
- **只落 `response_metadata`**：token 用量、finish_reason、模型名都在这里，是「以后排查成本/效果」的关键线索；`lc_kwargs` 之类的框架内部字段存了既无意义又会让 JSONB 迅速膨胀。

### 12.5 一轮对话的完整链路

```ts
@Controller("api/conversations")
@UseGuards(JwtAuthGuard) // ← 类级守卫，对该类所有 handler 生效
export class ConversationController {
  @Post(":id/chat")
  async chat(@CurrentUser() userId, @Param("id") conversationId, @Body() body) {
    await this.conversationService.findById(conversationId, userId); // 1) 归属校验
    const history = new DbChatMessageHistory(
      this.messageService,
      conversationId,
    );
    await history.addUserMessage(input); // 2) 用户消息落库
    const messages = await history.getMessages(); // 3) 读回完整历史
    const response = await this.model.invoke([
      // 4) 调模型
      new SystemMessage(SYSTEM_PROMPT),
      ...messages,
    ]);
    await history.addMessage(response); // 5) 助手回复落库
    return { conversationId, reply: messageText(response.content) };
  }
}
```

- 守卫写在类上：Nest 的 Guard 作用域「就近覆盖」，写在类上即对该类所有 handler 生效，新增接口也不会忘了加认证。
- **系统指令不落库**：它是每次请求重新拼装的「恒定前缀」，一旦持久化就会每轮追加一条，历史无限膨胀且模型看到多份重复指令。
- **归属校验收敛在 `ConversationService.findById`**：会话不存在给 404、属于别人给 403，语义分开，便于排查。
- **`userId` 一律来自 token 而非查询参数**：客户端无法通过改参数读到别人的会话列表。

---

## 13. 记忆：用 LangGraph 的持久化替代内存历史

### 13.1 什么是「记忆」

LLM 是无状态的：每次 `invoke` 都是「一锤子买卖」，它不记得上一轮。所谓记忆，本质是**我们自己**把历史消息重新拼进上下文，再把新回复写回历史，从而在应用层模拟出连续对话。

### 13.2 为什么用 StateGraph + checkpointer

`RunnableWithMessageHistory` 已被官方标记 `@deprecated`（"Use LangGraph's built-in persistence instead."）。替代方案是 LangGraph 的**状态图 + checkpointer**：

```ts
const graph = new StateGraph(MessagesAnnotation)
  .addNode("assistant", assistant)
  .addEdge(START, "assistant")
  .compile({ checkpointer: new MemorySaver() });

await graph.invoke(
  { messages: [new HumanMessage(input)] },
  { configurable: { thread_id: sessionId } }, // ← 同一 thread_id = 同一段对话
);
```

`MemorySaver` 挂在图上后，图每执行一步都会自动把状态存成 checkpoint；`configurable.thread_id` 决定「读写哪个会话」。于是历史管理从「自己维护 `Map<sessionId, history>`」升级为「框架按 thread 自动读写状态」。

### 13.3 单节点图与 reducer：只返回新回复

```ts
const assistant = async (state: typeof MessagesAnnotation.State) => {
  const response = await model.invoke([
    new SystemMessage(SYSTEM_PROMPT),
    ...state.messages,
  ]);
  return { messages: [response] }; // ← 只返回「本条新回复」
};
```

**关键**：`MessagesAnnotation` 内置的 reducer 会把返回值**追加**到已有 messages 后面。若节点返回整段历史，历史就会被重复叠加（每轮翻倍），几轮后必然爆掉。

系统指令同样不写进状态（避免每轮追加导致膨胀），而是每次调用临时拼在第一段。

### 13.4 两个版本：full 与 trimmed（token 裁剪）

两个图共享**同一个** checkpointer，因此看到的是同一段历史；区别只在「发给模型前是否裁剪」：

```ts
const trimmer = trimMessages({
  maxTokens: 2000,
  strategy: "last", // 丢最早的，保最新
  tokenCounter: approximateTokenCount,
  startOn: "human", // 裁剪后以 human 开头，避免出现 system 后紧跟 ai 的非法序列
});
```

- **裁剪只影响「发给模型的那一份」，不影响存储**：历史是事实记录，裁剪是本次请求的上下文预算。全量历史仍在 checkpoint 里，`getHistory()` 能取到完整记录。
- **为什么不用 `model.getNumTokens` 当计数器**：它会拿模型名去查 tiktoken 编码表，而 `deepseek-chat` 不在表里，会每次抛错再退回近似计数（刷警告且不稳定）。本项目显式传本地估算：**CJK 字符约 1 字符 = 1 token，其余约 4 字符 = 1 token**——中文场景若沿用「字符数 / 4」会严重低估。

### 13.5 读 / 写 / 清空

```ts
// 读：直接读最新 checkpoint，不触发模型调用
const snapshot = await this.trimmedGraph.getState({
  configurable: { thread_id: sessionId },
});

// 手动追加：人为制造一次状态更新（用于导入、人工修正等非模型产生的对话）
await this.fullGraph.updateState(
  { configurable: { thread_id: sessionId } },
  { messages: [new HumanMessage(human), new AIMessage(ai)] },
);

// 清空：删掉该 thread 的所有 checkpoint
await this.checkpointer.deleteThread(sessionId);
```

### 13.6 与第 12 章数据库版的区别

| 维度     | 第 12 章 `DbChatMessageHistory` | 第 13 章 `RunnableMemoryService` |
| -------- | ------------------------------- | -------------------------------- |
| 存储     | PostgreSQL（`messages` 表）     | 进程内存（`MemorySaver`）        |
| 生命周期 | 持久，重启/换实例都在           | 进程重启即丢                     |
| 隔离键   | `conversationId`                | `thread_id`（= sessionId）       |
| 归属     | 绑定登录用户                    | 裸 sessionId，无归属概念         |
| 适用     | 产品级多轮对话                  | 演示 / 无状态调试                |

两者**并存且互不影响**：`/api/conversations/*` 走数据库，`/api/memory/*` 走内存。生产环境要把内存版换掉，只需换成数据库版 checkpointer，接口一致。

---

## 14. 文件工具与沙箱：给模型真实的磁盘能力

### 14.1 有副作用的工具

`basic.tools.ts` 的工具只做本地查表，安全；`business.tools.ts` 的 `read_file / write_file` 会**真实读写磁盘**。模型给出的路径是不可信输入，任何一次越界写入都可能破坏项目文件，所以安全边界必须由我们自己兜住。

### 14.2 safePath：三步校验

```ts
function safePath(input: string): string {
  const root = workspaceRoot();
  const cleaned = input
    .trim()
    .replace(/^\.\//, "")
    .replace(/^workspace[/\\]/, "");

  if (!cleaned) throw new Error("路径不能为空");
  if (isAbsolute(cleaned)) throw new Error(`不允许使用绝对路径：${input}`); // ①

  const target = resolve(root, cleaned); // ② 归一化 .. / .
  const rel = relative(root, target); // ③ 反算相对位置
  if (
    rel === "" ||
    rel === ".." ||
    rel.startsWith(`..${sep}`) ||
    isAbsolute(rel)
  ) {
    throw new Error(`路径越出 workspace 沙箱：${input}`);
  }
  return target;
}
```

- ① **拒绝绝对路径**：否则 `resolve` 会直接丢弃 root，指向磁盘任意位置。
- ② **用 `resolve` 归一化**：`../../etc/passwd` 会被展开成真实落点，而不是停留在字面量。
- ③ **用 `relative` 判断越界**，而不是 `target.startsWith(root)`——后者会漏判：`/data/workspace-evil` 也以 `/data/workspace` 开头。

工具一还会对 `requirementId` 额外做字符白名单（`^[A-Za-z0-9._-]+$`），因为它是业务主键，不该包含 `/`、`..` 这类会改变路径语义的字符。

### 14.3 错误以「数据」返回，而不是抛异常

```ts
function errorResult(error: unknown): string {
  return JSON.stringify({
    error: error instanceof Error ? error.message : String(error),
  });
}
```

工具返回值会作为 `ToolMessage` 回填给模型。**以数据形式返回错误**，模型就能看到「文件不存在 / 路径越界」并自行纠正（换路径、换单号）——这正是工具闭环的价值。若直接抛异常，整个请求中断，模型失去纠错机会。

### 14.4 三个业务工具

| 工具                | 作用                                      | schema 关键点                |
| ------------------- | ----------------------------------------- | ---------------------------- |
| `query_requirement` | 读 `workspace/requirements/{id}.json`     | `requirementId` 白名单校验   |
| `read_file`         | 读 workspace 下任意文本文件（规范、标准） | 路径经 `safePath`            |
| `write_file`        | 写文件，`mkdir -p` 自动建父目录           | 一步产出报告，少一次工具调用 |

### 14.5 FilesystemService：工具闭环业务化

骨架与第 8 章的 `tool-loop` 完全一致（调模型 → 执行工具 → 回填 `ToolMessage` → 再调模型），但换到了真实业务上：

```ts
const result: FilesystemChatResult = { answer, steps, executed };
// executed: [{ name, args, output }] —— 本轮实际执行过的工具，用于可观测与调试
```

`MAX_TOOL_STEPS = 6` 是兜底：模型可能陷入「反复调用同一工具」的循环（比如一直查不到单号却不断重试），上限避免持续烧 token。

### 14.6 又一个 env 时机的坑：`workspaceRoot()` 延迟读取

```ts
function workspaceRoot(): string {
  return resolve(process.env.WORKSPACE_DIR ?? "workspace");
}
```

**为什么不写成模块级常量**：模块被 `import` 时 `dotenv` 还没加载完，顶层读 `WORKSPACE_DIR` 会拿到 `undefined`。改成「调用时再读」——工具执行发生在某个请求里，那时环境变量早已就绪。这与第 2.3 / 11.6 节是同一个根源。

---

## 15. 向量检索：本地嵌入 + 内存向量库

### 15.1 RAG 要解决什么

「语义检索」：用户问「怎么保证账号安全」，即使文档里写的是「密码需满足复杂度」，也能被找出来——靠的是把文本转向量后比较**语义相似度**，而不是关键词匹配。

### 15.2 EmbeddingService：面向接口编程

```ts
@Injectable()
export class EmbeddingService extends Embeddings {
  async embedDocuments(documents: string[]): Promise<number[][]> { ... }
  async embedQuery(document: string): Promise<number[]> { ... }
}
```

- **为什么继承 LangChain 的 `Embeddings` 抽象类**：生态里所有「需要嵌入的地方」（向量库、Retriever、各种 Index）都只认这个接口。只要实现 `embedDocuments / embedQuery`，本地模型就能无缝塞进 `MemoryVectorStore`——上层不关心向量是 OpenAI 算的还是本地 onnx 算的。
- **模型选择**：`Xenova/paraphrase-multilingual-MiniLM-L12-v2`。`multilingual` 支持中文（需求文本多是中文），MiniLM-L12 体积小、推理快，`paraphrase` 面向句相似度训练，正好对应检索场景。输出维度 **384**。
- **数据流向**：文本 → tokenizer（分词成 id）→ onnx 前向推理 → 逐 token 向量 → `pooling: 'mean'` 池化成句向量 → `normalize: true` 归一化 → `number[]`。归一化后「余弦相似度」就等于「点积」，算起来更快更稳。
- **下载源可配**：默认 HuggingFace 在国内常超时，改用镜像 `hf-mirror.com`，并用 `HF_ENDPOINT` 环境变量优先——下载源属于环境配置而非业务逻辑。

**懒加载缓存为什么要存 Promise 而不是实例**：

```ts
this.extractorPromise ??= this.loadExtractor().catch((error) => {
  this.extractorPromise = undefined; // ← 失败必须清空缓存
  throw error;
});
```

若先判断 `if (!this.extractor)` 再 await，两个并发请求会同时通过判断、各自加载一遍模型。缓存 Promise 后第二个调用直接复用「同一个加载过程」。而**失败后必须清空缓存**，否则这个已 rejected 的 Promise 会被后续所有请求复用，等于把一次瞬时故障变成永久故障，只能重启进程恢复。

### 15.3 一个 DI 的坑：`EmbeddingsParams` 被擦除成 `Object`

```ts
constructor() {   // ← 刻意写成无参，而不是 constructor(params: EmbeddingsParams = {})
  super({});
}
```

NestJS 靠编译后留在类上的 `design:paramtypes` 元数据决定注入什么。`EmbeddingsParams` 是**接口（纯类型）**，运行时不存在，TS 只能擦除成 `Object`，元数据变成 `[Object]`，Nest 便误以为「需要注入一个叫 Object 的依赖」，启动时报 `UnknownDependenciesException`。写成无参后 paramtypes 为空，Nest 不再解析。

### 15.4 VectorStoreService：MemoryVectorStore

```ts
const store = new MemoryVectorStore(this.embeddings);
await store.addDocuments(
  SEED_DOCUMENTS.map(
    (s) =>
      new Document({ pageContent: s.content, metadata: { source: s.source } }),
  ),
);

const results = await store.similaritySearchWithScore(query, k);
// → [{ content, metadata, score }]
```

- **预置三条种子文档**：空库时 `search` 永远返回空，无法直观感受排序；预置「需求规范 / 验收标准 / 约束说明」三条，随便查一个词都能看到「哪条更相近、分数多少」。
- **`source` 放进 metadata**：检索结果要能回溯「出自哪份材料」，这是 RAG 落地的必要信息（答案可溯源）。
- **`similaritySearchWithScore`** 比 `similaritySearch` 多带回相似度分数，便于观察排序是否合理。
- **`addTexts` 是追加语义**：`MemoryVectorStore` 不会覆盖，同一进程内多次 `/store` 库会持续变大（符合向量库的一般行为）。
- **懒加载缓存同样缓存 Promise 并在失败时清空**，理由同 15.2。

### 15.5 它与 PostgreSQL / pgvector 的关系

`schema.prisma` 里已经定义了 `Document` / `DocumentChunk`，其中 `embedding` 用 `Unsupported("vector")` 声明（Prisma 目前无法原生表达 pgvector 类型，读写要走 `$queryRaw`）。第 15 章的内存向量库用于「embed / store / search」三步演示，重启即丢；生产环境替换为 pgvector 或外部向量库时，`addDocuments / similaritySearch` 接口一致，上层几乎不用改。

> **仓库里还有一套完整的 pgvector 文档管线**（`document/` 模块）：上传（内存存储 + MIME 白名单 + 10MB 限制）→ 按类型解析（PDF / DOCX / TXT）→ 分块 → 批量嵌入 → 写入 `document_chunks.embedding` → 按 `userId` 隔离的相似度检索。`AdvancedAnalysisService` 在每轮分析前调用 `SearchService.similaritySearch(input, userId, 3)`，把命中的片段作为「参考文档」注入多 Agent 输入。接口列表见附录 B。

### 15.6 三步接口的意义

`/api/embedding/embed`、`/store`、`/search` 刻意拆成三步而不是一个大接口，是为了让每一步都可见、可验证：先确认「模型可用、维度是 384」，再入库，最后观察相似度排序。

> **UTF-8 校验彩蛋**：`EmbeddingController.assertUtf8Body()` 会递归扫描请求体里的替换字符 `U+FFFD`（�）。因为 HTTP JSON 必须是 UTF-8，若客户端（尤其 Windows 控制台默认 GBK）按 GBK 编码发中文，服务端按 UTF-8 解析会产生**不可逆**的替换字符，坏文本会静默入库、事后无法还原。宁可在入口 400，也不让脏数据进库。

---

## 16. 多 Agent 固定编排

### 16.1 什么是「子 Agent」

本项目里一个子 Agent = 一条**同构的 LCEL 链**：`prompt → model → StringOutputParser`。

```ts
export function createExtractAgent(model: ChatOpenAI) {
  return extractPrompt.pipe(model).pipe(new StringOutputParser());
}
```

**为什么统一用 `StringOutputParser` 而不是 `withStructuredOutput`**：本场景刻意演示「提示词约束 JSON + 手工解析」这条更通用的路线——它不依赖模型的 function calling 能力，任何 OpenAI 兼容模型都能跑；代价是解析责任在我们自己身上，所以编排层必须对输出做兜底校验（见 16.4）。

五个 Agent 一次构建完成，共享同一个模型实例，各自持有独立的提示词与解析器：

```ts
export function createSubAgents(model: ChatOpenAI) {
  return { extractAgent, clarifyAgent, analysisAgent, riskAgent, summaryAgent };
}
export type SubAgents = ReturnType<typeof createSubAgents>; // 类型自动跟随实现
```

### 16.2 五个 Agent 的职责

| Agent      | 职责                                                                        | 产物          |
| ---------- | --------------------------------------------------------------------------- | ------------- |
| `extract`  | 自然语言 → 结构化字段（goal/actors/actions/constraints/entities/scenarios） | JSON          |
| `clarify`  | 判断信息是否足以进入分析，不足则产出澄清问题                                | JSON（闸门）  |
| `analysis` | 功能分解、用户故事、验收标准、依赖、建议                                    | JSON          |
| `risk`     | 风险识别与评估（概率/影响/等级/应对）                                       | JSON          |
| `summary`  | 汇总前面所有产物                                                            | Markdown 报告 |

提示词集中放在 `prompts/requirement.prompts.ts`。注意 **JSON 示例里的花括号要写成 `{{ }}`**（原因见第 6 章第 2 个坑）。

### 16.3 编排形状：固定编排（fixed）

```ts
export const ORCHESTRATOR_MODE = "fixed";
```

```
抽取 → 澄清判断 ──(需要澄清)──▶ 终止，回抛问题
                └─(不需要)──▶ 并行(分析 ‖ 风控) → 汇总
```

**固定编排**指「流程由代码写死」，而不是让模型决定下一步找谁：好处是路径可预测、可观测、可测试；代价是灵活性差（无法按需求类型跳步）。对照场景是「动态编排」——下一步调用哪个 Agent 交给模型路由。

### 16.4 编排层的工程细节

**① 用 `runStep` 统一记录耗时，且 `usedAgents` 在 await 之前 push**：

```ts
private async runStep(agent, steps, usedAgents, task) {
  usedAgents.push(agent); // ← 先记录，保证并行步骤的顺序稳定
  const startedAt = Date.now();
  try {
    const output = await task();
    steps.push({ agent, status: "succeeded", durationMs: Date.now() - startedAt });
    return output;
  } catch (error) {
    steps.push({ agent, status: "failed", durationMs: Date.now() - startedAt, error: toErrorMessage(error) });
    throw error;
  }
}
```

若在 `await` 之后再写 `usedAgents`，完成顺序不同会导致顺序抖动，不利于断言与排查。

**② 分析与风控并行**：两者都只依赖 `extracted`，彼此无数据依赖，用 `Promise.all` 把「两段耗时相加」变成「取最大值」。

**③ 澄清闸门命中就终止**：不继续往下跑，避免后续 Agent 基于残缺信息「编造」出看似合理的需求。

**④ 失败统一兜底为 `manual_review`**：用 `try/catch` 包住整个主流程，任何一环失败都返回结构化结果（而非抛异常）。

```ts
catch {
  return {
    mode, status: "failed", clarificationQuestions: [],
    usedAgents, fallback: "manual_review", steps, report: null,
  };
}
```

为什么不「尽力产出部分报告」：多 Agent 流程里任何一环失败，产出的报告都是「残缺但看起来完整」的，半成品比直接失败更危险。

**⑤ 模型输出是不可信输入，必须校验**：`parseJsonOutput` 会剥掉模型习惯性包裹的 json 代码围栏（三反引号；提示词已禁止，但仍需容错），解析失败或顶层不是对象就抛错。`toClarifyDecision` 还会校验「判定需要澄清却没给问题」这种自相矛盾的情况——因为这份数据来自模型，属于系统边界之外。

### 16.5 结果结构

```ts
export interface OrchestratorResult {
  mode: string;
  status: "completed" | "need_clarification" | "failed";
  clarificationQuestions: string[]; // 需要澄清时非空
  usedAgents: AgentName[]; // 参与编排的 Agent 顺序
  fallback: "manual_review" | null; // 失败时转人工
  steps: OrchestratorStep[]; // 每步的耗时与结果
  report: string | null; // 汇总 Agent 产出的 Markdown
}
```

### 16.6 模块划分与「单实例」的坑

高级能力单独拆成 `AdvancedModule`（基础能力仍在 `LlmModule`），并通过 `imports: [LlmModule]` 复用同一批单例。这里有一条**关键约束**：

> 这些服务必须**只注册一次**。`RunnableMemoryService` 内部持有 `MemorySaver`（进程内会话历史），若两个模块各注册一次，就会产生两个互不相干的 checkpointer——`MemoryController` 写入的对话，`AdvancedAnalysisService` 读不到，「前几轮对话 + 本轮分析结论」就断了。

所以 `AdvancedModule` 只 `imports` 基础的模型/配置，而记忆、工具、检索、编排服务都只在它自己的 `providers` 里注册一份。

---

## 17. 统一分析入口：把链路串成业务闭环

### 17.1 为什么要一个聚合服务

`/api/advanced/analyze` 不是简单转发，而是把几块能力串成一条业务链路：

```
读会话记忆 → 多 Agent 编排 → 需求分析报告 → 报告落盘 → 结论写回会话记忆
```

按职责划分，这属于**业务逻辑**，不该写进 Controller（Controller 只做「解析 HTTP 输入、组装 HTTP 输出」）。放进 `AdvancedAnalysisService` 后：可以被其它服务复用（例如后台定时任务），也能在没有 HTTP 的情况下做单元测试。

### 17.2 六步流程

```ts
async analyze(sessionId: string, input: string): Promise<AdvancedAnalysisResult> {
  // 0) 取该会话历史，与本轮指令拼成「自包含」的分析输入
  const history = await this.memory.getHistory(sessionId);
  const analysisInput = buildAnalysisInput(history, input);

  // 1) 多 Agent 编排（本方法唯一的模型消耗大户）
  const result = await this.orchestrator.orchestrate(analysisInput);

  // 2) 未完成则不落盘、不写记忆，原样回抛
  if (result.status !== "completed" || result.report === null) {
    return { sessionId, ...result, reportPath: null };
  }

  // 3) 报告落盘（复用 write_file 工具的沙箱能力）
  const reportPath = await this.writeReport(sessionId, result.report);

  // 4) 把「本轮用户请求 + 最终结论」补进会话记忆
  await this.memory.appendMessage(sessionId, input, result.report);

  // 5) 返回完整结果（含报告全文与落盘路径）
  return { sessionId, ...result, reportPath };
}
```

### 17.3 为什么必须把历史拼进输入

`OrchestratorService` 是**无状态**的——它既不认识 `sessionId`，也不会自己读记忆。而本方法的 `input` 往往只是一句「帮我判断这个需求是否完整并出报告」，真正描述需求的内容在前几轮对话里。若不把历史拼进去，抽取 Agent 面对的只有一句指令，澄清 Agent 必然会反问「请问需求是什么」。

拼接格式刻意做成「先历史、后任务」两段式：

```ts
function buildAnalysisInput(history, input) {
  if (history.length === 0) return input; // 空历史不做包裹，避免产生格式诡异的前缀
  const transcript = history
    .map((m) => `${roleLabel(m.role)}：${m.content}`)
    .join("\n\n");
  return [
    "以下是本次分析所依据的历史对话（按时间顺序）：",
    "",
    transcript,
    "",
    "--- 本轮任务 ---",
    input,
  ].join("\n");
}
```

- 历史部分标注「用户 / 助手」，模型靠角色标记区分「谁提的需求」；
- 本轮任务用分隔线单独标出，避免指令被淹没在长历史里，否则模型容易把「帮我出报告」当成又一条需求内容去抽取；
- `roleLabel` 把 `human/ai` 映射成中文角色名，与全中文提示词保持同一语言，抽取时的指代更稳。

### 17.4 落盘为什么复用 `write_file` 工具

```ts
const output = await writeFileTool.invoke({ path, content: report });
const parsed = JSON.parse(output) as { error?: string };
if (parsed.error) throw new Error(`分析报告写入失败：${parsed.error}`);
return path;
```

刻意复用 `business.tools` 里的 `write_file`，而不是直接调 `fs`：该工具的路径会经过 `safePath` 沙箱校验，并统一按 `WORKSPACE_DIR` 解析根目录。复用同一处实现，就不会出现「工具写进 `workspace/`、服务写进别处」的落点不一致。

注意这里的**错误翻译**：工具刻意「不抛异常、以 `{ error }` 返回」是为了让模型能纠错；但这里的调用方是我们自己的代码，没有纠错机会，所以必须把 `error` 字段重新翻译成异常，避免「写入失败却返回成功」的假象。

报告文件名用 `{sessionId}-analysis.md` 而不是加时间戳，是为了「一次会话一份报告」：同一会话重复分析时覆盖旧文件，既方便对比，也不会把目录堆满。`sessionId` 来自 HTTP，用白名单过滤成安全文件名片段。

### 17.5 写回记忆为什么用 `appendMessage` 而不是再调 `chat`

报告已经在手上了，再调一次模型让它「复述一遍」纯属浪费 token，还可能改写出不一致的内容。`appendMessage` 只是人为制造一次状态更新，把既有文本按 reducer 追加进该 thread。

注意写回的 human 侧是**用户原话 `input`**，而不是拼好的 `analysisInput`：记忆是「对话事实记录」，把上下文副本再存一遍会导致历史出现重复内容、越滚越大。上下文只用于本次请求，不进入存储——与第 13 章的裁剪分层思路一致。

> **后续演进（当前代码中的形态）**：独立路由 `/api/advanced/analyze` 已移除，统一分析由会话入口调用：
>
> - 入参从 `sessionId` 变为 `(userId, conversationId, input)`：`userId` 来自 JWT，用于检索隔离；
> - 历史来源从 LangGraph 内存记忆换成 `DbChatMessageHistory`（直接读 `messages` 表）；
> - 新增 pgvector 语义检索：`SearchService.similaritySearch(input, userId, 3)`，命中片段作为「参考文档」注入；
> - 报告不再写 `workspace/reports/*.md`，而是作为 assistant 消息落进 `messages` 表；
> - 需要澄清时，额外把交互组件写进消息 `metadata.components`，并初始化 `Conversation.interactionState`；
> - 对外入口是 `POST /api/conversations/:id/chat`（以及第 23 章的 `/chat/stream`）。

---

## 18. 前端页面：Next.js App Router 全栈演示前端

### 18.1 页面结构

```
clients/chat-web/src/
├── app/
│   ├── layout.tsx           # 根布局：AuthProvider + NavBar
│   ├── page.tsx             # 首页：功能卡片导航
│   ├── login/page.tsx       # 登录 / 注册
│   ├── chat/page.tsx        # 会话聊天（需登录）
│   └── requirement/page.tsx # 需求抽取（无需登录）
├── components/NavBar.tsx    # 顶部导航
└── lib/
    ├── types.ts             # 前后端 JSON 契约类型
    ├── api.ts               # 统一请求封装
    └── auth-context.tsx     # 全局鉴权状态
```

### 18.2 鉴权状态：AuthProvider + localStorage

```tsx
export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    const savedToken = localStorage.getItem(TOKEN_KEY);
    if (!savedToken) {
      setReady(true);
      return;
    }
    setToken(savedToken);

    // 先用本地缓存乐观渲染，同时用 /me 校验 token 是否仍有效
    api
      .me(savedToken)
      .then((fresh) => {
        setUser(fresh);
        localStorage.setItem(USER_KEY, JSON.stringify(fresh));
      })
      .catch(() => {
        localStorage.removeItem(TOKEN_KEY);
        localStorage.removeItem(USER_KEY);
        setToken(null);
        setUser(null);
      })
      .finally(() => setReady(true));
  }, []);
  // ...
}
```

- **为什么放 localStorage**：token 通过 `Authorization: Bearer` 传递，localStorage 让「刷新后仍保持登录」变简单，前后端也无需处理 Cookie 的跨域/CSRF。取舍是它无法被 httpOnly 保护（XSS 可读）；更严格的方案是「Access Token 放内存 + Refresh Token 放 httpOnly Cookie」。
- **为什么要 `ready`**：启动时有「读本地 → 校验」的异步过程，`ready` 之前不渲染登录区，避免「先闪一下登录按钮又变成用户名」。
- **`/me` 校验的意义**：token 可能已过期或失效。校验失败就清空本地存储回到未登录态，避免停留在「看起来已登录但接口全 401」的假象。
- **`value` 用 `useMemo` 稳定引用**，否则 Provider 每次重渲染都生成新对象，所有消费 `useAuth()` 的组件都会无谓重渲染。

### 18.3 统一 API 客户端

```ts
async function apiRequest<T>(
  path: string,
  options: RequestOptions = {},
): Promise<T> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (token) headers.Authorization = `Bearer ${token}`;

  let response: Response;
  try {
    response = await fetch(`${API_BASE_URL}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiError(
      "无法连接后端服务，请确认 services/chat 已启动（默认 http://localhost:4001）",
      0,
    );
  }

  const text = await response.text();
  const data = text ? parseJson(text) : null;
  if (!response.ok)
    throw new ApiError(
      extractErrorMessage(data, response.status),
      response.status,
    );
  return data as T;
}
```

它承担了 Fetch 本身不会做的四件事：拼 baseURL / 序列化 / 附带鉴权头；把**网络层失败**翻译成可操作提示；按 `response.ok` 判断成败（`fetch` 只在网络故障才 reject）；解析 Nest 的错误体（`message` 可能是字符串或字符串数组）。

`ApiError` 保留 `status`，UI 层就能区分「提示用户」（409 用户名被占用）与「引导重新登录」（401）。所有接口再包成语义化方法：

```ts
export const api = {
  login: (username, password) =>
    apiRequest<AuthResponse>("/api/auth/login", {
      method: "POST",
      body: { username, password },
    }),
  listConversations: (token) =>
    apiRequest<Conversation[]>("/api/conversations", { token }),
  chat: (token, id, input) =>
    apiRequest<ChatReply>(`/api/conversations/${id}/chat`, {
      method: "POST",
      body: { input },
      token,
    }),
  extractRequirement: (input) =>
    apiRequest<RequirementResult>("/requirement/extract", {
      method: "POST",
      body: { input },
    }),
  // ...
};
```

路径、方法、是否鉴权都集中在这一个文件，接口调整时只改这里。

### 18.4 会话聊天页：数据流与三个工程细节

数据流与后端一一对应：

```
登录后 → GET /api/conversations 拉列表 → 选中会话
       → GET /api/conversations/:id/messages → 渲染
       → 发送 → POST /api/conversations/:id/chat → 追加回复
```

**① 乐观更新 + 失败回滚**：

```tsx
const optimistic = createLocalMessage(activeId, "USER", content);
setMessages((prev) => [...prev, optimistic]);
setInput("");
try {
  const { reply } = await api.chat(token, activeId, content);
  setMessages((prev) => [
    ...prev,
    createLocalMessage(activeId, "ASSISTANT", reply),
  ]);
} catch (caught) {
  setMessages((prev) => prev.filter((m) => m.id !== optimistic.id)); // 撤回本地消息
  setInput(content); // 内容还原回输入框
  handleError(caught);
}
```

点击发送后界面立刻有反馈，而不用等一个网络往返；失败则撤回，避免留下「后端根本没存下来」的幽灵消息。

**② 竞态防护**：用户快速点开会话 A 再点 B 时，A 的请求可能晚于 B 返回。用 `cancelled` 标记，在 effect 清理函数里置 true，晚到的响应直接丢弃，避免用 A 的消息覆盖 B 的界面。

**③ 401 统一降级**：`handleError` 里判断 `caught.status === 401` 就调用 `logout()`，清空登录态，让页面的「未登录」分支接管，引导重新登录。

另外，输入框用 `Enter` 发送、`Shift+Enter` 换行（阻止默认提交后手动 `requestSubmit`），并用一个底部锚点 ref 在消息变化时自动滚到底。

> **后续演进**：发送接口已从 `api.chat` 改为 `api.chatStream`（见第 23 章）。乐观更新、失败回滚、竞态防护这三条思路保留；区别是流式文本先单独渲染，`done` 之后再重新拉取历史，并用 `activeIdRef` 防止「切换会话后旧请求的回调串台」。

### 18.5 需求抽取页

无需登录即可使用。结果区分两层展示：**结构化卡片**（action / constraints / entities 分开渲染，便于快速阅读）+ **可折叠的原始 JSON**（保留后端原样返回，便于核对字段与教学观察）。

### 18.6 Next.js 16 的几个注意点

- **`"use client"`**：所有用到 hooks / 事件的页面都必须声明客户端组件边界。
- **类型化路由**：`PageProps<"/chat">`、`LayoutProps<"/">` 是 Next 16 的全局类型助手，由 `next dev` / `next build` / `next typegen` **生成**（写到 `.next/types`），所以在新环境里要先生成类型，`tsc --noEmit` 才认得。
- **`NEXT_PUBLIC_` 内联**：`next.config.ts` 里通过 `env` 注入 `NEXT_PUBLIC_API_BASE_URL`（默认 `http://localhost:4001`），它会被内联进浏览器 bundle，只能放公开信息。
- **dev 脚本的前置等待**：前端 `dev` 脚本是 `wait-on tcp:4001 && next dev --port 3002`——必须先有后端（4001），否则前端会一直等待。后端 `main.ts` 的 CORS 也相应允许了 `http://localhost:3002`。

---

## 19. 后端 UI 响应协议：让模型「生成界面」而不是生成文本

### 19.1 问题：纯文本承载不了交互

前 18 章里，模型无论怎么做，最终吐给前端的都是一段字符串（第 7 章的结构化输出也只是把它变成一个固定字段的 JSON）。但「需求分析系统」这类产品需要的是**交互**：让用户选需求类型、填一张表单、确认提交、看流程进度。

一段文本没法让前端知道「这里该画一个多选框」。常规做法是前端写死按钮、后端拼文案，模型只管措辞——但这样一来「什么时候该出现什么交互」就固化进代码了。

本项目换个思路：**把「模型可以返回哪些 UI 组件」定义成一套协议**，模型直接返回组件描述（JSON），前端再按 `type` 渲染成 React 组件。代码放在：

```
services/chat/src/llm/ui-protocol/
├── ui-types.ts            # 协议契约（手写类型，给人看）
├── ui-schemas.ts          # zod schema（给运行时 / 模型用）
├── ui-response.service.ts # 模型驱动：生成 UI
└── ui-flow.service.ts     # 状态机驱动：推进流程
                          # （原 ui-chat.controller.ts 已移除，见 19.6 的「后续演进」）
```

### 19.2 类型与 Schema 分两份，再用「编译期断言」绑死

`ui-types.ts` 是手写的 TypeScript 契约：八种组件各一个 `interface`，外加联合类型 `UIResponse`。每个成员都带 `type` 字段作为**判别式**：

```ts
export interface UISelectionComponent {
  type: "selection";
  id: string;
  title: string;
  multiple: boolean;
  options: UISelectionOption[];
  // ...
}

export type UIResponse =
  | UITextComponent
  | UISelectionComponent
  | UIFormComponent
  | UIConfirmationComponent
  | UICardComponent
  | UIStepsComponent
  | UITableComponent
  | UIActionButtonsComponent;
```

`ui-schemas.ts` 用 zod 描述同一件事，并导出统一的 `uiResponseSchema`：

```ts
export const uiResponseSchema = z.discriminatedUnion("type", [
  textComponentSchema,
  selectionComponentSchema,
  // ... 共八个
]);
```

**为什么用 `z.discriminatedUnion` 而不是 `z.union`？**
`z.union` 会「逐个分支尝试」，报错时只能给一个笼统信息；`discriminatedUnion` 先读 `type` 字段，直接命中对应分支——既更快，也让「模型把 type 写错」这类错误能被精确定位。

**为什么不让类型由 schema `z.infer` 反推、省掉一份手写？**
因为两份东西的服务对象不同：类型是给人（尤其前端）读的「协议文档」，schema 是给运行时用的「校验器」。为了不让二者悄悄漂移，`ui-schemas.ts` 末尾加了一段**编译期断言**：

```ts
type MutuallyAssignable<A, B> = [A] extends [B]
  ? [B] extends [A]
    ? true
    : false
  : false;

const _uiResponseMatchesTypes = true satisfies MutuallyAssignable<
  z.infer<typeof uiResponseSchema>,
  UIResponse
>;
```

它做的是「**双向可赋值**」检查：schema 推导出的类型与手写类型必须结构完全一致（单向可赋值存在「A 更宽也能通过」的漏洞）。只要有人只改了一边，`true satisfies false` 会立即编译报错——协议漂移在编译期就被挡住，而不是等运行时才炸。

### 19.3 完整回复为什么是「组件数组」

一次回复常常需要多个组件配合，例如「提交需求分析」时要同时给出 `confirmation`（让用户确认）+ `steps`（展示流程进度）。所以协议分成两层：

- `uiResponseSchema`：**单个**组件；
- `aiUIResponseSchema`：**一次完整回复** = 一段说明 + 组件数组。

```ts
export const aiUIResponseSchema = z.object({
  message: z.string().describe("给用户的自然语言开场说明，会和组件一起展示"),
  components: z.array(uiResponseSchema).min(1),
});
```

### 19.4 `UIResponseService`：schema 管「怎么填」，提示词管「填哪个」

```ts
const structured = this.model.withStructuredOutput(aiUIResponseSchema, {
  method: "functionCalling", // ← 第 7 章那个坑，这里再强调一次
});
const messages = [
  new SystemMessage(UI_RESPONSE_SYSTEM_PROMPT),
  ...history,
  new HumanMessage(this.buildUserMessage(input, context)),
];
return structured.invoke(messages);
```

两个知识点值得单独说：

1. **schema 管格式，提示词管选择。** schema 只能规定「组件长什么样」，管不了「什么场景该用哪个组件」——模型完全可能在你想要选择卡片时返回一段 `text`。所以 System Prompt 里写了一份**组件选择指南**，逐条给出场景映射，例如「用户说『我要提一个新需求』→ 返回 selection 让用户选需求类型」「『查看需求 REQ-xxx』→ 返回 card」。两者配合才可预期。
2. **`.describe()` 不是装饰。** function calling 模式下，zod 字段的 `.describe("...")` 会进入 JSON Schema 的 `description`，成为模型填字段的依据。不写描述，模型很容易把 `value` / `label` 混用。

另外 `buildUserMessage` 会把 `context`（当前流程阶段、已收集数据）以一段「系统上下文（不属于用户输入）」的形式附在人类消息后。原因是：**会话的阶段状态存在服务端，模型看不到**；不显式告知，模型在「已确认待提交」时可能又抛出一个选择组件，导致流程错乱。

### 19.5 `UIFlowService`：该确定的就交给状态机，别交给模型

并非所有跳转都该让模型决定。「选类型 → 填详情 → 确认 → 提交」这类流程规则固定，交给模型反而会出现「该确认时又给表单」「漏掉进度条」等不稳定行为。于是拆成两条路径：

| 服务                | 驱动方式     | 特征                       |
| ------------------- | ------------ | -------------------------- |
| `UIResponseService` | 模型         | 概率性、灵活（自由输入）   |
| `UIFlowService`     | 确定性状态机 | 可预测、可测试（点击组件） |

状态机用 4 个阶段描述一次需求提交：

```ts
type RequirementFlowStage =
  | "idle" // 尚未选择需求类型
  | "collecting_details" // 已选类型，正在收集详情
  | "confirming" // 详情已填，等待确认
  | "completed"; // 已提交
```

`handleAction(sessionId, action)` 按 `action.type` 分发（`UIAction` 同样是可辨识联合，`switch` 里会自动收窄）：

```ts
switch (action.type) {
  case "selection":
    return this.onSelection(sessionId, state, action);
  case "form":
    return this.onFormSubmit(sessionId, state, action);
  case "confirmation":
    return this.onConfirmation(sessionId, state, action);
  case "action_buttons":
    return this.onActionButton(sessionId, state, action);
  case "text":
    return this.renderStage(state); // 自由文本不改变阶段，重渲染当前阶段
}
```

最关键的一步：表单提交后返回 **`confirmation` + `steps`**——这正是「提交需求分析 → confirmation + steps」这条验收标准的确定性实现（不依赖模型发挥）。

**状态存哪？** 直接放进程内存的 `Map<sessionId, State>`。这与第 12 章用 PostgreSQL 持久化对话历史的取舍不同：这里是**流程中的临时状态**，进程重启即丢、多实例也不共享，正好适合演示；生产应换成 Redis 或数据库并给状态加过期时间。

### 19.6 路由与入参校验

```ts
@Controller("api/ui-chat")
export class UIChatController {
  @Post("chat")   // { sessionId, input } → AIUIResponse
  @Post("action") // { sessionId, action: UIAction } → AIUIResponse
}
```

`action` 的入参来自客户端，属于**不可信输入**，因此进状态机前先过一遍 schema：

```ts
const parsed = uiActionSchema.safeParse(body.action);
if (!parsed.success) throw new BadRequestException(...);
return this.uiFlowService.handleAction(body.sessionId, parsed.data);
```

两个服务都在 `LlmModule` 注册，直接复用那里的 `CHAT_MODEL` 单例（与第 4、16 章「全项目只有一份模型实例」的约定一致），无需重新构建模型。

> **后续演进（2026-10-10，已在当前代码中生效）**：`/api/ui-chat` 已移除，交互组件并入会话：
>
> - 路由改为 `POST /api/conversations/:id/action`（需登录，并先校验会话归属）；
> - 触发点从「用户主动进入 UI Chat」改为「多 Agent 判定 `need_clarification`」；
> - 流程状态从进程内 `Map<sessionId, State>` 改为 `Conversation.interactionState`，随会话落库，刷新 / 重启 / 多实例都能续跑；
> - `ui-chat.controller.ts` 已删除，`UIFlowService` 保留下来供会话侧复用；
> - `UIResponseService`（让模型自由生成组件）也已移除：组件形状由 `UIFlowService` 的确定性状态机产出，模型不再直接决定 UI；
> - 组件随 assistant 消息的 `metadata.components` 落库，历史消息可原样回放。

---

## 20. 前端 UI 组件渲染层：把协议变成界面

### 20.1 类型镜像：前端不 import 后端源码

`clients/chat-web/src/lib/types.ts` 里又写了一份 `UIResponse` / `AIUIResponse` / `UIAction`。这不是重复劳动，而是本文件既有的原则：**前后端是两个独立构建单元，前端不依赖后端源码**，只按「后端返回的 JSON 形状」声明最小契约。代价是后端改协议时前端要同步——这也正是第 19 章那段编译期断言存在的理由（至少能在后端侧先防住一半）。

### 20.2 `ComponentRenderer`：协议 → 界面的唯一翻译层

```tsx
export function ComponentRenderer({ response, onAction, disabled }) {
  switch (response.type) {
    case "text":
      return <p>{response.content}</p>;
    case "selection":
      return (
        <SelectionCard
          component={response}
          onAction={onAction}
          disabled={disabled}
        />
      );
    case "form":
      return (
        <DynamicForm
          component={response}
          onAction={onAction}
          disabled={disabled}
        />
      );
    case "confirmation":
      return (
        <ConfirmationDialog
          component={response}
          onAction={onAction}
          disabled={disabled}
        />
      );
    case "card":
      return <InfoCard component={response} />;
    case "steps":
      return <StepsProgress component={response} />;
    case "table":
      return <DataTable component={response} />;
    case "action_buttons":
      return (
        <ActionButtons
          component={response}
          onAction={onAction}
          disabled={disabled}
        />
      );
    default:
      return null; // 后端版本领先时的兜底
  }
}
```

**为什么用 `switch` 而不是 Record 映射？** `switch` 的穷举性可以被 TypeScript 检查：若 `UIResponse` 新增了成员却忘了处理，`response` 会被推断为 `never` 而报错（前提是不写 `default`）。这里的 `default` 只作**运行时兜底**——后端版本领先于前端时可能出现未知 `type`，返回 `null` 让界面优雅降级，而不是整页崩溃。

注意 `card` / `steps` / `table` 是**只读**组件，不产生 `UIAction`，所以没有 `onAction` 属性。

### 20.3 七个基础组件：一个文件一个

- **SelectionCard**：单选点击即回调（少一次「提交」点击），多选累积后统一提交；两种模式共用一份选中态。
- **DynamicForm**：字段是运行时数据（`UIFormField[]`），因此为 5 种类型各写一个渲染分支就能组合出任意表单。输入值统一暂存为 `string`（浏览器表单的原生形态），只在提交时把 `number` 字段转成数字——避免输入过程中出现「空串 → `NaN`」的半成品状态。
- **ConfirmationDialog**：突出 `summary` 与 `details`；确认 / 取消回传同一种 `UIAction`，用 `confirmed` 布尔区分。
- **InfoCard**：纯展示，无 `onAction`。
- **StepsProgress**：状态（`done` / `current` / `pending`）由后端给出，前端只做视觉翻译，不自行推断。
- **DataTable**：`row[column.key] ?? ""` 兜底，模型偶尔漏填某列时渲染成空白而不是 `undefined`。
- **ActionButtons**：回传的是 `value`（动作值）而不是 `label`（文案）——文案可以改，动作值才是前后端约定的稳定标识。

### 20.4 `AIChatContainer`：两条输入通道汇聚到一份状态

容器同时承接两条输入，最终都落到同一份 `ChatEntry[]`：

```ts
interface ChatEntry {
  id: string;
  role: "user" | "assistant";
  text: string; // user：输入文本；assistant：后端 message
  components?: UIResponse[]; // 仅 assistant：待渲染组件
}
```

| 通道     | 触发              | 调用                              |
| -------- | ----------------- | --------------------------------- |
| 文本输入 | 输入框回车 / 发送 | `api.uiChat(sessionId, text)`     |
| UI 操作  | 组件里的 onAction | `api.uiAction(sessionId, action)` |

两个接口返回的都是同一种 `AIUIResponse`，所以追加逻辑共用一个 `appendAssistant`。

三个工程细节：

1. **只有最后一条 assistant 消息的组件可交互**：`disabled={loading || index !== lastIndex}`。一旦用户产生新操作，旧组件对应的流程节点就翻篇了，再点会与服务端当前状态错位。
2. **操作回显**：`handleAction` 会先把操作翻译成一句用户消息（`describeAction`，尽量用 `componentId` 从历史组件里反查 `label`），再等后端返回——让对话流保持「用户 → 助手」的因果顺序。
3. **`sessionId` 只生成一次**：用 `useState(createSessionId)` 的惰性初始化保证整个组件生命周期只算一次；否则每次重渲染换一个 id，服务端状态就全对不上了。

### 20.5 挂载：页面只做布局

`app/ui-chat/page.tsx` 是服务端组件（无 hooks），只负责把容器放进一个占满视口高度的盒子里：

```tsx
<div className="mx-auto flex h-[calc(100vh-3.5rem)] w-full max-w-3xl flex-col px-4 py-4">
  <header>...</header>
  <div className="min-h-0 flex-1">
    {" "}
    {/* min-h-0 很关键 */}
    <AIChatContainer />
  </div>
</div>
```

`min-h-0` 是关键：flex 子项默认 `min-height: auto`，不加它内部滚动区会被内容撑高，结果是「整页滚动」而不是「消息区自己滚动」。

> **后续演进**：`AIChatContainer` 与 `app/ui-chat/page.tsx` 已随 `/api/ui-chat` 一起移除。当前实现是 `app/chat/page.tsx` 的会话页：消息来自 `GET /api/conversations/:id/messages`，组件从每条 assistant 消息的 `metadata.components` 里读取并交给 `ComponentRenderer`；用户操作走 `POST /api/conversations/:id/action`。第 23 章又给这个页面加上了逐 token 渲染。

---

## 21. LangGraph 需求分析图：意图路由 + 子图编排

> 相关文件：`llm/graph/requirement-analysis-graph.ts`（主图）、`llm/graph/analysis-subgraph.ts`（ReAct 子图）、`llm/graph/summary-subgraph.ts`（Critic-Refine 子图）。

### 21.1 为什么要从「固定编排」升级成「状态图」

第 16 章的固定编排是「一串写死的链 + `Promise.all`」。当业务长出三个新诉求后，它就不够用了：

1. **同一条入口要服务不同意图**：用户可能只是「查一下某需求的状态」或「随口闲聊」，不该为一次寒暄跑完整条多 Agent 分析链（费时费 token）；
2. **分析需要「边查边想」**：先查需求详情、再检测冲突，拿到结果后再下结论——这是**循环**，不是线性；
3. **报告需要「先写再改」**：一次生成很难同时满足「章节完整 / 排期含依赖 / 冲突有方案 / 前后不矛盾」，需要评审与返工。

这三件事对应三种图能力：**条件分叉**、**循环（回边）**、**循环（回边）**。LangGraph 的 `StateGraph` 把它们显式建图，于是有了 `requirement-analysis-graph.ts`。

### 21.2 图的形状

```
                     ┌─(analyze)─ extractStep → clarifyStep → analysisStep → riskStep → summaryStep ─┐
START → classifier ──┤                                       (ReAct 子图)      (Critic-Refine 子图)     │→ END
                     ├─(query)─── queryHandler ───────────────────────────────────────────────────────┤
                     └─(chat)──── chatHandler  ───────────────────────────────────────────────────────┘
```

- `classifier` 用结构化输出判意图，失败降级为关键词匹配；
- `query` / `chat` 走轻量直答，**不跑**分析链；
- `analysisStep` 是一个 **ReAct 子图**（第 8 章「工具循环」的图化版本）；
- `summaryStep` 是一个 **Critic-Refine 子图**（本章重点）。

> 节点名为什么都带 `Step` 后缀：LangGraph 有一条约束——**节点名不能和状态字段名相同**。状态里有 `risk` / `summary`，所以节点叫 `riskStep` / `summaryStep`。对外上报的「逻辑名」仍不带后缀。

### 21.3 State：一张图的「全局变量」

```ts
export const RequirementAnalysisState = Annotation.Root({
  ...MessagesAnnotation.spec, // messages（追加 reducer）
  intent: Annotation<AnalysisIntent>({
    reducer: (_p, n) => n,
    default: () => "analyze",
  }),
  extracted: Annotation<AgentPayload>(),
  clarified: Annotation<AgentPayload>(),
  analysisResult: Annotation<string>(),
  toolLoopCount: Annotation<number>({
    reducer: (_p, n) => n,
    default: () => 0,
  }),
  risk: Annotation<AgentPayload>(),
  summary: Annotation<string>(),
  critique: Annotation<string>({ reducer: (_p, n) => n, default: () => "" }),
  reviseCount: Annotation<number>({ reducer: (_p, n) => n, default: () => 0 }),
  queryResponse: Annotation<string>(),
  chatResponse: Annotation<string>(),
});
```

两个必须记住的点：

**① `default` 必须和 `reducer` 一起给。** 在 `@langchain/langgraph` v1.4 里，只写 `Annotation<T>({ default: () => x })` 会被**静默忽略**（运行时拿不到默认值）。所以 `intent` / `toolLoopCount` / `critique` / `reviseCount` 都显式配了「后写覆盖」reducer（`(_p, n) => n`）+ default。

**② reducer 决定「多个节点同时写同一字段」怎么合并。** `MessagesAnnotation.spec` 用的是「追加」reducer，所以节点返回 `messages: [msg]` 是新增而不是覆盖；其余业务字段用「覆盖」reducer，语义是「最后一个写的赢」。

### 21.4 意图分类 + 条件路由（分叉）

```ts
.addNode("classifier", wrapNode("classifier", onNodeRun, async (state) => {
  const input = requirementInput(state.messages);
  let intent: AnalysisIntent;
  try {
    const structured = model.withStructuredOutput(intentClassificationSchema, {
      method: "functionCalling", // ← 关键，见第 7.3 节
    });
    intent = (await structured.invoke([...])).intent;
  } catch {
    intent = classifyByKeyword(input); // 模型不可用就降级，保证流程不中断
  }
  return { intent };
}))
.addConditionalEdges("classifier", routeByIntent)
```

路由函数是**纯函数**，只读 `intent` 返回下一个节点名，不做任何业务计算：

```ts
export function routeByIntent(state) {
  switch (state.intent) {
    case "query":
      return "queryHandler";
    case "chat":
      return "chatHandler";
    default:
      return "extractStep";
  }
}
```

> 设计要点：**业务判断（`classifier`，有成本、可观测）与路由决策（`routeByIntent`，零副作用）分离**。路由函数单纯到可以直接单测，不需要起图。

### 21.5 观测：用回调，而不是往 State 里塞

每个节点都套了 `wrapNode(name, onNodeRun, task)`：进入时记开始时间，结束时报 `{ agent, status, durationMs }`。

| 放在哪         | 结论                                                                                |
| -------------- | ----------------------------------------------------------------------------------- |
| 放进 State     | 会污染业务状态（下游节点根本不需要知道上一步跑了多久）                              |
| 用回调旁路传出 | ✅ State 只留业务字段；调用方把 run 记录收进 `steps` / `usedAgents`（接口契约不变） |

`orchestrator.service.ts` 就是用这个回调把「图上的节点」映射回旧的 `steps` / `usedAgents` 结构，因此换成 LangGraph 后对外接口没有变化。

### 21.6 子图之一：ReAct 分析子图（「边查边想」）

`analysis-subgraph.ts` 把「模型判断 → 调工具 → 再判断」的循环封成子图：

```
START → agent ──(有 tool_calls 且未达上限)──▶ tools ──┐
          ↑                                           │
          └───────────────────────────────────────────┘
          └──(无 tool_calls 或已达上限)──▶ finalize → END
```

- `agent`：模型推理，可能返回 `tool_calls`；
- `tools`：`ToolNode` 自动执行工具，结果打包成 `ToolMessage`，轮次 +1；
- `finalize`：从最后的 AI 回复里提取分析结论，写入 `analysisResult`。

循环不会失控靠 `toolLoopCount` + `MAX_TOOL_LOOPS`（6）：到顶就强制走 `finalize`。

**主图怎么用它**：不是在主图里直接连子图的边，而是在一个节点内部 `await analysisSubGraph.invoke(...)`，只把产物合并回来：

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

> 为什么不直接 `.addNode("analysisStep", analysisSubGraph)`？因为子图内部的 `messages` 会被 `agent` 追加一大串（含工具调用），若原样并回主图，主图的 `messages` 就被污染了。**只取产物、不带回中间消息**是这里的关键。

### 21.7 子图之二：Critic-Refine 汇总子图（本章重点）

`summary-subgraph.ts` 把「写报告」从「一次生成」升级成 **Actor-Critic 闭环**：

```
START → actor → critic ──(通过／达上限)──▶ END
                  ↑                        │
                  └────────(未通过)────────┘
                          refine
```

三个角色：

| 节点     | 职责                                                    | 产物                    |
| -------- | ------------------------------------------------------- | ----------------------- |
| `actor`  | 按「必需章节清单」生成初版综合报告                      | `summary`               |
| `critic` | 按 4 条硬性标准**结构化评审**，给出 `pass` / `critique` | `critique`              |
| `refine` | 按评审意见**只改问题部分**，并 `reviseCount + 1`        | `summary`（覆盖）+ 计数 |

**① 评审结果是「结构化的判定」，不是一段自由文本。** `critic` 用 `withStructuredOutput` 拿布尔值，图才能据此分支：

```ts
const critiqueSchema = z.object({
  pass: z.boolean().describe("是否通过评审"),
  critique: z.string().describe("不通过时的修改意见，通过时为空"),
  issues: z.array(z.string()).optional().describe("具体问题列表"),
});

const result = await structured.invoke([...]);
return { critique: result.pass ? "" : result.critique }; // 空串 = 通过（归一化）
```

**② 用 `critique` 是否为空作为「通过」信号。** 与其再引入一个布尔字段，不如约定「空 `critique` 即通过」，让状态更小；`critic` 负责把 `pass=true` 归一化成 `critique=''`。

**③ 两条闸门防止无限循环**（Critic-Refine 的头号风险）：

- **硬闸门**：`shouldRefine` 里 `reviseCount >= MAX_REVISIONS`（2）就强制 `END`：

```ts
export function shouldRefine(state): typeof END | "refine" {
  if (state.reviseCount >= MAX_REVISIONS) return END; // 优先级 1：硬上限
  if (!state.critique || state.critique.trim() === "") return END; // 优先级 2：通过
  return "refine"; // 优先级 3：修订
}
```

- **软闸门**：`critic` 的提示词里明写「**不要过度严格，只检查核心要素**，否则会导致无限循环」，并把评审范围收敛到 4 条，排除「语言不够优美」这类主观项。评审方无限挑刺是这套模式最常见的翻车点。

**④ 回边 `refine → critic`** 让「改完必须复审」，避免「改了但没验证」：

```ts
.addEdge(START, "actor")
.addEdge("actor", "critic")
.addConditionalEdges("critic", shouldRefine, { [END]: END, refine: "refine" })
.addEdge("refine", "critic") // ← 回边，构成循环
```

**⑤ 修订要「收敛」，不要「重写」。** `refine` 的提示词明确：只改被指出的问题、其余保持不变、不重新生成整份报告。否则每轮修订都可能引入新错误，循环永不稳定。

一次典型的执行轨迹（首轮不通过）：

```
[Critic] pass=false, critique=排期缺少依赖项
[Critic子图] 未通过评审，进入 refine
[Refine] reviseCount=1
[Critic] pass=true, critique=
[Critic子图] 通过评审，完成
```

### 21.8 子图共享状态的三个坑

**坑 1：只有「主图和子图都定义」的状态键，才会在主/子图之间传递。**
所以 `critique` / `reviseCount` / `summary` / `extracted` / `analysisResult` / `risk` / `messages` 这些要在**主图 State 里也定义一份**，子图自身再定义一份（键名一致）。

**坑 2：`messages` 是共享键，但要注意别被污染。**
子图内部对 `messages` 的任何追加，都会通过共享通道传回主图。这也是 21.6 里主图选择「手动 `invoke` 只取产物」而**不**直接挂子图节点、也不回传 `messages` 的原因。

**坑 3：State 的 default 只在带 reducer 时生效**（已在 21.3 强调）。
`critique` 若写成 `Annotation<string>({ default: () => "" })`，运行时其实是 `undefined`，`shouldRefine` 会拿到脏值。必须 `reducer + default` 成对出现。

### 21.9 怎么测：假模型要能扮演「两个结构化调用」

同一条 `model.withStructuredOutput` 既被 `classifier`（意图）用，又被 `critic`（评审）用。测试里的假模型用 **schema 字段名**区分这两次调用：

```ts
withStructuredOutput: vi.fn((schema) => {
  const keys = Object.keys(schema.shape ?? {});
  // critic 的 schema 有 pass；classifier 的有 intent
  return { invoke: keys.includes("pass") ? criticInvoke : classifierInvoke };
});
```

要模拟「先不通过、后通过」，用 `mockResolvedValueOnce` 排一个序列，再补一个 `mockResolvedValue(最后一条)` 兜底：

```ts
criticInvoke.mockResolvedValueOnce({ pass: false, critique: "排期缺少依赖项" });
criticInvoke.mockResolvedValueOnce({ pass: true, critique: "" });
criticInvoke.mockResolvedValue({ pass: true, critique: "" }); // 序列用尽后的默认值
```

据此可断言：`criticInvoke` 调用次数、`handlerInvoke` 次数（actor + refine）、终态 `reviseCount`、以及触顶时是否强制 `END`。全程离线，不发真实请求。

### 21.10 小结

| 概念              | 一句话                                                                    |
| ----------------- | ------------------------------------------------------------------------- |
| 条件边            | `addConditionalEdges(source, 纯函数)`：分叉逻辑与业务计算分离，路由可单测 |
| 子图              | 把「循环」封在局部，主图保持线性；子图自身可单独运行与测试                |
| 共享键            | 只有主/子图都定义的状态键才会传递；`messages` 追加语义要防污染            |
| reducer + default | v1.4 里 default 只在带 reducer 时生效，业务字段用「覆盖」reducer          |
| Actor-Critic      | 生成 → 结构化评审 → 修订 → 复审，用「空 `critique`」表示通过              |
| 双闸门            | 硬上限 `reviseCount >= MAX_REVISIONS` + 软提示词「不要过度严格」          |
| 观测              | 用回调旁路导出节点运行记录，别塞进 State                                  |

> 这张图后来还扩展了两个能力，且都没有改变图的形状：`analysis` 子图可以接受外部工具（第 22 章 MCP），`summary` 子图可以把报告逐 token 流给前端（第 23 章）。两者都是通过 `AnalysisGraphDeps` 注入的。

---

## 22. MCP：把外部工具服务接进 Agent

> 相关文件：`services/mcp-requirement/src/index.ts`（MCP Server）、`services/chat/src/mcp/mcp-client.service.ts`（MCP Client）、`mcp-to-langchain.ts`（桥接层）、`mcp.module.ts`（NestJS 装配）。

### 22.1 为什么需要 MCP

在 MCP 之前，「给 Agent 接工具」是一个 **M × N** 问题：

- M 个 Agent 客户端（Claude Desktop、IDE 插件、我们自己的 NestJS 服务……）；
- N 个工具提供方（需求库、文件系统、数据库、GitLab……）。

每多一个客户端，就要为它重写一遍所有工具的适配层；每多一个工具，又要给所有客户端各接一次。MCP（Model Context Protocol）把这件事收敛成 **M + N**：工具方只需要实现一个 MCP Server，客户端只需要实现一个 MCP Client，双方用同一套 JSON-RPC 协议通信。

本项目里的对应关系：

| 角色   | 文件                                          | 职责                                                |
| ------ | --------------------------------------------- | --------------------------------------------------- |
| Server | `services/mcp-requirement/src/index.ts`       | 暴露 4 个需求分析工具、2 个只读资源、1 个提示词模板 |
| Client | `services/chat/src/mcp/mcp-client.service.ts` | 拉起 Server 子进程、握手、列工具、转发调用          |
| 桥接   | `services/chat/src/mcp/mcp-to-langchain.ts`   | 把 MCP 工具转成 LangChain `DynamicStructuredTool`   |
| 装配   | `services/chat/src/mcp/mcp.module.ts`         | NestJS 启动时连接，并把工具数组交给编排层           |

### 22.2 协议与传输：stdout 只能写协议帧

stdio 传输把子进程的 **stdin / stdout 当成一条双向 JSON-RPC 通道**：

```
客户端 --(stdin: tools/call)--> StdioServerTransport --> McpServer 路由
      <--(stdout: result)------ StdioServerTransport <-- 工具函数
```

由此得到一条铁律：**stdout 只能写协议消息，任何人类可读日志都必须走 stderr**。否则客户端会把日志当成非法协议帧，直接断开连接。

所以 Server 里所有日志都是 `console.error`：

```ts
server.registerTool(
  "analyze_completeness",
  {
    title: "需求完整性分析",
    description: "检查需求是否覆盖六个维度……",
    inputSchema: { requirementText: z.string().min(1) },
  },
  async ({ requirementText }) => {
    const result = analyzeCompleteness(requirementText);

    // 日志走 stderr，避免污染 stdout 上的 JSON-RPC 协议流。
    console.error(`[analyze_completeness] score=${result.completenessScore}`);

    // 返回值必须是 CallToolResult：content 是「内容块数组」。
    return {
      content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
    };
  },
);

// connect() 之后进程常驻，持续从 stdin 读取请求。
await server.connect(new StdioServerTransport());
```

> Server 同时演示了 MCP 的三种能力：**Tool**（模型决定何时调用、可能有副作用）、**Resource**（只读数据，由客户端决定是否注入上下文）、**Prompt**（可复用的指令模板）。本项目的桥接层只消费 Tool，因为只有工具需要进入模型的 `bindTools` 清单。

### 22.3 客户端：connect 做了哪三件事

```ts
const transport = new StdioClientTransport({
  command: this.config.command, // 例如 bun / node
  args: this.config.args,       // 例如 ../mcp-requirement/src/index.ts
  env: this.config.env,
  stderr: "pipe",               // 子进程日志接过来自己转发
});

await client.connect(transport);            // ① spawn 子进程 + initialize 握手
const { tools } = await client.listTools(); // ② 拉取工具清单
this.tools = tools.map(...);                // ③ 缓存，供后续同步读取
```

三个容易忽略的点：

1. **`connect()` 内部会 spawn 子进程**。也就是说，子进程的生命周期归客户端管；不 `close()` 就会留下孤儿进程。
2. **工具清单在会话内基本不变**，所以只在 `connect()` 时 `listTools` 一次并缓存。这样 `getTools()` / 桥接层是同步的，绑定工具时不需要每次往返。
3. **`stderr` 用 `'pipe'` 而不是默认的 `'inherit'`**。项目可能同时挂多个 MCP Server，`inherit` 会让所有子进程日志直接混进父进程 stderr，无法区分来源；`pipe` 后可以统一加上 `[mcp:command]` 前缀。

连接失败时必须把已经 spawn 出来的进程收掉：

```ts
try {
  await client.connect(transport);
  const { tools } = await client.listTools();
  this.client = client;
  this.tools = tools.map(...);
} catch (error) {
  await client.close().catch(() => undefined); // 回收半初始化的子进程
  throw error;
}
```

`onModuleDestroy()` 里再调一次 `close()`，保证应用优雅关闭时不留孤儿进程。

### 22.4 桥接层：两套「工具描述」怎么对齐

MCP 和 LangChain 都在描述「可被模型调用的函数」，但结构不同：

| 维度     | MCP                    | LangChain                      |
| -------- | ---------------------- | ------------------------------ |
| 参数描述 | JSON Schema            | zod schema                     |
| 调用载体 | JSON-RPC `tools/call`  | `DynamicStructuredTool.func`   |
| 返回值   | `content[]` 内容块数组 | 纯文本（回填为 `ToolMessage`） |

桥接层做三件事：**JSON Schema → zod**、**工具名清洗**、**content[] → 文本**。

```ts
export function bridgeMCPToLangChain(client: MCPClientService, prefix = "") {
  return client.getTools().map((mcpTool) => {
    const name = toLangChainToolName(prefix, mcpTool.name);

    return new DynamicStructuredTool({
      name,
      description: mcpTool.description,
      schema: jsonSchemaToZod(mcpTool.inputSchema),
      func: async (input) => {
        const result = await client.callTool(mcpTool.name, input);
        const text = serializeMCPContent(result.content);

        // isError 表示「调用通了，但业务失败」，仍然当普通文本回给模型，
        // 模型看到错误信息才有机会自我纠正。
        return result.isError ? `[MCP 工具返回错误] ${text}` : text;
      },
    });
  });
}
```

几个设计取舍：

- **转换宁松勿严**：遇到无法识别的 schema 一律退化成 `z.unknown()`，把语义校验交回 MCP Server。我们重复实现只会引入偏差。
- **工具名清洗**：MCP 允许空格、斜杠、点，模型生成的 `tool_call` 可能对不上，因此统一替换成 `[a-zA-Z0-9_-]`。
- **加前缀隔离**：两个 Server 都有 `search` 时，`prefix`（本项目用 `mcp_`）能避免重名。
- **图片不退化成空白**：`image` 块序列化成 `[image: mimeType]`，只丢失像素，不丢失「这里有一张图」这个事实。

### 22.5 接进 Agent：一条工具清单，两种来源

`McpModule` 用 async factory 完成「启动即连接」，Nest 会等它 resolve 后才开始监听：

```ts
{
  provide: MCP_TOOLS,
  inject: [MCPClientService],
  useFactory: async (client) => {
    try {
      await client.connect();
      return bridgeMCPToLangChain(client, "mcp_");
    } catch (error) {
      logger.warn("MCP 连接失败，Agent 将仅使用内置工具继续运行");
      return [];
    }
  },
}
```

为什么连接失败只降级、不阻断启动？MCP 是**增强能力**而非系统地基：连不上时内置的 `search_requirement` / `check_conflicts` 仍能完成分析。一个可选的外部进程不应让整个聊天服务不可用。

编排层注入这份工具清单，并交给图：

```ts
// OrchestratorService
constructor(
  @Inject(SUB_AGENTS) private readonly agents: SubAgents,
  @Inject(CHAT_MODEL) private readonly model: ChatOpenAI,
  @Optional() @Inject(MCP_TOOLS) private readonly extraTools: StructuredToolInterface[] = [],
) {}
```

分析子图把内置工具与 MCP 工具合并成**同一份清单**，`bindTools` 和 `ToolNode` 都吃它：

```ts
const tools = [...analysisTools, ...extraTools];
const modelWithTools = model.bindTools(tools);
const toolNode = new ToolNode(tools);
```

模型不需要知道工具来自哪里——绑定、执行、`ToolMessage` 回填走的是同一套机制。

**为什么还要改提示词？** `bindTools` 只告诉模型「函数签名」，而「什么时候该用」属于策略。MCP 工具名（如 `mcp_analyze_completeness`）对模型是陌生的，所以 `buildAnalystSystemPrompt` 会把工具名+一句摘要追加进 System Prompt：

```ts
const toolLines = extraTools.map(
  (tool) => `- ${tool.name}：${summarize(tool.description)}`,
);
return ANALYST_SYSTEM_PROMPT.replace("## 工作规则", section);
```

### 22.6 配置解析：一份代码适配三种运行布局

MCP Server 的入口在不同环境下位置不同：

| 场景               | 入口                                          |
| ------------------ | --------------------------------------------- |
| 显式配置           | `MCP_REQUIREMENT_ENTRY`                       |
| Docker 生产        | `/app/services/mcp-requirement/dist/index.js` |
| 本地开发（已构建） | `../mcp-requirement/dist/index.js`            |
| 本地开发（未构建） | `../mcp-requirement/src/index.ts`             |

`resolveMcpEntry()` 按顺序找第一个存在的文件；入口是 `.ts` 时用 `bun` 直接跑源码，是 `.js` 时用当前进程的可执行文件（bun / node）。这样开发期不需要先构建 MCP Server，生产期又能跑编译产物。

### 22.7 怎么验证

不需要起完整应用，直接手工握手 + 桥接即可：

```bash
# 在 services/chat 目录下
bun -e "import { resolve } from 'node:path';
import { MCPClientService } from './src/mcp/mcp-client.service.ts';
import { bridgeMCPToLangChain } from './src/mcp/mcp-to-langchain.ts';
const c = new MCPClientService({
  command: 'bun',
  args: [resolve('../mcp-requirement/src/index.ts')],
  timeout: 10000,
});
await c.connect();
console.log(bridgeMCPToLangChain(c, 'mcp_').map(t => t.name).join(', '));
await c.close();"
```

预期输出：

```text
bridged: mcp_analyze_completeness, mcp_estimate_complexity,
         mcp_check_conflicts, mcp_generate_user_stories
```

单元测试则用一个假模型断言「内置工具 + MCP 工具被合并绑定」，不启动真实子进程（见 `requirement-analysis-graph.spec.ts` 的「额外工具」用例）。

### 22.8 小结

| 概念     | 一句话                                                      |
| -------- | ----------------------------------------------------------- |
| MCP      | M×N 的适配问题收敛成 M+N：Server 实现一次，所有 Client 复用 |
| stdio    | stdin/stdout 是协议通道，日志只能走 stderr                  |
| connect  | spawn 子进程 + initialize 握手 + listTools 缓存             |
| 生命周期 | 必须 `close()` / `onModuleDestroy`，否则留下孤儿进程        |
| 桥接     | JSON Schema → zod、工具名清洗、content[] → 文本、错误当数据 |
| 接入     | MCP 工具与内置工具合并后统一 `bindTools` / `ToolNode`       |
| 降级     | MCP 连接失败不阻断主链路，Agent 用内置工具继续跑            |

---

## 23. 流式输出：从 `graph.invoke` 到逐 token 的 SSE

> 相关文件：`llm/streaming.ts`（回调契约）、`llm/graph/summary-subgraph.ts`、`llm/graph/requirement-analysis-graph.ts`、`llm/agents/orchestrator.service.ts`、`conversation/conversation.controller.ts`、`clients/chat-web/src/lib/api.ts`、`clients/chat-web/src/app/chat/page.tsx`。

### 23.1 为什么要流式

一次 `invoke()` 的体验是「等 20 秒，然后整段报告突然出现」。流式解决三件事：

1. **首字延迟**：模型开始输出就能看到内容，用户知道系统没有卡死；
2. **可观测**：前端能同时展示「当前跑到哪个 Agent」，而不是一个黑盒转圈；
3. **可中断**：用户切页/断网时，服务端可以停止往 socket 写数据（业务仍会跑完并落库）。

### 23.2 流式要打通三层

```
模型层：model.stream(messages)          // 真正的 token 来源
   │  onToken(chunk)
   ▼
图 / 子图层：AnalysisStreamSink          // 回调旁路，不放进 State
   │  onToken / onReset
   ▼
HTTP 层：SSE（text/event-stream）        // controller 写标准帧
   │  event: token / step / reset / done / error
   ▼
前端：fetch + ReadableStream             // 逐帧解析，拼接文本
```

### 23.3 只流「最终回答」，不流中间产物

分析链里有很多次模型调用：意图分类、抽取、澄清、ReAct 分析、风控、报告生成。如果全部流给前端，用户会看到多路互不相关的 token 混在一起。

所以 `AnalysisStreamSink` 只挂在两处：

| 位置                                        | 是否流式 | 原因                           |
| ------------------------------------------- | -------- | ------------------------------ |
| `query` / `chat` 直答                       | ✅       | 这段文本就是本轮最终回答       |
| `summary` 子图的 `actor` / `refine`         | ✅       | 综合报告就是最终交付物         |
| `extract` / `clarify` / `analysis` / `risk` | ❌       | 中间产物，前端只需要步骤状态   |
| `critic`                                    | ❌       | 结构化评审，不是给用户看的文本 |

有流式出口时走 `model.stream`，没有时保持 `model.invoke`：

```ts
async function runHandler(model, systemPrompt, input, onToken?) {
  const messages = [new SystemMessage(systemPrompt), new HumanMessage(input)];

  if (!onToken) {
    return messageText(await model.invoke(messages)); // 老路径
  }

  let text = "";
  const stream = await model.stream(messages); // 注意：先 await
  for await (const chunk of stream) {
    const delta = messageText(chunk);
    if (delta.length === 0) continue;
    text += delta;
    onToken(delta);
  }
  return text; // 最终仍返回完整文本，供落库 / 后续节点使用
}
```

> 为什么不在有回调时也用 `invoke` 再「假分块」？假分块既没有首字延迟收益，也无法在流到一半失败时保留已生成内容。真流式让用户在大模型思考时就看到输出。

### 23.4 回调旁路：为什么 `onToken` 不放进 State

```ts
export interface AnalysisStreamSink {
  onToken?(chunk: string): void;
  onReset?(): void;
}
```

- **不放进 State**：已经输出了多少 token 是运行期现象，不是业务数据。放进 State 会让 checkpoint / 子图合并多背一份不断增长的字符串；
- **用回调旁路**：State 只保留最终结果，图仍然可测试、可回放。

这两个回调沿着依赖链一路传下去：

```
AdvancedAnalysisService.analyze(options)
  → OrchestratorService.orchestrate(options)
    → createAnalysisGraph({ stream })
      → createSummarySubGraph(model, stream)
```

注意 `createAnalysisGraph` 里只把 `stream` 传给 summary 子图，**不**传给 analysis 子图——分析结论是中间产物。

### 23.5 Actor-Critic 与流式的冲突：为什么需要 `onReset`

`summary` 子图是「生成 → 评审 → 不通过则修订」。如果 actor 已经把初版流给了前端，critic 又打回重写，那么用户会看到「初版 + 修订版」首尾相接，像两份互相矛盾的报告。

解法是在 `refine` 开始生成前发 `reset`：

```ts
async function refineNode(state) {
  // 通知前端清空已渲染的初版
  stream?.onReset?.();

  const summary = await generateText(model, [...], onToken);
  return { summary, reviseCount: state.reviseCount + 1 };
}
```

前端的 `onReset` 只做一件事：把流式文本置空，然后继续接收修订版 token。

### 23.6 后端 SSE：命名事件 + 三道防线

新增接口 `POST /api/conversations/:id/chat/stream`，事件如下：

| 事件    | data                                    | 作用                           |
| ------- | --------------------------------------- | ------------------------------ |
| `step`  | `{ agent, status, durationMs, error? }` | 某个 Agent 节点跑完            |
| `token` | `{ content }`                           | 最终回答的增量文本             |
| `reset` | `{}`                                    | 报告被重写，前端清空已渲染内容 |
| `done`  | 完整 `AdvancedAnalysisResult`           | 本轮结束，含最终 `reply`       |
| `error` | `{ message }`                           | 建连后的异常                   |

响应头与普通 SSE 一致：

```ts
response.setHeader("Content-Type", "text/event-stream");
response.setHeader("Cache-Control", "no-cache, no-transform");
response.setHeader("Connection", "keep-alive");
response.setHeader("X-Accel-Buffering", "no"); // 禁止 Nginx 缓冲，否则会被攒着一起发
response.flushHeaders();
```

写帧时有三道防线：

```ts
function writeSseEvent(response, event, data, isClosed) {
  if (isClosed() || response.writableEnded || response.destroyed) return;
  response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}
```

`JSON.stringify` 会把换行转义，所以 `data` 永远是单行，前端可以安全地按 `\n\n` 切帧。

还有两个边界：

- **建连前**的错误（鉴权失败、会话不属于你、`input` 为空）仍然抛普通 HTTP 异常，由 Nest 正常序列化；
- **建连后**的错误不能再改状态码，只能发 `event: error`，然后 `end()`。

客户端断开时只停止推送，**不取消分析**——否则消息表会留下「用户说了但没回复」的半轮数据。

### 23.7 前端：为什么不用 `EventSource`

浏览器原生 `EventSource` 有两个硬限制：

1. 只能发 **GET**，无法携带 `input` 请求体；
2. 不能自定义 `Authorization` 头。

所以前端用 `fetch` + `ReadableStream` 读取同一套 SSE 帧：

```ts
const response = await fetch(`/api/conversations/${id}/chat/stream`, {
  method: "POST",
  headers: {
    "Content-Type": "application/json",
    Authorization: `Bearer ${token}`,
  },
  body: JSON.stringify({ input }),
});

const reader = response.body.getReader();
const decoder = new TextDecoder();
let buffer = "";

while (true) {
  const { value, done } = await reader.read();
  if (done) break;

  buffer += decoder.decode(value, { stream: true });

  // 最后一段可能只收到半帧，留到下一次 read 再拼。
  const frames = buffer.split("\n\n");
  buffer = frames.pop() ?? "";

  for (const frame of frames) handleFrame(frame);
}
```

`handleFrame` 按 `event:` 分流，`token` 追加文本、`reset` 清空、`step` 更新进度、`done` 保存最终响应、`error` 抛 `ApiError`。

### 23.8 前端 UI：打字机、步骤文案与防串台

聊天页把流式文本单独存一份 state，而不是每来一个 token 就改 `messages`：

```ts
const [streamingText, setStreamingText] = useState("");
const [activity, setActivity] = useState("");

await api.chatStream(token, conversationId, content, {
  onToken: (chunk) => setStreamingText((prev) => prev + chunk),
  onReset: () => setStreamingText(""),
  onStep: (step) => setActivity(stepText(step)),
});
```

三个细节：

1. **流式内容不落 `messages`**：它是「尚未落库的临时文本」。`done` 之后重新拉一次历史，界面与数据库自然对齐；
2. **步骤文案**：`step` 事件驱动「需求抽取完成…」「报告生成完成…」，在还没有 token 时替代转圈；
3. **防串台**：用 `activeIdRef` 保存「当前真正选中的会话」。用户在流式过程中切走时，旧请求迟到的 token / 消息会被丢弃，不会写进另一个会话的界面。

### 23.9 踩坑清单

| 现象                                 | 根因                                                    | 解决                                                     |
| ------------------------------------ | ------------------------------------------------------- | -------------------------------------------------------- |
| `for await` 报「不是异步可迭代对象」 | `model.stream()` 返回 `Promise<IterableReadableStream>` | 先 `await` 再 `for await`                                |
| 部署后不逐 token，而是一坨一起出现   | Nginx / 网关缓冲了上游响应                              | `Cache-Control: no-transform` + `X-Accel-Buffering: no`  |
| 客户端切页后服务端报 EPIPE           | 继续往已关闭的 socket 写                                | `writableEnded` / `destroyed` / `close` 三道判断         |
| 报告出现两份、前后矛盾               | refine 重写了整篇，但前端没清空初版                     | `refine` 前发 `reset` 事件                               |
| 假模型测试挂掉                       | 测试只 mock 了 `invoke`，代码却调了 `stream`            | 只在传了 `onToken` 时走 stream；测试按需补 `stream` mock |
| 切换会话后旧回复串到新会话           | 流式回调闭包捕获了旧的 `activeId`                       | 用 `activeIdRef` 对比「当前会话」后丢弃迟到事件          |

### 23.10 小结

| 概念         | 一句话                                                                  |
| ------------ | ----------------------------------------------------------------------- |
| 真流式       | `model.stream` 逐 chunk 产出，最终仍拼成完整文本用于落库                |
| 只流最终回答 | 中间 Agent 不流 token，只上报步骤，避免多路输出混杂                     |
| 回调旁路     | `onToken` / `onReset` 挂依赖链，不放 State                              |
| reset        | Critic 打回重写时先清空前端，避免两份报告首尾相接                       |
| SSE          | 命名事件 + 单行 JSON data + `\n\n` 分帧                                 |
| 前端         | `fetch + ReadableStream`，因为 EventSource 不能 POST / 带 Authorization |
| 一致性       | 流式只负责「展示」，最终以 `done` 后重新拉取的消息为准                  |

---

## 附录 A：踩坑清单

| 现象                                                                                         | 根因                                                                  | 解决                                                                             |
| -------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| 启动即报 `OPENAI_API_KEY is required`                                                        | `dotenv` 在 `AppModule` 求值之后才加载                                | 确保 `import 'dotenv/config'` 早于任何会读 env 的模块；配置读取放进 `useFactory` |
| 前端一直卡住不启动                                                                           | dev 脚本 `wait-on tcp:4001` 在等后端                                  | 先把后端（4001）拉起来，或按需调整等待目标                                       |
| `docker compose` YAML 解析失败                                                               | 缩进用了 Tab                                                          | YAML 一律用空格                                                                  |
| `/structured` 返回 500，日志里是 DeepSeek 400 `This response_format type is unavailable now` | LangChain 按「非 gpt- 模型即支持 json_schema」误判                    | 显式 `withStructuredOutput(schema, { method: 'functionCalling' })`               |
| `pipe()` 类型报错，说缺 `lc_serializable` / `transform` 等                                   | `pipe` 要求完整 `RunnableInterface`，`Pick` 不满足                    | 工厂函数参数用完整 `ChatOpenAI`                                                  |
| `for await` 报「不是异步可迭代对象」                                                         | `.stream()` 返回 `Promise<IterableReadableStream>`                    | 先 `await` 再 `for await`                                                        |
| `toolsByName.get(name).invoke()` 类型报错                                                    | 联合类型的 `.invoke` 签名不兼容                                       | 用 `switch` 按工具名分发                                                         |
| 启动日志里出现完整 `ChatOpenAI` 对象，含明文 `apiKey`                                        | 调试用的 `console.log(model)` 未清理                                  | 删掉调试输出；若日志可能外泄，轮换密钥                                           |
| `Nest can't resolve dependencies of the JwtAuthGuard (?)`                                    | AuthModule 只导出了 Guard，没导出它依赖的 JwtService / UserService    | `exports: [JwtAuthGuard, JwtModule, UserModule]` 三样都要给                      |
| 启动报 `UnknownDependenciesException`，说缺 `Object` 依赖                                    | `EmbeddingsParams` 接口被类型擦除成 `Object`，Nest 误判要注入它       | 构造函数写成无参：`constructor() { super({}); }`                                 |
| 发消息后会话列表顺序不更新                                                                   | 插入子表 `messages` 不触发父表 `Conversation.@updatedAt`              | 在 `$transaction` 里显式 `conversation.update({ updatedAt: new Date() })`        |
| `/api/memory` 写入的对话，`/api/advanced` 读不到                                             | 两个模块各注册了一份 `RunnableMemoryService`（各持一个 checkpointer） | 记忆服务只在 `AdvancedModule` 注册一份，另一个模块通过 `imports` 复用            |
| `ChatPromptTemplate` 渲染时报「缺少变量 goal」                                               | 模板里的字面量 `{ "goal": ... }` 被当成占位符                         | JSON 示例的花括号写成 `{{ }}` 转义                                               |
| 调用 `/api/embedding/*` 返回 500，日志是 `ConnectionRefused` / 超时                          | 直连 HuggingFace 下载权重被墙                                         | 设置 `HF_ENDPOINT=https://hf-mirror.com/`（已内置默认值）                        |
| 嵌入模型首次加载失败后，后续请求全部失败                                                     | 缓存的 rejected Promise 被永久复用                                    | 在 `catch` 里清空 `extractorPromise` / `storePromise` 缓存                       |
| 模型幻觉出不存在的工具名，请求中断                                                           | 模型输出属于不可信输入                                                | 统一执行入口的 `default` 分支返回 `{ error }` 而不是抛异常                       |
| 工具把文件写到 workspace 之外                                                                | 模型给出的路径不可信                                                  | `safePath` 三步校验（拒绝对路径 → resolve 归一化 → relative 判断越界）           |
| 流程里「该出确认框，模型却又给了一张表单」                                                   | 把固定跳转交给了模型，结果不确定                                      | 固定流程用确定性状态机（`UIFlowService`），模型只负责自由输入场景                |
| schema 与手写类型悄悄不一致                                                                  | 两份定义各自演进、没有约束                                            | 加编译期双向断言 `true satisfies MutuallyAssignable<A, B>`，不一致直接编译报错   |
| 前端上一轮的旧组件仍可点击                                                                   | 历史消息里的组件没有禁用                                              | 只有最后一条 assistant 消息的组件可交互（`disabled={index !== lastIndex}`）      |
| 表单空的 number 字段回传成 `NaN`                                                             | 输入过程中就把空串转成了数字                                          | 值统一暂存为 `string`，只在提交时按字段类型转换                                  |
| `<select>` 上写 `placeholder` 类型报错                                                       | `<select>` 不接受该属性                                               | 占位提示改用第一个空值 `<option>`                                                |
| 聊天页「整页滚动」而不是消息区自己滚动                                                       | flex 子项默认 `min-height: auto`，被内容撑高                          | 滚动容器外层加 `min-h-0`                                                         |
| MCP 客户端连上了，但模型完全看不到 MCP 工具                                                  | 只写了 Client，没有把工具注入编排层 / 没有合并进 `bindTools`          | `McpModule` 导出 `MCP_TOOLS` → Orchestrator → analysis 子图合并工具清单          |
| MCP Server 一连就断，客户端报非法协议帧                                                      | Server 里用 `console.log` 打了人类日志                                | stdout 只能写协议帧，日志一律 `console.error`                                    |
| 应用重启后残留 MCP 子进程                                                                    | stdio transport 拉起的进程没有回收                                    | `connect()` 失败时 `close()` + `onModuleDestroy()` 兜底                          |
| 模型调 MCP 工具时报「工具不存在」                                                            | MCP 工具名含空格 / 斜杠 / 点，与模型生成的 `tool_call` 对不上         | 桥接时清洗成 `[a-zA-Z0-9_-]`，并加前缀隔离重名                                   |
| 流式接口仍然一次性返回整段                                                                   | 没传 `onToken`（走了 `invoke`）或 `model.stream` 没有 `await`         | 有回调才走 `stream`；先 `await` 再 `for await`                                   |
| 部署到 Nginx 后逐 token 变成「一坨」                                                         | 反向代理缓冲了上游 SSE                                                | `Cache-Control: no-transform` + `X-Accel-Buffering: no`                          |
| 流式过程中切会话，旧回复串到新会话                                                           | 回调闭包捕获了旧的 `activeId`                                         | 用 `activeIdRef` 对比当前会话，丢弃迟到事件                                      |
| Critic 打回后，界面上出现两份报告                                                            | refine 重写了整篇，但前端没有清空初版                                 | refine 前发 `reset` 事件，前端清空流式文本                                       |

---

## 附录 B：接口总览

`LlmController` 前缀 `/api/langchain`（教学用，演示各种调用方式）：

| 路由                    | 作用                                   |
| ----------------------- | -------------------------------------- |
| `POST /invoke`          | 单次调用，返回文本                     |
| `POST /stream`          | SSE 流式返回                           |
| `POST /batch`           | 批量调用，返回文本数组                 |
| `POST /prompt-preview`  | 只渲染提示词，不调模型                 |
| `POST /prompt-to-model` | 渲染提示词后交给模型                   |
| `POST /chain-invoke`    | LCEL 链：`invoke`                      |
| `POST /chain-stream`    | LCEL 链：`stream`                      |
| `POST /chain-batch`     | LCEL 链：`batch`                       |
| `POST /structured`      | 结构化输出（zod schema 约束）          |
| `POST /tool-bind`       | 只绑定工具，返回模型的调用意图         |
| `POST /tool-loop`       | 完整工具调用循环，直到模型给出最终答案 |

`AppController`（面向业务的真实接口）：

| 路由                        | 作用                                               |
| --------------------------- | -------------------------------------------------- |
| `GET /health`               | 健康探针                                           |
| `GET /hello`                | 共享包 + 前后端连通性验证                          |
| `POST /requirement/extract` | **前端页面调用的接口**，请求体 `{ input: string }` |

`AuthController` 前缀 `/api/auth`（注册/登录；`/me` 需 Bearer Token）：

| 路由             | 作用                                          |
| ---------------- | --------------------------------------------- |
| `POST /register` | 注册并直接返回 token（注册即登录）            |
| `POST /login`    | 校验账号密码，返回 token 与用户信息           |
| `GET /me`        | 用当前 token 换回用户信息（也用于校验有效性） |

`ConversationController` 前缀 `/api/conversations`（全部需登录，类级 `@UseGuards(JwtAuthGuard)`）：

| 路由                    | 作用                                                                  |
| ----------------------- | --------------------------------------------------------------------- |
| `POST /`                | 创建会话，body 可选 `{ title }`（缺省「新对话」）                     |
| `GET /`                 | 当前用户的会话列表（最近活跃在前）                                    |
| `GET /:id/messages`     | 读取指定会话的消息历史（时间正序）                                    |
| `POST /:id/chat`        | 在指定会话发送一轮消息，返回完整助手回复（非流式）                    |
| `POST /:id/chat/stream` | 同一套链路，用 SSE 推送 `step` / `token` / `reset` / `done` / `error` |
| `POST /:id/action`      | 回传会话内 UI 组件操作，推进交互状态机                                |
| `DELETE /:id`           | 删除会话（级联删除其下所有消息）                                      |

第四章高级能力（路由前缀各不相同）：

| 路由                                    | 作用                                                                    |
| --------------------------------------- | ----------------------------------------------------------------------- |
| `POST /api/memory/chat`                 | 内存记忆对话，body `{ sessionId, input, mode? }`                        |
| `GET /api/memory/history/:sessionId`    | 查看某会话记住的全部消息                                                |
| `DELETE /api/memory/history/:sessionId` | 清除某会话的记忆                                                        |
| `POST /api/files/chat`                  | 文件/业务工具闭环，body `{ input }`，返回 `{ answer, steps, executed }` |
| `POST /api/embedding/embed`             | 文本 → 向量，返回 `{ text, dimension, vector }`                         |
| `POST /api/embedding/store`             | 写入向量库，body `{ texts }`，返回写入条数                              |
| `POST /api/embedding/search`            | 语义检索，body `{ query, k? }`，返回带分数的结果                        |
| `POST /api/agents/orchestrate`          | 多 Agent 固定编排，body `{ input }`，返回 `OrchestratorResult`          |

> 统一分析入口不再单独暴露：`AdvancedAnalysisService` 由 `POST /api/conversations/:id/chat`（及其 `/chat/stream`）调用，详见第 17 章「后续演进」。

UI 交互协议已并入会话：**不再有独立的 `/api/ui-chat` 路由**。组件随 assistant 消息的 `metadata.components` 一起落库、一起回放，用户操作统一走 `POST /api/conversations/:id/action`。

文档 RAG 与任务事件（均需登录，`userId` 一律来自 JWT）：

| 路由                              | 作用                                                           |
| --------------------------------- | -------------------------------------------------------------- |
| `POST /api/documents/upload`      | `multipart/form-data` 上传，字段名 `file`（10MB、MIME 白名单） |
| `POST /api/documents/:id/process` | 触发解析/分块/向量化，返回 202，进度通过任务事件推送           |
| `GET /api/documents`              | 当前用户的文档列表                                             |
| `GET /api/documents/:id`          | 文档详情（含状态）                                             |
| `DELETE /api/documents/:id`       | 删除文档与物理文件（分片级联清理）                             |
| `GET /api/tasks/history`          | 分页查询任务历史 `?page=&pageSize=`                            |
| `GET /api/tasks/:taskId`          | 某任务的完整事件序列（正序，便于回放）                         |
| `GET /api/sse/tasks`              | SSE 长连接，实时推送当前用户的文档处理任务事件                 |

---

## 附录 C：常用命令

```bash
# 同时启动后端(4001) + 前端(3002)
bun run dev

# 只启动后端 / 只启动前端
bun run dev:chat
bun run dev:chat-web

# 在 services/chat 目录下
bun run build      # nest build（tsc 编译）
bun run test       # vitest 单元测试（不发真实模型请求）
bun run typecheck  # tsc --noEmit -p tsconfig.build.json（只查 src）
bun run lint       # oxlint --type-aware

# 在仓库根目录
bun run typecheck  # turbo 跑所有包的 typecheck
bun run lint       # turbo 跑所有包的 lint

# 在 services/chat 目录下 —— 数据库
bun run db:migrate   # prisma migrate dev（改 schema 后生成并应用迁移）
bun run db:generate  # prisma generate（重新生成 src/generated/prisma）

# 在 clients/chat-web 目录下
bun run typecheck    # tsc --noEmit（新环境先执行 bunx next typegen 生成路由类型）
bun run build        # next build（Turbopack）

# 手工验证接口（无需登录）
curl -X POST localhost:4001/requirement/extract \
  -H "Content-Type: application/json" \
  -d '{"input":"用户注册时必须绑定手机号，密码至少8位"}'

# 登录拿 token，再用 token 调受保护接口
curl -X POST localhost:4001/api/auth/login \
  -H "Content-Type: application/json" \
  -d '{"username":"admin","password":"admin123"}'

curl localhost:4001/api/conversations \
  -H "Authorization: Bearer <accessToken>"

# 流式聊天：-N 关闭 curl 自己的缓冲，才能看到逐 token 输出
curl -N -X POST localhost:4001/api/conversations/<conversationId>/chat/stream \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer <accessToken>" \
  -d '{"input":"分析需求：做一个订单管理模块，支持退款和导出"}'

# MCP 握手 + 工具桥接（不需要启动整个应用，详见第 22.7 节）
# 在 services/chat 目录下执行对应的 bun -e 脚本，输出 4 个 mcp_* 工具名即成功

# UI 交互协议：组件随会话消息返回，用户操作走 /action
curl -X POST localhost:4001/api/conversations/<conversationId>/action \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer <accessToken>" \
  -d '{"action":{"type":"confirmation","componentId":"submit-analysis","confirmed":true}}'
```

---

## 一句话总结每一层

| 层         | 一句话                                                                                                  |
| ---------- | ------------------------------------------------------------------------------------------------------- |
| 配置       | 参数进 YAML、密钥进 `.env`，启动期就校验，别等运行时                                                    |
| 模型       | 全项目只有一个 `new ChatOpenAI` 的地方                                                                  |
| DI         | 用 `Symbol` 当 token，用 `useFactory` 延迟到容器启动再读配置                                            |
| 提示词     | 常量管文案，`ChatPromptTemplate` 管结构，`{input}` 管填充                                               |
| 链         | `pipe` 把「模板 → 模型 → 解析器」串起来，输入输出类型自动衔接                                           |
| 结构化输出 | zod 定义 schema，一份定义同时提供运行时校验和编译期类型                                                 |
| 工具调用   | 模型只「说要调什么」，执行权永远在服务端；结果用 `ToolMessage` 回填                                     |
| 接口       | Controller 只做搬运，业务逻辑在 Service                                                                 |
| 测试       | 用假模型替换真模型，测试永远离线                                                                        |
| 认证       | 密码用 scrypt + 随机盐，token 只放 userId；Guard 验签、`@CurrentUser()` 取值                            |
| 持久化     | 会话/消息落 PostgreSQL，写消息用事务同步 touch 会话 `updatedAt`                                         |
| 记忆       | LangGraph 的 StateGraph + checkpointer，`thread_id` 隔离会话；发模型前按 token 预算裁剪                 |
| 文件工具   | 有副作用的工具必须自建沙箱；错误以数据返回让模型自我纠正                                                |
| 向量检索   | 面向 `Embeddings` 接口编程，本地模型可无缝替换为 OpenAI 或 pgvector                                     |
| 多 Agent   | 固定编排 + 澄清闸门 + 并行；模型输出是不可信输入，必须校验并兜底                                        |
| 统一分析   | Service 做聚合（编排 → 落盘 → 写回记忆），Controller 只转发                                             |
| 前端       | 全局 AuthProvider 管登录态，统一 API 客户端管路径/鉴权/错误；乐观更新 + 竞态防护                        |
| UI 协议    | 类型给人看、zod 给运行时用，两者用编译期双向断言绑死；`discriminatedUnion` 按 `type` 精确分发           |
| UI 生成    | schema 管「怎么填」、提示词管「填哪个」；固定流程跳转交给确定性状态机，不交给模型                       |
| UI 渲染    | `ComponentRenderer` 把 `type` 映射成 React 组件；容器把文本与 UI 操作两条通道汇到同一份状态             |
| 状态图     | `StateGraph` 把「分叉 + 循环」显式建图：意图路由分叉、ReAct 循环、Critic-Refine 循环各自封成子图        |
| MCP        | 外部工具用统一协议接入：Client 拉起 Server、`listTools` 缓存、桥接成 LangChain 工具后与内置工具合并绑定 |
| 流式       | `model.stream` → 回调旁路 → SSE 命名事件 → 前端打字机；只流最终回答，refine 前发 reset                  |
