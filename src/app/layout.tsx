import type { Metadata } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import "./globals.css";
import { AuthProvider } from "@/lib/auth-context";
import { NavBar } from "@/components/NavBar";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  title: "Autix Chat",
  description: "基于 LangChain + NestJS 的需求分析与多轮对话演示",
};

/**
 * 根布局（Root Layout）。它是唯一必须包含 <html>/<body> 的组件，
 * 且在所有页面之间共享、不会随路由切换重新挂载——
 * 因此把「认证状态提供者」和「全局导航」放在这里是正确的位置：
 *   - AuthProvider 只初始化一次，切换页面不会重置登录态；
 *   - NavBar 常驻顶部，页面切换时只有下方 children 区域变化。
 *
 * 注意嵌套顺序：NavBar 内部用到了 useAuth()，所以它必须在 AuthProvider
 * 的子树里，否则 useAuth 找不到 Context 会抛错。
 */
export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html
      lang="zh-CN"
      className={`${geistSans.variable} ${geistMono.variable} h-full antialiased`}
    >
      <body className="flex min-h-full flex-col bg-neutral-50 text-neutral-900 dark:bg-neutral-950 dark:text-neutral-100">
        <AuthProvider>
          <NavBar />
          <main className="flex-1">{children}</main>
        </AuthProvider>
      </body>
    </html>
  );
}
