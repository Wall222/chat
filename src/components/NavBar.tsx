"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useAuth } from "@/lib/auth-context";

/** 导航项：href 与展示名。集中成数组，新增页面时加一项即可。 */
const NAV_ITEMS = [
  { href: "/", label: "首页" },
  { href: "/chat", label: "会话" },
  { href: "/requirement", label: "需求抽取" },
] as const;

/**
 * 全局顶部导航。
 *
 * 它是客户端组件（"use client"），因为需要：
 *   - usePathname() 读取当前路径，用于高亮「我正处在哪个页面」；
 *   - useAuth() 读取登录状态，决定右上角显示「用户名 + 退出」还是「登录」。
 * 注意 useAuth 依赖 AuthProvider，所以 NavBar 必须渲染在 Provider 内部
 * （见 layout.tsx 的嵌套顺序）。
 */
export function NavBar() {
  const pathname = usePathname();
  const { user, ready, logout } = useAuth();

  return (
    <header className="sticky top-0 z-10 border-b border-neutral-200 bg-white/80 backdrop-blur dark:border-neutral-800 dark:bg-neutral-950/80">
      <nav className="mx-auto flex h-14 w-full max-w-6xl items-center gap-6 px-4">
        <Link href="/" className="text-sm font-semibold tracking-tight">
          Autix <span className="text-indigo-600 dark:text-indigo-400">Chat</span>
        </Link>

        <div className="flex flex-1 items-center gap-1">
          {NAV_ITEMS.map((item) => {
            // 首页要精确匹配，否则 pathname 为 "/chat" 时 "/" 也会被判为激活。
            const active =
              item.href === "/"
                ? pathname === "/"
                : pathname.startsWith(item.href);

            return (
              <Link
                key={item.href}
                href={item.href}
                className={`rounded-md px-3 py-1.5 text-sm transition-colors ${
                  active
                    ? "bg-neutral-100 font-medium text-neutral-900 dark:bg-neutral-800 dark:text-neutral-100"
                    : "text-neutral-600 hover:bg-neutral-100 hover:text-neutral-900 dark:text-neutral-400 dark:hover:bg-neutral-800 dark:hover:text-neutral-100"
                }`}
              >
                {item.label}
              </Link>
            );
          })}
        </div>

        {/* ready 之前不渲染登录区，避免「先闪一下登录按钮又变成用户名」 */}
        {ready ? (
          user ? (
            <div className="flex items-center gap-3 text-sm">
              <span className="text-neutral-600 dark:text-neutral-400">
                {user.username}
              </span>
              <button
                type="button"
                onClick={logout}
                className="rounded-md border border-neutral-300 px-3 py-1.5 text-neutral-700 transition-colors hover:bg-neutral-100 dark:border-neutral-700 dark:text-neutral-300 dark:hover:bg-neutral-800"
              >
                退出
              </button>
            </div>
          ) : (
            <Link
              href="/login"
              className="rounded-md bg-indigo-600 px-3 py-1.5 text-sm font-medium text-white transition-colors hover:bg-indigo-500"
            >
              登录
            </Link>
          )
        ) : null}
      </nav>
    </header>
  );
}
