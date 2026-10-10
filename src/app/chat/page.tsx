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
import type { Conversation, Message } from "@/lib/types";

/** 本地乐观消息的 id 前缀。真实消息 id 由数据库生成（uuid），以此区分两类来源。 */
const LOCAL_ID_PREFIX = "local-";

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
  const [error, setError] = useState("");

  /** 消息区底部的锚点：每次消息变化时滚到它，实现「自动滚到底」。 */
  const bottomRef = useRef<HTMLDivElement>(null);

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

  /**
   * 选中的会话变化时加载其消息。
   *
   * cancelled 标记解决的是「竞态」问题：用户快速点开会话 A 再点 B 时，
   * A 的请求可能晚于 B 返回，若不加判断就会用 A 的消息覆盖 B 的界面。
   * 组件卸载或 activeId 变化时把 cancelled 置为 true，晚到的响应直接丢弃。
   */
  useEffect(() => {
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

  // 消息列表或「正在发送」变化时滚到底部：新消息与「思考中」提示都要可见。
  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, sending]);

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
    const optimistic = createLocalMessage(activeId, "USER", content);
    setMessages((prev) => [...prev, optimistic]);
    setInput("");
    setSending(true);

    try {
      const { reply } = await api.chat(token, activeId, content);
      setMessages((prev) => [
        ...prev,
        createLocalMessage(activeId, "ASSISTANT", reply),
      ]);
      // 后端在写入消息时会刷新会话的 updatedAt，这里重新拉列表让侧栏顺序跟上。
      void loadConversations();
    } catch (caught) {
      setMessages((prev) => prev.filter((item) => item.id !== optimistic.id));
      setInput(content);
      handleError(caught);
    } finally {
      setSending(false);
    }
  }

  // ---- 渲染分支 ----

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
                messages.map((message) => (
                  <MessageBubble key={message.id} message={message} />
                ))
              )}

              {/* 「思考中」占位：让用户明确知道请求已发出、正在等模型回复 */}
              {sending ? (
                <div className="flex justify-start">
                  <span className="rounded-2xl rounded-bl-sm bg-neutral-100 px-3 py-2 text-sm text-neutral-500 dark:bg-neutral-800 dark:text-neutral-400">
                    正在思考…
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
 * 这是一种零成本却非常有效的可读性设计——用户扫一眼就能分清「谁说的」。
 */
function MessageBubble({ message }: { message: Message }) {
  const isUser = message.role === "USER";

  return (
    <div className={`flex ${isUser ? "justify-end" : "justify-start"}`}>
      <div
        className={`max-w-[75%] whitespace-pre-wrap break-words rounded-2xl px-3 py-2 text-sm ${
          isUser
            ? "rounded-br-sm bg-indigo-600 text-white"
            : "rounded-bl-sm bg-neutral-100 text-neutral-900 dark:bg-neutral-800 dark:text-neutral-100"
        }`}
      >
        {message.content}
      </div>
    </div>
  );
}
