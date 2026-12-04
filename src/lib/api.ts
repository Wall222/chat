import type { RequirementResult } from "@autix/contracts";
import type {
  AuthResponse,
  ChatReply,
  ChatStreamStep,
  Conversation,
  Message,
  UIAction,
  User,
} from "./types";

/**
 * 后端地址。next.config.ts 里通过 env 注入了默认值（http://localhost:4001），
 * 因此这里读到的一定是个字符串，不需要再兜底。
 *
 * 注意 NEXT_PUBLIC_ 前缀：Next.js 只有带这个前缀的环境变量才会注入到浏览器端代码；
 * 不带前缀的变量在客户端会被替换成 undefined（防止服务端密钥泄漏到浏览器）。
 */
const API_BASE_URL = process.env.NEXT_PUBLIC_API_BASE_URL;

/**
 * 带 HTTP 状态码的接口错误。
 *
 * 为什么不用原生 Error？
 * 页面需要根据状态码做分支处理——例如 401 意味着 token 失效（应引导重新登录），
 * 409 意味着用户名被占用（是业务提示而非系统故障）。保留 status 字段后，
 * UI 层就能区分「提示用户」与「提示重试」两类完全不同的错误。
 */
export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

interface RequestOptions {
  method?: "GET" | "POST" | "DELETE";
  body?: unknown;
  /** 受保护接口需要携带的 JWT。放在 Authorization 头的 Bearer 方案里。 */
  token?: string | null;
}

/**
 * 统一的请求入口，所有接口调用都经过这里。
 *
 * 它承担四件 Fetch 本身不会做的事：
 *   1. 拼接 baseURL、按需序列化 body、附带 Authorization 头；
 *   2. 把「网络层失败」（fetch reject）翻译成对用户友好的提示；
 *   3. 按 HTTP 状态码判断成败——注意 fetch 只有在网络故障时才 reject，
 *      4xx/5xx 依然会正常 resolve，所以必须显式检查 response.ok；
 *   4. 解析 Nest 的错误体（{ statusCode, message }），把 message 抽成字符串。
 */
async function apiRequest<T>(
  path: string,
  options: RequestOptions = {},
): Promise<T> {
  const { method = "GET", body, token } = options;

  const headers: Record<string, string> = {};
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
  }
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  let response: Response;
  try {
    response = await fetch(`${API_BASE_URL}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    // 走到这里说明请求根本没发出去（后端未启动、端口不对、被 CORS 拦截等）。
    // 这类问题靠状态码无法表达，因此单独给一条可操作的提示。
    throw new ApiError(
      "无法连接后端服务，请确认 services/chat 已启动（默认 http://localhost:4001）",
      0,
    );
  }

  // 先取文本再解析：DELETE 等接口可能返回空响应体，直接 response.json() 会抛错。
  const text = await response.text();
  const data = text ? parseJson(text) : null;

  if (!response.ok) {
    throw new ApiError(
      extractErrorMessage(data, response.status),
      response.status,
    );
  }

  return data as T;
}

/** 尽力解析 JSON；解析失败时返回原始文本，避免把非 JSON 的响应变成异常。 */
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/**
 * 从 Nest 的错误响应中抽取可读文案。
 *
 * Nest 的 message 有两种形态：字符串，或字符串数组（多个校验错误）。
 * 这里统一成一个字符串，UI 无需再做类型判断。
 */
function extractErrorMessage(data: unknown, status: number): string {
  if (data && typeof data === "object" && "message" in data) {
    const message = (data as { message: unknown }).message;

    if (Array.isArray(message)) {
      return message.join("；");
    }
    if (typeof message === "string" && message) {
      return message;
    }
  }

  return `请求失败（HTTP ${status}）`;
}

/**
 * 后端接口的语义化封装。
 *
 * 页面只调用这些具名方法（如 api.listConversations），不直接拼 URL——
 * 好处是路径、方法、鉴权需求都集中在一处，接口一旦调整只需改这个文件。
 */
export const api = {
  // ---- 认证 ----
  register: (username: string, password: string) =>
    apiRequest<AuthResponse>("/api/auth/register", {
      method: "POST",
      body: { username, password },
    }),

  login: (username: string, password: string) =>
    apiRequest<AuthResponse>("/api/auth/login", {
      method: "POST",
      body: { username, password },
    }),

  /** 用当前 token 换回用户信息，也用于校验 token 是否仍然有效。 */
  me: (token: string) => apiRequest<User>("/api/auth/me", { token }),

  // ---- 会话 ----
  listConversations: (token: string) =>
    apiRequest<Conversation[]>("/api/conversations", { token }),

  createConversation: (token: string, title?: string) =>
    apiRequest<Conversation>("/api/conversations", {
      method: "POST",
      body: { title },
      token,
    }),

  deleteConversation: (token: string, id: string) =>
    apiRequest<{ conversationId: string; deleted: boolean }>(
      `/api/conversations/${id}`,
      { method: "DELETE", token },
    ),

  listMessages: (token: string, id: string) =>
    apiRequest<Message[]>(`/api/conversations/${id}/messages`, { token }),

  /** 在指定会话中发送一轮消息，返回助手回复。 */
  chat: (token: string, id: string, input: string) =>
    apiRequest<ChatReply>(`/api/conversations/${id}/chat`, {
      method: "POST",
      body: { input },
      token,
    }),

  /**
   * 流式版本：边接收边回调，最终仍返回与 /chat 相同的完整响应。
   *
   * 页面可以选择只使用回调做「打字机」渲染，也可以等 Promise resolve 后
   * 用返回值做最终状态对齐——两者数据来源一致，不会出现「流式内容与落库内容不一致」。
   */
  chatStream,

  /**
   * 回传用户在会话内 UI 组件上的操作，返回该会话最新的完整消息列表。
   * 返回整段历史而非单条：动作可能触发多 Agent 追加报告，前端直接整体替换最省心。
   */
  conversationAction: (token: string, id: string, action: UIAction) =>
    apiRequest<Message[]>(`/api/conversations/${id}/action`, {
      method: "POST",
      body: { action },
      token,
    }),

  // ---- 需求抽取（无需登录） ----
  extractRequirement: (input: string) =>
    apiRequest<RequirementResult>("/requirement/extract", {
      method: "POST",
      body: { input },
    }),
};

/** 流式聊天的回调集合。全部可选：页面可以只关心 token，也可以只等最终 Promise。 */
export interface ChatStreamHandlers {
  /** 收到增量文本。调用方按顺序拼接即可。 */
  onToken?: (chunk: string) => void;
  /** 某个 Agent 节点完成。仅用于展示进度。 */
  onStep?: (step: ChatStreamStep) => void;
}

/**
 * 流式聊天请求。
 *
 * 为什么不用 EventSource？
 *   - EventSource 只能发 GET，无法携带 input 请求体；
 *   - EventSource 不能自定义 Authorization 头。
 * 这里用 fetch + ReadableStream 读取服务端的标准 SSE 帧，鉴权与普通接口完全一致。
 *
 * 返回值是 done 事件里的完整响应（与 /chat 相同），因此调用方既可以边收边渲染，
 * 也可以在结束后用它做一次最终对齐。
 */
export async function chatStream(
  token: string,
  id: string,
  input: string,
  handlers: ChatStreamHandlers = {},
): Promise<ChatReply> {
  let response: Response;
  try {
    response = await fetch(
      `${API_BASE_URL}/api/conversations/${id}/chat/stream`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ input }),
      },
    );
  } catch {
    throw new ApiError(
      "无法连接后端服务，请确认 services/chat 已启动（默认 http://localhost:4001）",
      0,
    );
  }

  // 建连前的错误（401/404/400）仍是普通 JSON，不是 SSE；按原方式解析并抛出。
  if (!response.ok) {
    const text = await response.text();
    throw new ApiError(
      extractErrorMessage(text ? parseJson(text) : null, response.status),
      response.status,
    );
  }

  if (!response.body) {
    throw new ApiError("当前浏览器不支持流式响应", 0);
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let donePayload: ChatReply | null = null;
  let streamError = "";

  /** 处理一个完整 SSE 帧（event + data）。 */
  const handleFrame = (frame: string): void => {
    let event = "message";
    const dataLines: string[] = [];

    for (const line of frame.split("\n")) {
      if (line.startsWith("event:")) {
        event = line.slice("event:".length).trim();
      } else if (line.startsWith("data:")) {
        // 按 SSE 规范去掉冒号后的一个可选空格，保留其余内容。
        dataLines.push(line.slice("data:".length).replace(/^ /, ""));
      }
    }

    if (dataLines.length === 0) {
      return;
    }

    const data = dataLines.join("\n");

    switch (event) {
      case "token": {
        const payload = parseJson(data) as { content?: unknown } | string;
        if (
          typeof payload === "object" &&
          typeof payload.content === "string"
        ) {
          handlers.onToken?.(payload.content);
        }
        break;
      }
      case "step": {
        const step = parseJson(data) as ChatStreamStep;
        if (
          step &&
          typeof step === "object" &&
          typeof step.agent === "string"
        ) {
          handlers.onStep?.(step);
        }
        break;
      }
      case "done":
        donePayload = parseJson(data) as ChatReply;
        break;
      case "error": {
        const payload = parseJson(data) as { message?: unknown };
        streamError =
          typeof payload === "object" && typeof payload.message === "string"
            ? payload.message
            : "流式响应失败";
        break;
      }
      default:
        // 未知事件直接忽略：服务端将来新增事件类型时，旧前端仍能正常读完本轮。
        break;
    }
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        break;
      }

      buffer += decoder.decode(value, { stream: true });
      const frames = buffer.split("\n\n");
      // 最后一段可能只收到半帧，留到下一次 read 再拼。
      buffer = frames.pop() ?? "";

      for (const frame of frames) {
        handleFrame(frame);
      }
    }

    // 流结束后把 TextDecoder 里可能残留的多字节字符冲出来。
    buffer += decoder.decode();
    if (buffer.trim().length > 0) {
      handleFrame(buffer);
    }
  } catch {
    throw new ApiError("流式连接中断，请重试", 0);
  } finally {
    reader.releaseLock();
  }

  if (streamError) {
    throw new ApiError(streamError, 500);
  }

  if (!donePayload) {
    throw new ApiError("流式响应提前结束，请重试", 0);
  }

  // donePayload 在 handleFrame（闭包）里赋值，TS 的控制流分析看不到这次写入，
  // 因此这里显式断言一次；前面的判空已经保证它非 null。
  return donePayload as ChatReply;
}
