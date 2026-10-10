"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { useAuth } from "@/lib/auth-context";

/** 表单所处的模式：登录或注册。两者字段完全相同，用同一个表单切换提交动作。 */
type Mode = "login" | "register";

/**
 * 登录 / 注册页。
 *
 * 设计要点：
 *   - 登录与注册共用一套输入框，仅切换提交时调用的接口，避免维护两份近乎相同的表单；
 *   - 注册成功后后端会直接返回 token（见 auth.controller.ts），因此注册即登录，
 *     无需「注册完再登录一次」；
 *   - 成功后跳转 `/chat`，因为会话功能是登录后的主要落点。
 *
 * 这是一个客户端组件：表单交互依赖 useState，且要用 useRouter 做跳转。
 */
export default function LoginPage() {
  const router = useRouter();
  const { user, ready, login, register } = useAuth();

  const [mode, setMode] = useState<Mode>("login");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);

  /**
   * 提交表单。
   *
   * 无论登录还是注册，成功路径是一样的：认证上下文已经把 token 写进 localStorage
   * 与内存，这里只需导航。错误统一由 ApiError.message 呈现——
   * 例如「用户名或密码错误」（401）、「用户名 xxx 已被占用」（409）、
   * 「password 长度不能少于 6 位」（400），后端文案已经足够可读。
   */
  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSubmitting(true);
    setError("");

    try {
      if (mode === "login") {
        await login(username.trim(), password);
      } else {
        await register(username.trim(), password);
      }
      router.push("/chat");
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setSubmitting(false);
    }
  }

  /** 已登录用户不需要再看表单，给一个直接进入会话页的入口。 */
  if (ready && user) {
    return (
      <div className="mx-auto w-full max-w-md px-4 py-16">
        <div className="rounded-xl border border-neutral-200 bg-white p-8 text-center dark:border-neutral-800 dark:bg-neutral-900">
          <h1 className="text-lg font-semibold">你已登录</h1>
          <p className="mt-2 text-sm text-neutral-500 dark:text-neutral-400">
            当前账号：{user.username}
          </p>
          <Link
            href="/chat"
            className="mt-6 inline-block rounded-md bg-indigo-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-indigo-500"
          >
            进入会话
          </Link>
        </div>
      </div>
    );
  }

  return (
    <div className="mx-auto w-full max-w-md px-4 py-16">
      <div className="rounded-xl border border-neutral-200 bg-white p-8 shadow-sm dark:border-neutral-800 dark:bg-neutral-900">
        <h1 className="text-lg font-semibold">
          {mode === "login" ? "登录" : "注册新账号"}
        </h1>
        <p className="mt-1 text-sm text-neutral-500 dark:text-neutral-400">
          登录后即可创建会话，与助手进行多轮对话。
        </p>

        {/* 登录/注册切换：用两个按钮模拟 Tab，选中态通过背景色区分 */}
        <div className="mt-6 grid grid-cols-2 gap-1 rounded-lg bg-neutral-100 p-1 dark:bg-neutral-800">
          {(["login", "register"] as const).map((item) => (
            <button
              key={item}
              type="button"
              onClick={() => {
                setMode(item);
                setError("");
              }}
              className={`rounded-md py-1.5 text-sm transition-colors ${
                mode === item
                  ? "bg-white font-medium text-neutral-900 shadow-sm dark:bg-neutral-700 dark:text-neutral-100"
                  : "text-neutral-600 hover:text-neutral-900 dark:text-neutral-400 dark:hover:text-neutral-200"
              }`}
            >
              {item === "login" ? "登录" : "注册"}
            </button>
          ))}
        </div>

        <form onSubmit={handleSubmit} className="mt-6 space-y-4">
          <div>
            <label
              htmlFor="username"
              className="mb-1 block text-sm font-medium text-neutral-700 dark:text-neutral-300"
            >
              用户名
            </label>
            <input
              id="username"
              value={username}
              onChange={(event) => setUsername(event.target.value)}
              autoComplete="username"
              required
              className="w-full rounded-md border border-neutral-300 bg-transparent px-3 py-2 text-sm outline-none transition-colors focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500 dark:border-neutral-700"
              placeholder="请输入用户名"
            />
          </div>

          <div>
            <label
              htmlFor="password"
              className="mb-1 block text-sm font-medium text-neutral-700 dark:text-neutral-300"
            >
              密码
            </label>
            <input
              id="password"
              type="password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              autoComplete={mode === "login" ? "current-password" : "new-password"}
              required
              minLength={6}
              className="w-full rounded-md border border-neutral-300 bg-transparent px-3 py-2 text-sm outline-none transition-colors focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500 dark:border-neutral-700"
              placeholder="至少 6 位"
            />
          </div>

          {error ? (
            <p className="rounded-md bg-red-50 px-3 py-2 text-sm text-red-600 dark:bg-red-950/40 dark:text-red-400">
              {error}
            </p>
          ) : null}

          <button
            type="submit"
            disabled={submitting}
            className="w-full rounded-md bg-indigo-600 py-2 text-sm font-medium text-white transition-colors hover:bg-indigo-500 disabled:cursor-not-allowed disabled:opacity-60"
          >
            {submitting
              ? mode === "login"
                ? "登录中…"
                : "注册中…"
              : mode === "login"
                ? "登录"
                : "注册并登录"}
          </button>
        </form>

        {/* 本地教学提示：后端会在启动时幂等创建该默认管理员账号（见 user.service.ts） */}
        <p className="mt-6 text-xs text-neutral-400 dark:text-neutral-500">
          本地开发默认管理员：<code>admin</code> / <code>admin123</code>
        </p>
      </div>
    </div>
  );
}
