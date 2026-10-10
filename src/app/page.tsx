"use client";

import Link from "next/link";
import { useAuth } from "@/lib/auth-context";

/**
 * 首页：核心功能的入口导航。
 *
 * 用「功能卡片」而不是自动跳转，是为了让使用者（尤其是教学场景）一眼看到
 * 当前前端覆盖了哪些能力，并能自由选择先体验哪一个。
 * 这是一个客户端组件，因为要根据登录态显示不同的提示文案。
 */
export default function Home() {
  const { user, ready } = useAuth();

  return (
    <div className="mx-auto w-full max-w-4xl px-4 py-12">
      <h1 className="text-2xl font-semibold tracking-tight">Autix Chat</h1>
      <p className="mt-2 max-w-2xl text-sm text-neutral-500 dark:text-neutral-400">
        基于 NestJS + LangChain 的后端能力演示前端。当前覆盖核心产品功能：
        多轮会话聊天、需求结构化抽取与 AI UI 交互协议。
      </p>

      <p className="mt-4 text-sm">
        {!ready ? (
          <span className="text-neutral-400">正在恢复登录状态…</span>
        ) : user ? (
          <span className="text-neutral-600 dark:text-neutral-400">
            已登录：<span className="font-medium">{user.username}</span>
          </span>
        ) : (
          <span className="text-neutral-500 dark:text-neutral-400">
            当前未登录。会话功能需要登录，
            <Link
              href="/login"
              className="text-indigo-600 hover:underline dark:text-indigo-400"
            >
              点此登录
            </Link>
            。
          </span>
        )}
      </p>

      <div className="mt-8 grid gap-4 sm:grid-cols-2">
        <FeatureCard
          href="/chat"
          title="会话聊天"
          description="创建会话并与助手多轮对话，历史消息持久化到 PostgreSQL，刷新或换设备都不丢。"
          action="进入会话"
        />
        <FeatureCard
          href="/requirement"
          title="需求结构化抽取"
          description="输入一段自然语言需求，抽取其中的动作、约束与实体，无需登录即可体验。"
          action="开始抽取"
        />
        <FeatureCard
          href="/chat"
          title="AI UI 交互协议"
          description="模型返回结构化 UI 组件（选择、表单、确认、卡片、步骤、表格），前端动态渲染并把用户操作回传以推进流程。该能力已并入会话页右侧面板。"
          action="进入会话"
        />
      </div>
    </div>
  );
}

/** 首页功能入口卡片。 */
function FeatureCard({
  href,
  title,
  description,
  action,
}: {
  href: string;
  title: string;
  description: string;
  action: string;
}) {
  return (
    <Link
      href={href}
      className="group flex flex-col rounded-xl border border-neutral-200 bg-white p-5 transition-colors hover:border-indigo-400 dark:border-neutral-800 dark:bg-neutral-900 dark:hover:border-indigo-600"
    >
      <h2 className="text-base font-semibold">{title}</h2>
      <p className="mt-2 flex-1 text-sm text-neutral-500 dark:text-neutral-400">
        {description}
      </p>
      <span className="mt-4 text-sm font-medium text-indigo-600 group-hover:underline dark:text-indigo-400">
        {action} →
      </span>
    </Link>
  );
}
