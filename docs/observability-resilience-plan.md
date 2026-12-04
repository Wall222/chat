# 错误兜底与可观测体系技术方案

> 目标服务：[services/chat](../services/chat)
> 适用范围：多 Agent 分析链路（`/api/conversations/:id/chat`、`/chat/stream`）、文档任务、SSE 推送。
> 原则：**不改变业务编排语义**，只在边界处增加超时、降级、错误契约、追踪与持久化。

---

## 1. 目标

把当前的「点状兜底 + 过程可见」升级为三层能力：

| 优先级 | 能力 | 交付结果 |
| --- | --- | --- |
| P0 | 错误兜底与恢复 | 出错有明确分类、超时有上限、Deep Agent 失败自动回退、异常有统一出口、服务端能定位 |
| P1 | 可观测 | LangSmith 全链路 LLM 追踪（生产采样脱敏）、请求/服务追踪、结构化日志、token 与延迟指标、健康检查 |
| P2 | 运营与审计 | 每次分析可回放（steps/usage/error 落库）、成本统计、告警与看板、保留策略 |

非目标：

- 不引入消息队列、不拆分微服务；
- 不改变 `OrchestratorResult` / `AdvancedAnalysisResult` 的既有字段语义（只做可选扩展）；
- 不把 prompt / 用户原文默认发往第三方（隐私默认关闭）。

---

## 2. 现状结论

已存在但零散：

- 分类器关键词降级、编排顶层 `failed + manual_review`、节点级 `steps`、循环硬上限、MCP 连接失败降级、SSE `emit` 不抛错、文档异步任务写 `error` 状态。

缺口：

- `OrchestratorService` 顶层 `catch` 丢弃 error，不记日志；
- 无全局异常过滤器，非流式接口异常直接 500；
- Deep Agent 失败不会回退内置 ReAct 子图；
- 没有 LLM 超时/总预算控制；
- `@nestjs/observe` 已安装并注册，但 `appKey/appSecret` 是占位符，且 `main.ts` 没有传 `ObserveInstrument`，实际未上报；
- 没有接入 LangSmith，LangGraph 主图/子图内部的 run 树、prompt、工具参数不可见；
- 没有 token 用量、模型延迟、失败率指标；
- 图内部使用 `console.log`，没有 traceId 贯穿，敏感内容可能进 stdout；
- `steps` 不落库，事后无法回放。

---

## 3. 总体设计

```text
HTTP / SSE
  │
  ├─ RequestContext（requestId/traceId）+ 全局异常过滤器
  │
  ├─ Controller
  │     └─ AdvancedAnalysisService
  │           ├─ runId 生成、总预算（AbortSignal.timeout）
  │           ├─ 检索：失败降级为空上下文
  │           ├─ OrchestratorService
  │           │     ├─ 结构化日志（runId/conversationId/intent/steps）
  │           │     └─ LangGraph 主图
  │           │           ├─ analysisStep：Deep Agent ──失败──> 内置 ReAct 子图
  │           │           └─ summaryStep：Critic-Refine 子图
  │           └─ MessageService + AnalysisRunService（best-effort 落库）
  │
  └─ Telemetry
        ├─ LangSmith：主图/子图/节点/模型/工具调用链（开发全量、生产采样并脱敏）
        ├─ @nestjs/observe：HTTP/服务/DB/定时任务 span、错误、日志关联、指标
        ├─ LangChain Callback：token 用量、模型延迟（同时供 Observe 指标）
        └─ 自定义指标：分析成功率、回退率、SSE 连接数
```

分层职责：

| 层 | 职责 | 不做什么 |
| --- | --- | --- |
| HTTP 边界 | 参数校验、异常 → 统一错误体、requestId | 不写业务兜底 |
| 业务服务 | 降级策略（检索、Deep→ReAct）、runId、预算 | 不直接拼 HTTP 响应 |
| 编排层 | 记录节点步骤、失败语义、日志 | 不依赖 trace 实现 |
| 图内部 | 保持纯函数；通过回调上报观测 | 不直接读 env / 不 new Logger |
| 遥测层 | span / metrics / log / run 落库 | 失败不影响主流程 |

---

## 4. 技术选型

### 4.1 主方案：LangSmith（LLM 层）+ `@nestjs/observe`（服务层）

两层各司其职，缺一不可：

| 能力 | LangSmith | `@nestjs/observe` |
| --- | --- | --- |
| 主图/子图/节点/工具调用链 | 原生支持 LangGraph/LangChain | 只能看到 Service 方法边界 |
| prompt / completion 内容 | 支持（可按环境脱敏） | 不采集 |
| HTTP / DB / 定时任务 span | 不覆盖 | 自动覆盖 |
| 日志关联、错误聚合 | 部分（LLM run 级） | 完整 |
| 指标与告警 | 不覆盖服务指标 | counter/summary/gauge |
| 部署形态 | SaaS 或自托管 | SaaS |

选择理由：

- LangSmith 是唯一能直接看到「分类器 → 抽取 → 澄清 → ReAct 子图 → Critic 子图」内部每一步 prompt、工具参数与 token 的方案；
- `@nestjs/observe` 已经在 [package.json](../services/chat/package.json#L39) 中，负责 LLM 之外的服务层观测；
- 两者通过 `runId / conversationId` 元数据互相关联，不重复建设。

### 4.2 环境策略：开发全量、生产采样且脱敏

| 环境 | 采样率 | 输入/输出 | 说明 |
| --- | --- | --- | --- |
| development | 100% | 原文保留 | 调试 prompt、复现子图问题 |
| staging | 100% | 原文保留或轻量脱敏 | 与生产同构的回归验证 |
| production | 默认 5%（可调） | 只保留结构，正文脱敏 | 控制成本与隐私风险 |

生产脱敏不是「关闭追踪」，而是：

- 保留 run 树、节点名、模型名、耗时、token、错误码、工具名；
- 把消息 `content`、工具参数值、报告正文替换为 `[REDACTED len=N]`；
- 用户 id 做哈希，只保留不可逆短摘要；
- 密钥类字符串按正则兜底（`sk-*`、`Bearer *`、JWT、私钥块）。

### 4.3 备选（不默认采用）

| 方案 | 适用 | 不默认采用的原因 |
| --- | --- | --- |
| OpenTelemetry + Collector | 需要厂商中立、多语言 | 需要额外基础设施与 exporter 配置；LLM 语义需自行建模 |
| Langfuse / Phoenix | 需要开源自托管 LLM 观测 | 与 LangSmith 能力重叠；需要自运维存储与 UI |
| Sentry | 以错误为中心 | 与 Observe 的 trace/metrics 能力重叠 |

方案保留替换点：业务代码只依赖自定义 `TelemetryService` 接口，底层可替换为 OTel 或其它 LLM 观测后端。

---

## 5. P0：错误兜底与恢复

### 5.1 统一错误分类

新增 `src/common/resilience/errors.ts`：

```ts
export type ErrorCategory =
  | 'timeout'
  | 'rate_limit'
  | 'auth'
  | 'invalid_request'
  | 'upstream_unavailable'
  | 'internal';

export interface ClassifiedError {
  code: string;          // 稳定错误码，供前端/日志使用
  category: ErrorCategory;
  retryable: boolean;
  httpStatus: number;
  safeMessage: string;   // 可直接返回给用户的文案
}

export function classifyError(error: unknown): ClassifiedError;
```

判定规则：

| 来源 | 判定 | code | retryable |
| --- | --- | --- | --- |
| `AbortError` / `TimeoutError` / `signal.aborted` | 超时 | `UPSTREAM_TIMEOUT` | 是 |
| HTTP 429 / `Retry-After` | 限流 | `RATE_LIMITED` | 是 |
| HTTP 401 / 403 | 鉴权 | `UPSTREAM_AUTH_FAILED` | 否 |
| HTTP 400 / 422 | 请求非法 | `INVALID_MODEL_REQUEST` | 否 |
| HTTP 5xx / `ECONNRESET` / `ETIMEDOUT` / `EAI_AGAIN` | 上游不可用 | `UPSTREAM_UNAVAILABLE` | 是 |
| 其余 | 内部错误 | `INTERNAL_ERROR` | 否 |

安全文案不包含上游 URL、模型名、堆栈、用户输入。

### 5.2 超时与重试

配置（`config/langchain.yaml` 新增）：

```yaml
resilience:
  llmTimeoutMs: 60000
  llmMaxRetries: 2
  requestTimeoutMs: 180000
  streamIdleTimeoutMs: 30000
  deepAnalysisFallback: true
```

落地：

1. **模型级超时**：[model.factory.ts](../services/chat/src/llm/model.factory.ts) 构造 `ChatOpenAI` 时传：
   ```ts
   new ChatOpenAI({
     // ...
     timeout: config.resilience.llmTimeoutMs,
     configuration: {
       baseURL: keys.openaiBaseUrl,
       maxRetries: config.resilience.llmMaxRetries,
     },
   });
   ```
   重试交给 OpenAI SDK，避免与业务层重试叠加造成重复计费。
2. **请求总预算**：`AdvancedAnalysisService.analyze` 创建 `AbortSignal.timeout(config.resilience.requestTimeoutMs)`，通过 `OrchestrateOptions.signal` 传给 `graph.invoke(state, { signal })`；超时归类为 `UPSTREAM_TIMEOUT`。
3. **流式空闲超时**：SSE 层记录最后一次 token 时间，超过 `streamIdleTimeoutMs` 无新 token 则结束流并发送 `error` 事件。
4. **不重试已产生副作用的步骤**：写消息、发任务事件属于“已提交事实”，不参与自动重试。

### 5.3 Deep Agent 失败自动回退

当前 [requirement-analysis-graph.ts](../services/chat/src/llm/graph/requirement-analysis-graph.ts#L412-L428)：

```ts
if (analysisRunner) return analysisRunner(state.messages);
```

改为“Deep 优先、ReAct 兜底”：

```ts
if (analysisRunner) {
  try {
    const result = await analysisRunner(state.messages);
    return { ...result, analysisSource: 'deep' };
  } catch (error) {
    onAnalysisFallback?.(error);
    // 继续走下面的内置子图
  }
}

const result = await analysisSubGraph.invoke({ ... });
return {
  analysisResult: result.analysisResult,
  toolLoopCount: result.toolLoopCount,
  analysisSource: analysisRunner ? 'react_fallback' : 'react',
};
```

配套状态字段：

```ts
analysisSource: Annotation<'deep' | 'react' | 'react_fallback'>({
  reducer: (_previous, next) => next,
  default: () => 'react',
}),
```

开关：`features.deepAnalysis` 只决定“是否尝试 Deep”，是否回退由 `resilience.deepAnalysisFallback` 控制。

### 5.4 编排层日志与错误契约

[orchestrator.service.ts](../services/chat/src/llm/agents/orchestrator.service.ts#L252-L264)：

- 注入 `Logger`；
- `catch (error)` 记录：`runId`、`conversationId`、`intent`、`steps`、`classifyError(error)`；
- 返回值新增可选字段：

```ts
export interface OrchestratorErrorInfo {
  code: string;
  category: string;
  retryable: boolean;
  message: string; // 安全文案
}

export interface OrchestratorResult {
  // ...既有字段
  error?: OrchestratorErrorInfo;
  analysisSource?: 'deep' | 'react' | 'react_fallback';
}
```

`OrchestrateOptions` 增加：

```ts
runId?: string;
conversationId?: string;
signal?: AbortSignal;
```

### 5.5 全局异常过滤器

新增 `src/common/filters/all-exceptions.filter.ts`：

```ts
@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  catch(error: unknown, host: ArgumentsHost): void {
    // 1) HttpException 保留状态码；其余一律 500
    // 2) classifyError 生成 code / safeMessage
    // 3) logger.error 记录完整堆栈与 traceId/requestId
    // 4) 响应体不返回堆栈
  }
}
```

统一响应：

```json
{
  "code": "UPSTREAM_TIMEOUT",
  "message": "分析服务暂时不可用，请稍后重试",
  "requestId": "0193...",
  "timestamp": "2026-11-19T09:00:00.000Z"
}
```

注册方式：`AppModule` 里 `{ provide: APP_FILTER, useClass: AllExceptionsFilter }`（可注入 Logger / Telemetry，避免在 `main.ts` 手工 new）。

SSE 场景：响应头已发出，不能改状态码；`error` 事件载荷扩展为 `{ code, message, retryable, requestId }`。

### 5.6 检索失败降级

[advanced-analysis.service.ts](../services/chat/src/llm/advanced-analysis.service.ts#L148-L152) 的 `similaritySearch` 失败时：

- 记录 `warn`（含 conversationId、错误分类）；
- `retrievedDocuments = []`，继续分析；
- 返回结果中保持空数组，让前端/日志能看出“这次没有参考文档”。

历史读取失败不降级：没有历史会导致多轮语义错误，直接以 `SERVICE_UNAVAILABLE` 失败。

### 5.7 P0 文件清单

新增：

- `src/common/resilience/errors.ts`
- `src/common/resilience/resilience.module.ts`
- `src/common/filters/all-exceptions.filter.ts`

修改：

- `src/config/load-langchain-config.ts` / `config/langchain.yaml`
- `src/llm/model.factory.ts`
- `src/llm/agents/orchestrator.service.ts`
- `src/llm/advanced-analysis.service.ts`
- `src/llm/graph/requirement-analysis-graph.ts`
- `src/conversation/conversation.controller.ts`
- `src/app.module.ts`

---

## 6. P1：可观测体系

### 6.1 修正 `@nestjs/observe` 接入

1. `main.ts`：

```ts
const app = await NestFactory.create(AppModule, {
  instrument: ObserveInstrument,
});
```

2. `app.module.ts`：凭证改环境变量，并做条件启用：

```text
OBSERVE_APP_KEY
OBSERVE_APP_SECRET
OBSERVE_SERVICE_ID=chat
OBSERVE_ENDPOINT（可选，自建 collector）
OBSERVE_SAMPLE_RATE（可选，默认 1）
```

没有凭证时不要用占位符注册（否则每个批次 401 被丢弃，还制造噪声），改为提供 no-op `TelemetryService`。

3. 推荐配置：

```ts
ObserveModule.forRoot({
  appKey: process.env.OBSERVE_APP_KEY!,
  appSecret: process.env.OBSERVE_APP_SECRET!,
  serviceId: process.env.OBSERVE_SERVICE_ID ?? 'chat',
  tracesSampleRate: Number(process.env.OBSERVE_SAMPLE_RATE ?? 1),
  forwardLogs: true,
  runtimeMetrics: true,
  http: {
    ignore: ['/health', '/hello'],
    capture: { slowerThanMs: 3000 },
    getUserId: (req) => req.user?.userId ?? 'anonymous',
  },
  outgoing: { database: true, http: true },
});
```

### 6.2 LangSmith 接入（开发全量 / 生产采样脱敏）

依赖：显式声明 `langsmith@^0.11.0`（目前只是 `@langchain/core` 的间接依赖，Service 里不能直接 `import`，必须提升为直接依赖），并从 `@langchain/core/tracers/tracer_langchain` 引入 `LangChainTracer`。

新增 `src/common/observability/langsmith-tracing.service.ts`：

```ts
import { Client } from 'langsmith';
import { LangChainTracer } from '@langchain/core/tracers/tracer_langchain';

@Injectable()
export class LangSmithTracingService {
  private readonly tracer?: LangChainTracer;

  constructor(@Inject(LANGCHAIN_CONFIG) config: LangChainConfig) {
    const opts = config.observability.langsmith;
    if (!opts.enabled || !process.env.LANGSMITH_API_KEY) return;

    const client = new Client({
      apiKey: process.env.LANGSMITH_API_KEY,
      apiUrl: process.env.LANGSMITH_ENDPOINT,
      tracingSamplingRate: opts.samplingRate,
      hideInputs: opts.redaction === 'mask' ? maskRunPayload : false,
      hideOutputs: opts.redaction === 'mask' ? maskRunPayload : false,
      hideMetadata: opts.redaction === 'mask' ? maskRunMetadata : false,
      // 错误信息同样过一遍密钥/证件号正则，避免堆栈里带出连接串或 key
      anonymizer: redactSecrets,
    });

    this.tracer = new LangChainTracer({
      client,
      projectName: opts.project,
    });
  }

  /** 生成 graph.invoke 的运行时配置；未启用时返回空 callbacks。 */
  runConfig(meta: {
    runId: string;
    conversationId: string;
    intent?: string;
    userId: string;
  }) {
    return {
      callbacks: this.tracer ? [this.tracer] : [],
      runName: 'requirement-analysis',
      tags: ['chat', 'analysis', process.env.NODE_ENV ?? 'development'],
      metadata: {
        runId: meta.runId,
        conversationId: meta.conversationId,
        intent: meta.intent,
        userIdHash: hashUserId(meta.userId),
      },
    };
  }
}
```

关键约束：

1. **不要重复挂 tracer**：`LangChainTracer` 的 `name` 是 `langchain_tracer`，编排层传入后，LangChain 不会再从 env 自动追加一个。
2. **callbacks 合并**：`graph.invoke` 的 callbacks 为 `[usageCallback, ...langsmith.runConfig().callbacks]`，LangSmith 负责 run 树，`LlmUsageCallback` 负责 Observe 指标，两者互不替代。
3. **子图传播**：先验证 AsyncLocalStorage 是否把 callback 带进手工 `subgraph.invoke()`；若没有，节点签名改为 `(state, config)` 并透传 `config`。
4. **未配置 key 时完全 no-op**：不初始化 Client、不产生网络请求、不报错。

环境与采样：

| 环境 | `LANGSMITH_PROJECT` | 采样率 | `LANGSMITH_REDACTION` |
| --- | --- | --- | --- |
| development | `chat-analysis-dev` | `1` | `none` |
| staging | `chat-analysis-staging` | `1` | `none` 或 `mask` |
| production | `chat-analysis-prod` | `0.05`（可调） | `mask` |

```text
LANGSMITH_TRACING=true
LANGSMITH_API_KEY=...
LANGSMITH_PROJECT=chat-analysis-dev
LANGSMITH_ENDPOINT=（可选，自托管/私有化时填写）
LANGSMITH_TRACING_SAMPLING_RATE=1
LANGSMITH_REDACTION=none|mask
```

`tracingSamplingRate` 在 LangSmith 0.11 中按 run id 做确定性采样，同一请求重放不会出现“这次有、下次没有”的抖动。

脱敏规则（`redaction=mask`）：

| 字段 | 处理 |
| --- | --- |
| 消息 `content`、`pageContent`、`input`、`output`、`text` | 替换为 `[REDACTED len=N]` |
| `role` / `type` / `name` / `model` / `tool_calls[].name` | 保留，用于还原调用结构 |
| 工具参数值（`args` 的叶子值） | 替换为 `[REDACTED]`，保留参数名 |
| `userId` | SHA-256 截断 8 位，只用于聚合 |
| `runId` / `conversationId` / `intent` / `node` | 保留（UUID 不含业务语义） |
| 错误 message / stack | 过正则：`sk-*`、`Bearer *`、JWT、PEM、手机号、邮箱、URL 中的 token |
| 其它未知字段 | 默认不原样透传；只保留白名单字段 |

失败策略：

- 脱敏函数抛错时，**丢弃该 payload**，不降级为发送原文；
- 不设置 `LANGSMITH_ALLOW_UNPROCESSED_PAYLOADS`（默认 fail-closed）；
- 生产日志只记录 `masked=true/false`，不记录被脱敏的内容。

验收标准：

- 开发环境：一次 analyze 请求在 LangSmith 中能看到 `classifier → extract → clarify → analysis → risk → summary` 完整 run 树，prompt 可见。
- 生产环境：同一条 trace 只剩结构、耗时、token 与错误码，`content` 为 `[REDACTED len=N]`，无手机号/密钥/原始需求文本。
- 采样率生效：按 run id 稳定采样，约 5% 请求出现 trace。

### 6.3 LLM token 与延迟采集

新增 `src/common/observability/llm-usage.callback.ts`：

```ts
export class LlmUsageCallback extends BaseCallbackHandler {
  name = 'LlmUsageCallback';

  async handleLLMEnd(output: LLMResult, runId: string): Promise<void> {
    // token 来源优先级：
    // 1) output.llmOutput?.tokenUsage
    // 2) output.generations[*][0].message.usage_metadata
    // 缺失则跳过，不估算
  }

  async handleLLMError(error: Error, runId: string): Promise<void> {
    // 记录 llm_calls_total{status='error'}
  }
}
```

挂载方式：

- 与 LangSmith 共用一次 invoke 配置：`callbacks: [usage, ...langsmith.runConfig(...).callbacks]`，`metadata` 同时带上 `runId/conversationId`；
- LangSmith 负责 run 树与内容（按环境脱敏），`LlmUsageCallback` 只负责把 token/延迟写进 Observe 指标，两者职责不重叠；
- 若验证发现手工 `subgraph.invoke()` 未继承 callback：给节点函数加 `(state, config)` 第二参数，并在子图 `invoke` 时透传 `config`；
- 兜底：用 Proxy 包装 `ChatOpenAI` 的 `invoke/stream/batch/bindTools`，统一注入 callbacks。

验收标准：一次 analyze 请求能在指标里看到 `extract/clarify/analysis/risk/summary` 五次模型调用（含 `query/chat` 分支）的 token 与耗时。

### 6.4 结构化日志与脱敏

1. 图内部不再直接 `console.log`：`AnalysisGraphDeps` 增加可选：

   ```ts
   log?: (event: {
     level: 'debug' | 'warn' | 'error';
     node?: string;
     message: string;
     fields?: Record<string, unknown>;
   }) => void;
   ```

   `OrchestratorService` 注入 `Logger` 后实现该回调，日志自动带 `runId/conversationId`。
2. 移除敏感内容：`[Critic] pass=..., critique=...` 只保留 `pass/reviseCount`，不打印 critique 正文。
3. 统一日志字段：

   ```json
   {
     "level": "error",
     "msg": "analysis step failed",
     "traceId": "...",
     "runId": "...",
     "conversationId": "...",
     "node": "risk",
     "code": "UPSTREAM_TIMEOUT"
   }
   ```

4. 依赖 Observe 的 `attachTraceIdToLogs: true`；未启用 Observe 时，用轻量 `RequestContextMiddleware` 生成 `x-request-id` 并写入 `AsyncLocalStorage`，日志从上下文取值。

### 6.5 指标清单

使用 `TracerService.counter/summary/gauge`，标签必须是有界枚举：

| 指标 | 类型 | 标签 | 用途 |
| --- | --- | --- | --- |
| `chat_llm_calls_total` | counter | `node, model, status` | 模型调用量与失败率 |
| `chat_llm_tokens_total` | counter | `model, kind(prompt/completion)` | token 成本 |
| `chat_llm_latency_ms` | summary | `node, model` | 模型延迟 P50/P95 |
| `chat_analysis_runs_total` | counter | `intent, status, source` | 分析结果分布 |
| `chat_analysis_duration_ms` | summary | `intent` | 端到端耗时 |
| `chat_analysis_fallbacks_total` | counter | `from, to, reason` | Deep→ReAct 回退率 |
| `chat_sse_connections` | gauge | `-` | 在线流式连接数 |

接入点：

- `onNodeRun`：记录节点耗时、失败次数；
- `onAnalysisFallback`：回退计数；
- `LlmUsageCallback`：token 与模型延迟；
- `SseService` 连接建立/关闭：gauge 增减。

### 6.6 健康检查

拆分存活与就绪：

- `GET /health/live`：进程存活，返回 `{ status: 'ok' }`，不访问外部依赖；
- `GET /health/ready`：
  - PostgreSQL `SELECT 1`（1s 超时）；
  - 模型配置存在（env 齐备）；
  - MCP 工具数量（已连接即可，不发起调用）。

任一关键依赖失败返回 503，供容器编排摘流。

### 6.7 P1 文件清单

新增：

- `src/common/observability/observability.module.ts`
- `src/common/observability/telemetry.service.ts`（no-op 与 Observe 两个实现）
- `src/common/observability/langsmith-tracing.service.ts`
- `src/common/observability/langsmith-redaction.ts`
- `src/common/observability/llm-usage.callback.ts`
- `src/common/observability/metrics.ts`
- `src/common/http/request-context.middleware.ts`

修改：

- `package.json`（显式声明 `langsmith`）
- `src/main.ts`
- `src/app.module.ts`
- `src/config/load-langchain-config.ts` / `config/langchain.yaml`
- `src/llm/agents/orchestrator.service.ts`
- `src/llm/graph/requirement-analysis-graph.ts`
- `src/llm/graph/analysis-subgraph.ts`
- `src/llm/graph/summary-subgraph.ts`
- `src/sse/sse.service.ts`
- `src/app.controller.ts` / `src/app.service.ts`

---

## 7. P2：运行记录、成本与告警

### 7.1 `analysis_runs` 表

```prisma
model AnalysisRun {
  id                 String   @id @default(uuid())
  conversationId     String
  userId             String
  traceId            String?
  status             String   // completed | need_clarification | failed
  intent             String?
  analysisSource     String?  // deep | react | react_fallback
  steps              Json     // AnalysisStep[]，含 agent/status/durationMs/error
  error              Json?    // { code, category, retryable, message }
  usage              Json?    // { promptTokens, completionTokens, totalTokens, costUsd }
  durationMs         Int
  userMessageId      String?
  assistantMessageId String?
  createdAt          DateTime @default(now())
  finishedAt         DateTime?

  @@index([conversationId, createdAt])
  @@index([status, createdAt])
  @@map("analysis_runs")
}
```

注意：

- `steps` 用 JSON 而不是子表：一次读写、量小、无需跨 run 聚合；
- 不复制 `report` 全文（`messages` 表已有），避免双份存储；
- `error.message` 只存安全文案，堆栈只进日志。

### 7.2 写入与查询

生命周期：

1. `AdvancedAnalysisService.analyze` 生成 `runId`；
2. 开始写一条 `status='running'`（best-effort，失败仅告警）；
3. 分析结束（成功或失败）更新 `status/steps/error/usage/durationMs/finishedAt`；
4. 写入消息后回填 `userMessageId/assistantMessageId`。

约束：

- 任何 run 写入失败都不能影响主流程；
- 进程崩溃会留下 `running` 记录，由清理任务标记为 `abandoned`（超过 30 分钟未结束）。

查询接口：

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/conversations/:id/runs?limit=20` | 某会话最近运行记录（归属校验） |
| GET | `/api/runs/:runId` | 单次完整记录（steps/usage/error） |

返回字段不包含 prompt、文档正文、报告全文。

### 7.3 成本与保留

- 模型价格配置（可选）：

  ```yaml
  llm:
    pricing:
      inputPer1k: 0.0005
      outputPer1k: 0.0015
  ```

- `usage.costUsd = prompt/1000*inputPer1k + completion/1000*outputPer1k`；
- 指标 `chat_llm_cost_usd_total{model}` 同步累加；
- 保留策略：`@Cron` 每天删除 90 天前记录；`analysis_runs` 只保留摘要，不保留大文本。

### 7.4 告警与看板

| 告警 | 条件 | 动作 |
| --- | --- | --- |
| 5xx 比例 | 5 分钟 > 5% | 通知值班，检查上游模型/DB |
| `/chat/stream` P95 | 5 分钟 > 60s | 检查模型延迟与 Deep Agent |
| 分析失败率 | 10 分钟 > 10% | 检查 `analysis_runs.error.code` 分布 |
| Deep→ReAct 回退率 | 10 分钟 > 20% | 检查 Deep Agent 或模型额度 |
| 日 token/成本 | 超过预算 | 限流或切换模型 |

看板分四块：请求（QPS/延迟/错误）、分析（状态/步骤/回退）、成本（token/费用）、资源（event loop/内存/SSE 连接）。

---

## 8. 配置与环境变量

`config/langchain.yaml` 扩展：

```yaml
llm:
  model: deepseek-chat
  temperature: 0.7
  maxTokens: 2048
  pricing:
    inputPer1k: 0.0005
    outputPer1k: 0.0015
resilience:
  llmTimeoutMs: 60000
  llmMaxRetries: 2
  requestTimeoutMs: 180000
  streamIdleTimeoutMs: 30000
  deepAnalysisFallback: true
observability:
  langsmith:
    enabled: true            # 实际还要求 LANGSMITH_API_KEY 存在
    project: chat-analysis
    samplingRate: 0.05       # development 用 1
    redaction: mask          # development 用 none
```

环境变量：

```text
# LangSmith（LLM 层追踪）
LANGSMITH_TRACING=true
LANGSMITH_API_KEY=
LANGSMITH_PROJECT=chat-analysis-dev
LANGSMITH_ENDPOINT=
LANGSMITH_TRACING_SAMPLING_RATE=1
LANGSMITH_REDACTION=none|mask

# Observe（服务层 APM）
OBSERVE_APP_KEY=
OBSERVE_APP_SECRET=
OBSERVE_SERVICE_ID=chat
OBSERVE_ENDPOINT=
OBSERVE_SAMPLE_RATE=1

LOG_LEVEL=info
```

优先级：环境变量 > YAML > 代码默认值。生产建议直接用环境变量覆盖 `samplingRate/redaction`，避免镜像内配置文件与实例不一致；密钥只从环境变量读取，禁止写入 YAML。

补充：`LANGSMITH_TRACING_SAMPLING_RATE` 是 LangSmith SDK 原生支持的环境变量；`LANGSMITH_REDACTION` 是本项目自定义开关（SDK 不识别），由 `LangSmithTracingService` 读取并映射为 `hideInputs/hideOutputs`。

配置加载器需同步更新 `load-langchain-config.ts` 与 `load-langchain-config.spec.ts`，对新增字段给出默认值，避免旧配置文件启动失败。

---

## 9. 测试与验收

### 9.1 单元测试

| 对象 | 用例 |
| --- | --- |
| `classifyError` | 429/5xx/401/AbortError/未知错误分别映射正确 |
| `withTimeout` | 超时抛 `UPSTREAM_TIMEOUT`；正常值透传 |
| 全局过滤器 | HttpException 保留状态码；未知错误 500 且无堆栈 |
| 图回退 | `analysisRunner` 抛错 → `analysisSource='react_fallback'`，`summary` 仍有值 |
| 用量回调 | 从 `llmOutput.tokenUsage` 与 `usage_metadata` 两种结构提取 |
| LangSmith 脱敏 | `maskRunPayload` 后 `content` 为 `[REDACTED len=N]`，`role/type/model` 保留；工具参数值被替换 |
| LangSmith 密钥清洗 | `sk-*`、`Bearer *`、JWT、连接串在 error/payload 中不可见 |
| LangSmith 开关 | 无 API key 或 `enabled=false` 时返回空 callbacks，不发起网络请求 |
| LangSmith 采样 | 配置的 `samplingRate` 原样传给 `Client`，非法值（<0 或 >1）启动时拒绝 |
| `AnalysisRunService` | 成功/失败都写记录；写库失败不影响主流程 |

### 9.2 集成 / E2E

- `/chat` 注入一个会抛错的假检索 → 返回 `completed`，`retrievedDocuments=[]`；
- `/chat/stream` 上游超时 → 收到 `error` 事件（含 `code=UPSTREAM_TIMEOUT`），连接正常结束；
- 任意 Controller 抛未知异常 → 响应体为统一错误结构；
- 请求带 `x-request-id` → 日志与响应均带同一个 id；
- 开发模式跑一次 analyze → LangSmith 出现包含 6 个节点的 run 树，prompt 可见；
- 生产模式（`redaction=mask`）跑一次 analyze → trace 结构完整、正文为 `[REDACTED]`、无用户原文与密钥。

### 9.3 验收标准

1. Deep Agent 故障时，用户仍能拿到报告（`analysisSource='react_fallback'`）。
2. 检索故障时，分析继续，结果里能看到“无参考文档”。
3. 任何未捕获异常都有稳定错误码，响应不含堆栈。
4. 在 Observe 看板能看到一条完整 trace：HTTP → Controller → Service → 模型调用；日志可按 traceId 检索。
5. 每个分析请求都能通过 `GET /api/runs/:runId` 查到 steps、耗时、token 与错误分类。
6. 指标能回答：失败率、P95 延迟、token 成本、Deep 回退率。
7. LangSmith：开发环境全量可见；生产环境按 `runId` 稳定采样，且 trace 中检索不到原始需求文本、手机号、密钥。
8. 两条 trace 能通过 `runId / conversationId` 相互对应（Observe 日志 ↔ LangSmith run）。

---

## 10. 风险与取舍

| 风险 | 影响 | 应对 |
| --- | --- | --- |
| SDK 重试与业务重试叠加 | 重复调用、费用翻倍 | 只保留 SDK 一层重试；业务层只做总预算与降级 |
| `AbortSignal` 对部分流式实现不生效 | 超时后仍占用连接 | 以“停止消费 + 结束 SSE”为兜底；验证 DeepSeek 行为 |
| Observe 免费额度 30 万事件/月 | 超量后丢弃 | 采样、忽略 `/health`、只对失败/慢请求采集 body |
| Prisma 7 查询未被自动追踪 | DB span 缺失 | Prisma 走 `@prisma/adapter-pg`（底层 `pg`），实测确认；缺失则补手动 span |
| LangChain callback 未传播到手工子图 | token 统计缺失 | 先写测试验证；必要时透传 `config` 或改用 Proxy 包装模型 |
| LangSmith 数据出境 | 用户需求/业务信息泄露 | 生产强制 `redaction=mask` + 采样；开发/预发使用独立 project；未经确认不得关闭脱敏 |
| LangSmith 脱敏失败 | 可能上传原文 | 失败即丢弃 payload（fail-closed）；不设置 `LANGSMITH_ALLOW_UNPROCESSED_PAYLOADS` |
| LangSmith 阻塞请求 | 增加尾延迟 | callback 异步上报；必要时设置 `LANGCHAIN_CALLBACKS_BACKGROUND=true`；采样降低事件量 |
| LangSmith 版本耦合 | 升级破坏 tracer/Client 类型 | 显式锁定 `langsmith` 版本；封装在 `LangSmithTracingService` 内，业务不直接依赖 |
| 日志含用户内容 | 隐私风险 | 只记录节点/耗时/错误码；Observe 开启默认脱敏 |
| run 表写入拖慢主流程 | 延迟增加 | best-effort 异步写，失败只告警；索引只建查询必需列 |
| SSE 响应头已发出 | 无法改 HTTP 状态码 | 统一用 `error` 事件 + 前端按 `code` 分支 |

---

## 11. 实施顺序

每个阶段独立可发布、可回滚：

1. **基础层**：配置扩展、错误码、`RequestContext`、`TelemetryService` 抽象（no-op 默认）。
2. **P0**：图回退、编排日志、全局过滤器、超时预算、检索降级；补齐单测。
3. **P1**：接入 LangSmith（开发全量、生产采样脱敏）、修正 Observe 接入、LLM 用量回调、指标、结构化日志、健康检查；在一个真实请求上验收两条 trace。
4. **P2**：`analysis_runs` 迁移、写入/查询接口、成本与保留任务、告警看板；补 E2E。

依赖关系：

- P1 的指标依赖 P0 的 `onNodeRun` / 回退事件；
- P1 的 LangSmith 与 Observe 共用 `runId/conversationId`，因此依赖 P0 生成的 `runId`；
- P2 的 run 记录依赖 P0 的错误契约与 P1 的 traceId；
- 任何阶段都不改动现有 API 必填字段，前端可渐进接入。
