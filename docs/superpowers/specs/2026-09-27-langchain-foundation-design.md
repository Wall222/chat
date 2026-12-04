# LangChain Foundation Design

## Goal

Add a configurable LangChain chat-model foundation to `services/chat`.
The service exposes one fixed requirements-extraction input through single,
streaming, and batch HTTP routes. Runtime parameters remain versioned in YAML;
credentials and endpoints are read only from `process.env`.

## Configuration

`services/chat/config/langchain.yaml` contains no credentials:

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

`services/chat/.env` is ignored by Git and contains:

```dotenv
OPENAI_API_KEY=
OPENAI_BASE_URL=https://api.deepseek.com/v1
EMBEDDING_API_KEY=
VECTOR_DB_URL=
VECTOR_DB_API_KEY=
```

The existing DeepSeek key is used as `OPENAI_API_KEY`, because DeepSeek offers
an OpenAI-compatible API. Empty embedding and vector database variables are
allowed while retrieval remains disabled.

`loadLangChainConfig()` loads and validates the four YAML sections.
`getApiKeys()` reads and validates the environment values needed for the
currently enabled capabilities. It always requires `OPENAI_API_KEY` and
`OPENAI_BASE_URL`; it requires embedding and vector database values only when
retrieval is enabled.

## Model Boundary

`createChatModel()` is the only code that constructs `ChatOpenAI`. It receives
the validated YAML configuration and API values, then configures:

- `model`, `temperature`, and `maxTokens` from `llm`
- `apiKey` from `OPENAI_API_KEY`
- `configuration.baseURL` from `OPENAI_BASE_URL`

Services receive the factory-created model through Nest dependency injection.
They do not construct `ChatOpenAI` themselves.

## HTTP API

Controller prefix: `/api/langchain`.

All routes use these messages:

```text
SystemMessage: 需求结构化抽取助手
HumanMessage: 用户注册时必须绑定手机号，密码至少8位
```

| Route | Behavior | Response |
| --- | --- | --- |
| `POST /invoke` | One `model.invoke()` call | JSON containing model text |
| `POST /stream` | Iterates `model.stream()` | `text/event-stream`, one text chunk per SSE event |
| `POST /batch` | One `model.batch()` call with the fixed input | JSON array of model text |

`/stream` returns `409 Conflict` if streaming is disabled and `/batch` returns
`409 Conflict` if batching is disabled. Model-provider failures are surfaced
as Nest HTTP errors without logging credentials.

## Nest Module Layout

```text
src/
  config/load-langchain-config.ts
  llm/
    model.factory.ts
    llm.module.ts
    llm.service.ts
    llm.controller.ts
```

`AppModule` imports `LlmModule`. `LlmModule` registers the factory-created
model and exports `LlmService` for later application features.

## Testing

Unit tests will:

- validate YAML parsing and environment requirements;
- assert the model factory receives YAML and environment values;
- assert service methods create the fixed system and user messages;
- assert disabled stream and batch features are rejected;
- assert controller route behavior without calling an external model.

No test sends a request to DeepSeek. Manual requests to the three routes are
the opt-in integration test once a valid API key is present.
