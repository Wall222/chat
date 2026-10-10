"use client";

import {
  useEffect,
  useRef,
  useState,
  type FormEvent,
} from "react";
import { api } from "@/lib/api";
import type { AIUIResponse, UIAction, UIResponse } from "@/lib/types";
import { ComponentRenderer } from "./ComponentRenderer";

/** 本地消息条目：把「一条消息」和「它携带的 UI 组件」绑定在一起。 */
interface ChatEntry {
  id: string;
  role: "user" | "assistant";
  /** user 条目为输入文本；assistant 条目为后端返回的 message。 */
  text: string;
  /** 仅 assistant 条目有：待渲染的组件。 */
  components?: UIResponse[];
}

let localIdSeq = 0;

/** 生成本地条目 id。仅用于 React list key，不需要全局唯一，因此用自增计数即可。 */
function nextLocalId(role: ChatEntry["role"]): string {
  localIdSeq += 1;
  return `local-${role}-${localIdSeq}`;
}

/**
 * 生成会话标识。
 *
 * 后端用它定位内存中的流程状态，因此同一次页面会话必须始终用同一个值——
 * 这里用 useState 的惰性初始化保证它「整个组件生命周期只生成一次」。
 * crypto.randomUUID 在浏览器与 Node 环境均可用；旧环境用随机串兜底。
 */
function createSessionId(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return crypto.randomUUID();
  }
  return `session-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

/** 把 UIAction 转成给用户看的一句话，作为「用户消息」回显到聊天记录里。 */
function describeAction(action: UIAction, entries: ChatEntry[]): string {
  switch (action.type) {
    case "selection": {
      // 回传的是选项 value，展示时尽量翻回 label，找不到才退化为原始值。
      const labels = action.values.map(
        (value) => findOptionLabel(action.componentId, value, entries) ?? value,
      );
      return `已选择：${labels.join("、")}`;
    }
    case "form":
      return `已提交表单（${Object.keys(action.values).length} 个字段）`;
    case "confirmation":
      return action.confirmed ? "已确认提交" : "已取消";
    case "action_buttons":
      return `点击了：${findButtonLabel(action.componentId, action.value, entries) ?? action.value}`;
    case "text":
      return action.message;
  }
}

/** 从历史组件中反查某个 select 选项的展示文案。 */
function findOptionLabel(
  componentId: string,
  value: string,
  entries: ChatEntry[],
): string | undefined {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    for (const component of entries[i].components ?? []) {
      if (component.type === "selection" && component.id === componentId) {
        const option = component.options.find((item) => item.value === value);
        if (option) {
          return option.label;
        }
      }
    }
  }
  return undefined;
}

/** 从历史组件中反查某个操作按钮的展示文案。 */
function findButtonLabel(
  componentId: string,
  value: string,
  entries: ChatEntry[],
): string | undefined {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    for (const component of entries[i].components ?? []) {
      if (component.type === "action_buttons" && component.id === componentId) {
        const button = component.buttons.find((item) => item.value === value);
        if (button) {
          return button.label;
        }
      }
    }
  }
  return undefined;
}

/**
 * AIChatContainer —— 驱动「UI 响应协议」的聊天容器。
 *
 * 它同时承载两条输入通道，最终都汇聚到 ChatEntry[] 这一份状态上：
 *   1. 文本输入  → POST /api/ui-chat/chat   （让模型决定渲染什么）
 *   2. UI 操作   → POST /api/ui-chat/action （把用户点击回传，推进状态机）
 * 两个接口返回的都是同一种 AIUIResponse，因此追加逻辑可以共用（appendAssistant）。
 *
 * 关于交互态：只有「最后一条 assistant 消息」里的组件是可点的。
 * 一旦用户产生新操作，旧组件会被禁用——因为它们对应的流程节点已经翻篇，
 * 再点会与服务端的当前状态错位。
 */
export function AIChatContainer() {
  const [sessionId] = useState(createSessionId);
  const [entries, setEntries] = useState<ChatEntry[]>([]);
  const [input, setInput] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  const bottomRef = useRef<HTMLDivElement>(null);

  // 有新消息或进入加载态时滚到底部，保证最新内容可见。
  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [entries, loading]);

  /** 追加一条 assistant 消息及其组件。 */
  function appendAssistant(response: AIUIResponse) {
    setEntries((prev) => [
      ...prev,
      {
        id: nextLocalId("assistant"),
        role: "assistant",
        text: response.message,
        components: response.components,
      },
    ]);
  }

  function describeError(caught: unknown): string {
    return caught instanceof Error ? caught.message : String(caught);
  }

  /** 通道一：发送文本输入。 */
  async function handleSend(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();

    const text = input.trim();
    if (!text || loading) {
      return;
    }

    setError("");
    setEntries((prev) => [
      ...prev,
      { id: nextLocalId("user"), role: "user", text },
    ]);
    setInput("");
    setLoading(true);

    try {
      appendAssistant(await api.uiChat(sessionId, text));
    } catch (caught) {
      setError(describeError(caught));
    } finally {
      setLoading(false);
    }
  }

  /** 通道二：处理来自任意组件的 UI 操作。 */
  async function handleAction(action: UIAction) {
    if (loading) {
      return;
    }

    setError("");
    // 先把用户的操作回显成一条消息，让对话流保持「用户 → 助手」的因果顺序。
    setEntries((prev) => [
      ...prev,
      {
        id: nextLocalId("user"),
        role: "user",
        text: describeAction(action, prev),
      },
    ]);
    setLoading(true);

    try {
      appendAssistant(await api.uiAction(sessionId, action));
    } catch (caught) {
      setError(describeError(caught));
    } finally {
      setLoading(false);
    }
  }

  const lastIndex = entries.length - 1;

  return (
    <div className="flex h-full flex-col rounded-xl border border-neutral-200 bg-white dark:border-neutral-800 dark:bg-neutral-900">
      <div className="flex-1 space-y-4 overflow-y-auto p-4">
        {entries.length === 0 ? (
          <div className="py-10 text-center text-sm text-neutral-400">
            <p>试试输入「我要提一个新需求」，或「查看需求 REQ-20240315-001」。</p>
          </div>
        ) : (
          entries.map((entry, index) => (
            <div
              key={entry.id}
              className={`flex ${entry.role === "user" ? "justify-end" : "justify-start"}`}
            >
              {entry.role === "user" ? (
                <span className="max-w-[75%] rounded-2xl rounded-br-sm bg-indigo-600 px-3 py-2 text-sm text-white">
                  {entry.text}
                </span>
              ) : (
                <div className="w-full max-w-[85%] space-y-3">
                  {entry.text ? (
                    <p className="whitespace-pre-wrap break-words text-sm text-neutral-800 dark:text-neutral-200">
                      {entry.text}
                    </p>
                  ) : null}
                  {entry.components?.map((component, componentIndex) => (
                    <ComponentRenderer
                      key={`${entry.id}-${componentIndex}`}
                      response={component}
                      onAction={handleAction}
                      // 仅最新一条消息的组件可交互；loading 期间全部禁用，防止重复提交。
                      disabled={loading || index !== lastIndex}
                    />
                  ))}
                </div>
              )}
            </div>
          ))
        )}

        {loading ? (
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
            // Enter 发送、Shift+Enter 换行——与 /chat 页保持一致的习惯。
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
          disabled={loading || !input.trim()}
          className="rounded-md bg-indigo-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-indigo-500 disabled:cursor-not-allowed disabled:opacity-60"
        >
          发送
        </button>
      </form>
    </div>
  );
}
