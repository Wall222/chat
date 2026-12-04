# LangChain Foundation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a configurable, OpenAI-compatible LangChain model layer with invoke, stream, and batch NestJS routes.

**Architecture:** YAML contains non-sensitive runtime switches and model settings. The configuration loader validates YAML and `getApiKeys()` reads credentials exclusively from `process.env`; `createChatModel()` is the only `ChatOpenAI` construction site. `LlmService` owns the fixed prompt and delegates all model work to the injected factory model.

**Tech Stack:** NestJS 12, TypeScript, LangChain 1, `@langchain/openai`, `@langchain/core`, `js-yaml`, Vitest.

**Spec:** `docs/superpowers/specs/2026-09-27-langchain-foundation-design.md`

## Global Constraints

- Keep `OPENAI_API_KEY`, `OPENAI_BASE_URL`, `EMBEDDING_API_KEY`, `VECTOR_DB_URL`, and `VECTOR_DB_API_KEY` only in `process.env`.
- Keep secrets out of `services/chat/config/langchain.yaml`; keep `.env` ignored by Git.
- Do not construct `ChatOpenAI` outside `src/llm/model.factory.ts`.
- Every LLM route uses `SystemMessage('需求结构化抽取助手')`.
- Every LLM route uses `HumanMessage('用户注册时必须绑定手机号，密码至少8位')`.
- Expose `POST /api/langchain/invoke`, `POST /api/langchain/stream`, and `POST /api/langchain/batch`.
- Do not send external model requests in automated tests.

## Review Focus

- Missing `OPENAI_API_KEY` must fail at initialization with a credential-specific message; cover in Task 1.
- Retrieval enabled without embedding/vector credentials must fail before route handling; cover in Task 1.
- Invalid YAML types for `features.stream` and `features.batch` must fail validation; cover in Task 1.
- A disabled stream or batch feature must return `409 Conflict`, not silently call the model; cover in Task 3.
- SSE output must end the HTTP response even when the model stream is empty; cover in Task 4.

---

### Task 1: Replace Configuration Contract

**Files:**
- Create: `services/chat/config/langchain.yaml`
- Modify: `services/chat/.env`
- Modify: `services/chat/src/config/load-langchain-config.ts`
- Modify: `services/chat/src/config/load-langchain-config.spec.ts`
- Delete: `services/chat/langchain.yaml`

**Interfaces:**
- Produces `loadLangChainConfig(options?: LoadLangChainConfigOptions): LangChainConfig`.
- Produces `getApiKeys(env?: NodeJS.ProcessEnv, config?: LangChainConfig): ApiKeys`.
- `LangChainConfig` contains `llm`, `retrieval`, `tools`, and `features`.

- [ ] **Step 1: Write failing configuration tests**

```ts
expect(loadLangChainConfig({ configPath, env })).toMatchObject({
  llm: { model: 'deepseek-chat', temperature: 0.7, maxTokens: 2048 },
  retrieval: { enabled: false, topK: 4 },
  tools: { enabled: false },
  features: { stream: true, batch: true },
});

expect(() => getApiKeys({ OPENAI_BASE_URL: 'https://api.deepseek.com/v1' }))
  .toThrow('OPENAI_API_KEY is required');
```

- [ ] **Step 2: Run the focused test and verify it fails**

Run: `bun run test -- src/config/load-langchain-config.spec.ts` from `services/chat`.

Expected: FAIL because the existing configuration exposes `chatModel` and `DEEPSEEK_*` rather than the required interfaces.

- [ ] **Step 3: Implement the configuration contract**

```yaml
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

Implement scalar validation for all four sections. `getApiKeys()` must always validate `OPENAI_API_KEY` and `OPENAI_BASE_URL`; when `retrieval.enabled` is `true`, it must additionally validate `EMBEDDING_API_KEY`, `VECTOR_DB_URL`, and `VECTOR_DB_API_KEY`.

- [ ] **Step 4: Set local environment names**

```dotenv
OPENAI_API_KEY=<local DeepSeek key>
OPENAI_BASE_URL=https://api.deepseek.com/v1
EMBEDDING_API_KEY=
VECTOR_DB_URL=
VECTOR_DB_API_KEY=
```

Do not add the local `.env` file to Git. Preserve `.env` in `services/chat/.gitignore`.

- [ ] **Step 5: Run focused tests and type-check**

Run: `bun run test -- src/config/load-langchain-config.spec.ts && bun run build`

Expected: configuration tests pass and Nest compilation exits `0`.

### Task 2: Add the Single Model Factory

**Files:**
- Create: `services/chat/src/llm/model.factory.ts`
- Create: `services/chat/src/llm/model.factory.spec.ts`

**Interfaces:**
- Consumes `loadLangChainConfig()` and `getApiKeys()` from `src/config/load-langchain-config.ts`.
- Produces `createChatModel(config?: LangChainConfig, keys?: ApiKeys): ChatOpenAI`.

- [ ] **Step 1: Write the failing factory test**

```ts
vi.mock('@langchain/openai', () => ({
  ChatOpenAI: vi.fn(),
}));

createChatModel(config, keys);

expect(ChatOpenAI).toHaveBeenCalledWith({
  model: 'deepseek-chat',
  temperature: 0.7,
  maxTokens: 2048,
  apiKey: 'test-key',
  configuration: { baseURL: 'https://api.deepseek.com/v1' },
});
```

- [ ] **Step 2: Run the factory test and verify it fails**

Run: `bun run test -- src/llm/model.factory.spec.ts`

Expected: FAIL because `model.factory.ts` does not exist.

- [ ] **Step 3: Implement the only `ChatOpenAI` construction site**

```ts
export function createChatModel(
  config = loadLangChainConfig(),
  keys = getApiKeys(process.env, config),
): ChatOpenAI {
  return new ChatOpenAI({
    model: config.llm.model,
    temperature: config.llm.temperature,
    maxTokens: config.llm.maxTokens,
    apiKey: keys.openaiApiKey,
    configuration: { baseURL: keys.openaiBaseUrl },
  });
}
```

- [ ] **Step 4: Run the factory test and build**

Run: `bun run test -- src/llm/model.factory.spec.ts && bun run build`

Expected: factory assertion passes and compilation exits `0`.

### Task 3: Add Service, Module, and Non-streaming Routes

**Files:**
- Create: `services/chat/src/llm/llm.service.ts`
- Create: `services/chat/src/llm/llm.service.spec.ts`
- Create: `services/chat/src/llm/llm.module.ts`
- Create: `services/chat/src/llm/llm.controller.ts`
- Create: `services/chat/src/llm/llm.controller.spec.ts`
- Modify: `services/chat/src/app.module.ts`

**Interfaces:**
- Consumes `ChatOpenAI` from `createChatModel()` and `LangChainConfig`.
- Produces `LlmService.invoke(): Promise<string>`, `LlmService.batch(): Promise<string[]>`, and `LlmService.stream(): AsyncIterable<string>`.
- Produces controller routes under `@Controller('api/langchain')`.

- [ ] **Step 1: Write failing service tests**

```ts
const model = {
  invoke: vi.fn().mockResolvedValue(new AIMessage('structured')),
  batch: vi.fn().mockResolvedValue([new AIMessage('first')]),
};
const service = new LlmService(model, enabledConfig);

await expect(service.invoke()).resolves.toBe('structured');
await expect(service.batch()).resolves.toEqual(['first']);
expect(model.invoke.mock.calls[0][0]).toEqual([
  expect.objectContaining({ content: '需求结构化抽取助手' }),
  expect.objectContaining({ content: '用户注册时必须绑定手机号，密码至少8位' }),
]);
```

Add a disabled-batch assertion:

```ts
await expect(new LlmService(model, disabledBatchConfig).batch())
  .rejects.toThrow(ConflictException);
```

- [ ] **Step 2: Run the service test and verify it fails**

Run: `bun run test -- src/llm/llm.service.spec.ts`

Expected: FAIL because `LlmService` does not exist.

- [ ] **Step 3: Implement service and module**

Register a `CHAT_MODEL` provider in `LlmModule` using `createChatModel()`.
Inject it into `LlmService`; construct `SystemMessage` and `HumanMessage` in
one private `messages()` method. Convert `AIMessage.content` to text and
reject disabled features with `ConflictException`.

- [ ] **Step 4: Add invoke and batch controller tests and implementation**

```ts
@Post('invoke')
invoke() {
  return this.llmService.invoke();
}

@Post('batch')
batch() {
  return this.llmService.batch();
}
```

Import `LlmModule` from `AppModule`. Controller tests must mock `LlmService`
and assert each handler delegates exactly once.

- [ ] **Step 5: Run service/controller tests and build**

Run: `bun run test -- src/llm/llm.service.spec.ts src/llm/llm.controller.spec.ts && bun run build`

Expected: all focused tests pass and compilation exits `0`.

### Task 4: Add Streaming Route

**Files:**
- Modify: `services/chat/src/llm/llm.service.ts`
- Modify: `services/chat/src/llm/llm.service.spec.ts`
- Modify: `services/chat/src/llm/llm.controller.ts`
- Modify: `services/chat/src/llm/llm.controller.spec.ts`

**Interfaces:**
- Consumes the factory-created model's `stream(messages)` asynchronous iterable.
- Produces `LlmService.stream(): AsyncGenerator<string>`.
- Produces `POST /api/langchain/stream` as an SSE response.

- [ ] **Step 1: Write failing stream tests**

```ts
const model = {
  stream: vi.fn().mockResolvedValue(
    (async function* () {
      yield new AIMessageChunk('phone');
      yield new AIMessageChunk(' required');
    })(),
  ),
};

await expect(Array.fromAsync(service.stream())).resolves.toEqual([
  'phone',
  ' required',
]);
```

Test that disabled streaming rejects with `ConflictException` and that the
controller sets `Content-Type: text/event-stream`, writes every chunk, and
calls `response.end()` for both populated and empty streams.

- [ ] **Step 2: Run the stream test and verify it fails**

Run: `bun run test -- src/llm/llm.service.spec.ts src/llm/llm.controller.spec.ts`

Expected: FAIL because `stream()` and its controller handler are absent.

- [ ] **Step 3: Implement stream service and SSE controller**

```ts
@Post('stream')
async stream(@Res() response: Response): Promise<void> {
  response.setHeader('Content-Type', 'text/event-stream');
  response.setHeader('Cache-Control', 'no-cache');
  for await (const chunk of this.llmService.stream()) {
    response.write(`data: ${JSON.stringify({ text: chunk })}\n\n`);
  }
  response.end();
}
```

The service yields only non-empty text chunks and does not instantiate
`ChatOpenAI`.

- [ ] **Step 4: Run focused tests and build**

Run: `bun run test -- src/llm/llm.service.spec.ts src/llm/llm.controller.spec.ts && bun run build`

Expected: stream tests pass and Nest compilation exits `0`.

### Task 5: Run Full Verification

**Files:**
- Modify only if a test identifies an issue in the files above.

**Interfaces:**
- Verifies the complete `services/chat` test suite and build artifact.

- [ ] **Step 1: Run all tests**

Run: `bun run test`

Expected: all test files pass. If the pre-existing `AppController` expectation
still asserts `Hello World!`, update that stale test to assert the current
`{ message }` response before repeating the command.

- [ ] **Step 2: Run lint and build**

Run: `bun run lint && bun run build`

Expected: both commands exit `0`.

- [ ] **Step 3: Verify local secret hygiene**

Run: `git check-ignore -v .env && git status --short`

Expected: `.env` is reported as ignored and no API key appears in tracked or
staged content.
