"use client";

import Link from "next/link";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
} from "react";
import { api, ApiError } from "@/lib/api";
import { useAuth } from "@/lib/auth-context";
import { ComponentRenderer } from "@/components/ai-ui/ComponentRenderer";
import type {
  ChatStreamStep,
  Conversation,
  Message,
  UIAction,
} from "@/lib/types";

/** 本地乐观消息的 id 前缀。真实消息 id 由数据库生成（uuid），以此区分两类来源。 */
const LOCAL_ID_PREFIX = "local-";

/**
 * 后端 Agent 逻辑名 → 中文步骤名。
 *
 * 只用于「思考中」的状态文案：后端新增节点时这里没跟上也不会报错，
 * 会自动退化为显示原始英文名（见 stepText）。
 */
const STEP_LABELS: Record<string, string> = {
  classifier: "意图识别",
  extract: "需求抽取",
  clarify: "完整性检查",
  analysis: "需求分析",
  risk: "风险评估",
  summary: "报告生成",
  query: "需求查询",
  chat: "回复生成",
};

function stepText(step: ChatStreamStep): string {
  const label = STEP_LABELS[step.agent] ?? step.agent;
  return step.status === "failed" ? `${label}失败，正在兜底…` : `${label}完成…`;
}

/** 生成本地占位消息。用于在等待后端响应时先把用户气泡渲染出来。 */
function createLocalMessage(
  conversationId: string,
  role: Message["role"],
  content: string,
): Message {
  return {
    id: `${LOCAL_ID_PREFIX}${role}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    conversationId,
    role,
    content,
    metadata: null,
    createdAt: new Date().toISOString(),
  };
}

/**
 * 会话聊天页：左侧会话列表 + 右侧消息区。
 *
 * 数据流向（与后端 conversation.controller.ts 一一对应）：
 *   登录后 → GET /api/conversations 拉列表 → 选中会话 → GET /api/conversations/:id/messages
 *   → 发送 → POST /api/conversations/:id/chat → 把回复追加进消息区。
 * 所有请求都带 Bearer token（由 AuthProvider 提供），后端据此把会话归属到当前用户。
 *
 * 这是一个客户端组件：整页都是交互与请求，且 token 存在 localStorage（仅浏览器可得）。
 */
export default function ChatPage() {
  const { user, token, ready, logout } = useAuth();

  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput] = useState("");

  const [loadingConversations, setLoadingConversations] = useState(false);
  const [loadingMessages, setLoadingMessages] = useState(false);
  const [creating, setCreating] = useState(false);
  const [sending, setSending] = useState(false);
  /** 已收到的流式文本。单独存一份，避免每来一个 token 就改动 messages 数组。 */
  const [streamingText, setStreamingText] = useState("");
  /** 「思考中」的文案，由 step 事件驱动（如「需求抽取完成…」）。 */
  const [activity, setActivity] = useState("");
  const [error, setError] = useState("");

  /** 消息区底部的锚点：每次消息变化时滚到它，实现「自动滚到底」。 */
  const bottomRef = useRef<HTMLDivElement>(null);

  /**
   * 当前选中的会话 id 的「最新值」。
   *
   * 为什么需要 ref？流式回调在请求发出时就被闭包捕获了，其中的 activeId 是旧值。
   * 如果用户在流式过程中切换到别的会话，旧请求的 token 仍会继续回调；
   * 用 ref 对比「现在真正选中的会话」，就能把迟到的 token / 消息丢弃，避免串台。
   */
  const activeIdRef = useRef<string | null>(activeId);

  /**
   * 统一的错误处理。
   *
   * 401 是特殊分支：它意味着 token 已失效（过期或密钥变更）。
   * 此时继续留在页面只会不断报错，正确做法是清空登录态，让下面的
   * 「未登录」分支接管，引导用户重新登录。
   */
  const handleError = useCallback(
    (caught: unknown) => {
      if (caught instanceof ApiError && caught.status === 401) {
        logout();
        return;
      }

      setError(caught instanceof Error ? caught.message : String(caught));
    },
    [logout],
  );

  /** 拉取会话列表。发送/新建/删除后都会复用它来同步最新顺序（后端按 updatedAt 倒序）。 */
  const loadConversations = useCallback(async () => {
    if (!token) {
      return;
    }

    setLoadingConversations(true);
    try {
      const list = await api.listConversations(token);
      setConversations(list);
      // 保持当前选中项；若尚未选中（如首次进入），默认选第一个，避免右侧空白。
      setActiveId((current) => current ?? list[0]?.id ?? null);
    } catch (caught) {
      handleError(caught);
    } finally {
      setLoadingConversations(false);
    }
  }, [token, handleError]);

  // 登录状态就绪且拿到 token 后，加载一次会话列表。
  useEffect(() => {
    if (!ready || !token) {
      return;
    }

    void loadConversations();
  }, [ready, token, loadConversations]);

  // 把「当前会话」同步到 ref，供流式回调判断自己是否已经过时。
  useEffect(() => {
    activeIdRef.current = activeId;
  }, [activeId]);

  /**
   * 选中的会话变化时加载其消息。
   *
   * cancelled 标记解决的是「竞态」问题：用户快速点开会话 A 再点 B 时，
   * A 的请求可能晚于 B 返回，若不加判断就会用 A 的消息覆盖 B 的界面。
   * 组件卸载或 activeId 变化时把 cancelled 置为 true，晚到的响应直接丢弃。
   */
  useEffect(() => {
    // 切换会话时上一轮的流式残留必须清掉，否则会显示在另一个会话里。
    setStreamingText("");
    setActivity("");

    if (!token || !activeId) {
      setMessages([]);
      return;
    }

    let cancelled = false;
    setLoadingMessages(true);

    api
      .listMessages(token, activeId)
      .then((list) => {
        if (!cancelled) {
          setMessages(list);
        }
      })
      .catch(handleError)
      .finally(() => {
        if (!cancelled) {
          setLoadingMessages(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [token, activeId, handleError]);

  // 消息列表、流式文本或「正在发送」变化时滚到底部：
  // 新消息、逐 token 输出与「思考中」提示都要始终可见。
  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, sending, streamingText]);

  /** 新建会话并立即选中它。 */
  async function handleCreate() {
    if (!token) {
      return;
    }

    setCreating(true);
    setError("");
    try {
      // 带时间戳的标题便于在侧栏区分多个「新对话」；后端会在空标题时兜底为「新对话」。
      const title = `新对话 ${new Date().toLocaleTimeString("zh-CN", {
        hour: "2-digit",
        minute: "2-digit",
      })}`;
      const conversation = await api.createConversation(token, title);

      setConversations((prev) => [conversation, ...prev]);
      setActiveId(conversation.id);
      setMessages([]);
    } catch (caught) {
      handleError(caught);
    } finally {
      setCreating(false);
    }
  }

  /** 删除会话（后端会级联删除其下所有消息）。 */
  async function handleDelete(id: string) {
    if (!token) {
      return;
    }

    if (!window.confirm("确定删除该会话？其下所有消息会一并删除。")) {
      return;
    }

    setError("");
    try {
      await api.deleteConversation(token, id);

      const remaining = conversations.filter((item) => item.id !== id);
      setConversations(remaining);
      if (activeId === id) {
        // 被删的是当前会话：顺位选下一个，或回到空态。
        setActiveId(remaining[0]?.id ?? null);
      }
    } catch (caught) {
      handleError(caught);
    }
  }

  /**
   * 发送一轮消息。
   *
   * 采用「乐观更新」：先把用户气泡画到界面上，再等后端回复。
   * 这样点击发送后界面立刻有反馈，而不是等一个网络往返才显示自己的话。
   * 如果请求失败，则把这条本地消息撤回、并把内容还原回输入框，
   * 避免界面里留下一条「后端根本没存下来」的幽灵消息。
   */
  async function handleSend(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();

    const content = input.trim();
    if (!content || !token || !activeId || sending) {
      return;
    }

    setError("");
    // 捕获本次请求所属的会话：流式过程中用户可能切走，迟到的事件要据此丢弃。
    const conversationId = activeId;
    const optimistic = createLocalMessage(conversationId, "USER", content);
    setMessages((prev) => [...prev, optimistic]);
    setInput("");
    setSending(true);
    setStreamingText("");
    setActivity("正在识别意图…");

    try {
      // 流式接口与 /chat 走同一条业务链路，区别只是边跑边推 token 与步骤事件。
      // 这里不把流式文本塞进 messages：它是「尚未落库的临时内容」，
      // 等 done 之后统一重新拉取历史，界面状态与数据库就自然对齐了。
      await api.chatStream(token, conversationId, content, {
        onToken: (chunk) => {
          if (activeIdRef.current === conversationId) {
            setStreamingText((prev) => prev + chunk);
          }
        },
        onStep: (step) => {
          if (activeIdRef.current === conversationId) {
            setActivity(stepText(step));
          }
        },
      });

      // 用户已切到别的会话：本轮结果仍然落库了，但不应覆盖当前界面。
      if (activeIdRef.current !== conversationId) {
        return;
      }

      // 组件随 assistant 消息的 metadata 返回，重新拉取整段历史即可拿到（含澄清组件）。
      const list = await api.listMessages(token, conversationId);
      setMessages(list);
      setStreamingText("");
      // 后端在写入消息时会刷新会话的 updatedAt，这里重新拉列表让侧栏顺序跟上。
      void loadConversations();
    } catch (caught) {
      // 只在用户仍停留在原会话时回滚界面；否则会把另一个会话的输入框改掉。
      if (activeIdRef.current === conversationId) {
        setMessages((prev) => prev.filter((item) => item.id !== optimistic.id));
        setInput(content);
        setStreamingText("");
      }
      handleError(caught);
    } finally {
      setSending(false);
      setActivity("");
    }
  }

  /**
   * 处理用户在消息内组件上的操作（选择 / 提交表单 / 确认 / 点按钮）：
   * 回传后端推进交互流程，后端返回该会话最新消息列表，直接替换即可（组件随之更新）。
   */
  async function handleAction(action: UIAction) {
    if (!token || !activeId || sending) {
      return;
    }

    setError("");
    setSending(true);
    try {
      const list = await api.conversationAction(token, activeId, action);
      setMessages(list);
      void loadConversations();
    } catch (caught) {
      handleError(caught);
    } finally {
      setSending(false);
    }
  }

  // ---- 渲染分支 ----

  // 只有最后一条 assistant 消息里的组件可交互；
  // 更早的组件对应已经翻篇的流程节点，点击会与服务端当前状态错位。
  const lastAssistantIndex = messages.reduce(
    (acc, message, index) => (message.role === "ASSISTANT" ? index : acc),
    -1,
  );

  if (!ready) {
    return (
      <div className="mx-auto max-w-6xl px-4 py-16 text-sm text-neutral-500">
        正在恢复登录状态…
      </div>
    );
  }

  if (!user || !token) {
    return (
      <div className="mx-auto w-full max-w-md px-4 py-16">
        <div className="rounded-xl border border-neutral-200 bg-white p-8 text-center dark:border-neutral-800 dark:bg-neutral-900">
          <h1 className="text-lg font-semibold">请先登录</h1>
          <p className="mt-2 text-sm text-neutral-500 dark:text-neutral-400">
            会话属于具体用户，需要登录后才能查看与管理。
          </p>
          <Link
            href="/login"
            className="mt-6 inline-block rounded-md bg-indigo-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-indigo-500"
          >
            去登录
          </Link>
        </div>
      </div>
    );
  }

  return (
    // 高度 = 视口高度 - 顶部导航（h-14 = 3.5rem），让消息区自己滚动而不是整页滚动。
    <div className="mx-auto flex h-[calc(100vh-3.5rem)] w-full max-w-6xl gap-4 px-4 py-4">
      {/* 左侧：会话列表 */}
      <aside className="flex w-64 shrink-0 flex-col rounded-xl border border-neutral-200 bg-white dark:border-neutral-800 dark:bg-neutral-900">
        <div className="flex items-center justify-between border-b border-neutral-200 p-3 dark:border-neutral-800">
          <h2 className="text-sm font-semibold">会话</h2>
          <button
            type="button"
            onClick={handleCreate}
            disabled={creating}
            className="rounded-md bg-indigo-600 px-2.5 py-1 text-xs font-medium text-white transition-colors hover:bg-indigo-500 disabled:opacity-60"
          >
            {creating ? "创建中…" : "+ 新建"}
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-2">
          {loadingConversations && conversations.length === 0 ? (
            <p className="px-2 py-4 text-xs text-neutral-400">加载中…</p>
          ) : conversations.length === 0 ? (
            <p className="px-2 py-4 text-xs text-neutral-400">
              暂无会话，点击「新建」开始。
            </p>
          ) : (
            <ul className="space-y-1">
              {conversations.map((conversation) => (
                <li key={conversation.id} className="group relative">
                  <button
                    type="button"
                    onClick={() => setActiveId(conversation.id)}
                    className={`w-full truncate rounded-md px-2 py-2 pr-8 text-left text-sm transition-colors ${
                      activeId === conversation.id
                        ? "bg-indigo-50 font-medium text-indigo-700 dark:bg-indigo-950/50 dark:text-indigo-300"
                        : "text-neutral-700 hover:bg-neutral-100 dark:text-neutral-300 dark:hover:bg-neutral-800"
                    }`}
                  >
                    {conversation.title}
                  </button>
                  {/* 删除按钮平时隐藏，悬停该行时才出现，避免列表显得杂乱 */}
                  <button
                    type="button"
                    onClick={() => void handleDelete(conversation.id)}
                    title="删除会话"
                    className="absolute right-1 top-1/2 hidden -translate-y-1/2 rounded px-1.5 py-1 text-xs text-neutral-400 hover:bg-red-50 hover:text-red-600 group-hover:block dark:hover:bg-red-950/40"
                  >
                    ✕
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </aside>

      {/* 右侧：消息区 + 输入框 */}
      <section className="flex min-w-0 flex-1 flex-col rounded-xl border border-neutral-200 bg-white dark:border-neutral-800 dark:bg-neutral-900">
        {activeId ? (
          <>
            <div className="flex-1 space-y-4 overflow-y-auto p-4">
              {loadingMessages ? (
                <p className="text-xs text-neutral-400">加载消息中…</p>
              ) : messages.length === 0 ? (
                <p className="text-xs text-neutral-400">
                  还没有消息，在下方输入框说点什么吧。
                </p>
              ) : (
                messages.map((message, index) => (
                  <MessageBubble
                    key={message.id}
                    message={message}
                    disabled={sending || index !== lastAssistantIndex}
                    onAction={handleAction}
                  />
                ))
              )}

              {/* 流式输出 / 「思考中」占位：
                  有 token 时直接渲染增量文本（打字机效果），
                  还没有 token（分类、抽取等前置步骤）时显示当前步骤文案。 */}
              {streamingText ? (
                <div className="flex justify-start">
                  <div className="w-fit max-w-[75%] whitespace-pre-wrap break-words rounded-2xl rounded-bl-sm bg-neutral-100 px-3 py-2 text-sm text-neutral-900 dark:bg-neutral-800 dark:text-neutral-100">
                    {streamingText}
                  </div>
                </div>
              ) : sending ? (
                <div className="flex justify-start">
                  <span className="rounded-2xl rounded-bl-sm bg-neutral-100 px-3 py-2 text-sm text-neutral-500 dark:bg-neutral-800 dark:text-neutral-400">
                    {activity || "正在思考…"}
                  </span>
                </div>
              ) : null}

              <div ref={bottomRef} />
            </div>

            {error ? (
              <p className="mx-4 mb-2 rounded-md bg-red-50 px-3 py-2 text-sm text-red-600 dark:bg-red-950/40 dark:text-red-400">
                {error}
              </p>
            ) : null}

            <form
              onSubmit={handleSend}
              className="flex items-end gap-2 border-t border-neutral-200 p-3 dark:border-neutral-800"
            >
              <textarea
                value={input}
                onChange={(event) => setInput(event.target.value)}
                onKeyDown={(event) => {
                  // Enter 发送、Shift+Enter 换行——聊天输入的常见约定。
                  if (event.key === "Enter" && !event.shiftKey) {
                    event.preventDefault();
                    event.currentTarget.form?.requestSubmit();
                  }
                }}
                rows={2}
                placeholder="输入消息，Enter 发送，Shift+Enter 换行"
                className="flex-1 resize-none rounded-md border border-neutral-300 bg-transparent px-3 py-2 text-sm outline-none transition-colors focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500 dark:border-neutral-700"
              />
              <button
                type="submit"
                disabled={sending || !input.trim()}
                className="rounded-md bg-indigo-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-indigo-500 disabled:cursor-not-allowed disabled:opacity-60"
              >
                发送
              </button>
            </form>
          </>
        ) : (
          <div className="flex flex-1 items-center justify-center p-8 text-center text-sm text-neutral-400">
            请选择左侧会话，或点击「新建」开始一段对话。
          </div>
        )}
      </section>
    </div>
  );
}

/**
 * 单条消息气泡。
 *
 * 用 role 决定对齐方向与配色：用户消息靠右（蓝底白字），助手消息靠左（灰底）。
 * 助手消息若在 metadata 里携带了 UI 组件（AI 交互协议），则在文本下方用
 * ComponentRenderer 渲染——组件与会话历史一起落库，因此刷新后能原样回放。
 */
function MessageBubble({
  message,
  disabled,
  onAction,
}: {
  message: Message;
  disabled: boolean;
  onAction: (action: UIAction) => void;
}) {
  const isUser = message.role === "USER";
  const components = message.metadata?.components ?? [];

  return (
    <div className={`flex ${isUser ? "justify-end" : "justify-start"}`}>
      <div className={`space-y-3 ${isUser ? "max-w-[75%]" : "w-full"}`}>
        {message.content ? (
          <div
            className={`whitespace-pre-wrap break-words rounded-2xl px-3 py-2 text-sm ${
              isUser
                ? "rounded-br-sm bg-indigo-600 text-white"
                : "w-fit max-w-[75%] rounded-bl-sm bg-neutral-100 text-neutral-900 dark:bg-neutral-800 dark:text-neutral-100"
            }`}
          >
            {message.content}
          </div>
        ) : null}

        {/* assistant 消息附带的交互组件：按协议分发到 8 种组件 */}
        {components.map((component, componentIndex) => (
          <ComponentRenderer
            key={`${message.id}-${componentIndex}`}
            response={component}
            onAction={onAction}
            disabled={disabled}
          />
        ))}
      </div>
    </div>
  );
}
