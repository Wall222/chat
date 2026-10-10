"use client";

import { useState } from "react";
import type { RequirementResult } from "@autix/contracts";
import { api } from "@/lib/api";

/** 默认输入：打开页面即可直接点「抽取」体验，无需先想一段需求文本。 */
const DEFAULT_INPUT = "用户注册时必须绑定手机号，密码至少8位";

/**
 * 需求结构化抽取页。
 *
 * 对应后端 `POST /requirement/extract`：输入一段自然语言需求，
 * 由模型抽成结构化字段 { action, constraints, entities }。
 * 该接口无需登录（见 app.controller.ts 未加 JwtAuthGuard），任何人都能用。
 *
 * 结果区刻意做两层展示：
 *   - 结构化卡片：把 action / constraints / entities 分开渲染，便于快速阅读；
 *   - 原始 JSON（折叠）：保留后端原样返回，便于核对字段与教学观察。
 */
export default function RequirementPage() {
  const [input, setInput] = useState(DEFAULT_INPUT);
  const [result, setResult] = useState<RequirementResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  async function handleSubmit() {
    const text = input.trim();
    if (!text || loading) {
      return;
    }

    setLoading(true);
    setError("");
    setResult(null);

    try {
      setResult(await api.extractRequirement(text));
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="mx-auto w-full max-w-3xl px-4 py-8">
      <h1 className="text-xl font-semibold">需求结构化抽取</h1>
      <p className="mt-1 text-sm text-neutral-500 dark:text-neutral-400">
        输入一段自然语言需求，模型会抽取其中的动作、约束与涉及实体。
      </p>

      <div className="mt-6 rounded-xl border border-neutral-200 bg-white p-4 dark:border-neutral-800 dark:bg-neutral-900">
        <textarea
          value={input}
          onChange={(event) => setInput(event.target.value)}
          rows={5}
          placeholder="请输入需求文本，例如：用户注册时必须绑定手机号，密码至少8位"
          className="w-full resize-y rounded-md border border-neutral-300 bg-transparent px-3 py-2 text-sm outline-none transition-colors focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500 dark:border-neutral-700"
        />

        <div className="mt-3 flex items-center gap-3">
          <button
            type="button"
            onClick={handleSubmit}
            disabled={loading || !input.trim()}
            className="rounded-md bg-indigo-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-indigo-500 disabled:cursor-not-allowed disabled:opacity-60"
          >
            {loading ? "抽取中…" : "抽取"}
          </button>
          <span className="text-xs text-neutral-400">
            调用 POST /requirement/extract
          </span>
        </div>

        {error ? (
          <p className="mt-3 rounded-md bg-red-50 px-3 py-2 text-sm text-red-600 dark:bg-red-950/40 dark:text-red-400">
            {error}
          </p>
        ) : null}
      </div>

      {result ? <RequirementResultView result={result} /> : null}
    </div>
  );
}

/** 把结构化结果渲染成卡片列表，并附带可折叠的原始 JSON。 */
function RequirementResultView({ result }: { result: RequirementResult }) {
  if (result.requirements.length === 0) {
    return (
      <div className="mt-6 rounded-xl border border-neutral-200 bg-white p-4 text-sm text-neutral-500 dark:border-neutral-800 dark:bg-neutral-900">
        模型未抽取到任何需求条目。
      </div>
    );
  }

  return (
    <div className="mt-6 space-y-4">
      {result.requirements.map((requirement, index) => (
        // 结果来自模型、没有稳定的业务 id，只能用数组下标作为 key——
        // 这里列表是「一次性快照」、不会重排，因此下标 key 是可接受的。
        <div
          key={index}
          className="rounded-xl border border-neutral-200 bg-white p-4 dark:border-neutral-800 dark:bg-neutral-900"
        >
          <div className="flex items-center gap-2">
            <span className="rounded bg-indigo-50 px-2 py-0.5 text-xs font-medium text-indigo-700 dark:bg-indigo-950/50 dark:text-indigo-300">
              需求 {index + 1}
            </span>
          </div>

          <p className="mt-3 text-sm">
            <span className="font-medium text-neutral-500 dark:text-neutral-400">
              动作：
            </span>
            <span className="text-neutral-900 dark:text-neutral-100">
              {requirement.action}
            </span>
          </p>

          <div className="mt-3">
            <p className="text-sm font-medium text-neutral-500 dark:text-neutral-400">
              约束：
            </p>
            {requirement.constraints.length === 0 ? (
              <p className="mt-1 text-sm text-neutral-400">无</p>
            ) : (
              <ul className="mt-1 list-inside list-disc space-y-0.5 text-sm text-neutral-800 dark:text-neutral-200">
                {requirement.constraints.map((constraint, i) => (
                  <li key={i}>{constraint}</li>
                ))}
              </ul>
            )}
          </div>

          <div className="mt-3">
            <p className="text-sm font-medium text-neutral-500 dark:text-neutral-400">
              实体：
            </p>
            {requirement.entities.length === 0 ? (
              <p className="mt-1 text-sm text-neutral-400">无</p>
            ) : (
              <div className="mt-1 flex flex-wrap gap-2">
                {requirement.entities.map((entity, i) => (
                  <span
                    key={i}
                    className="rounded-full bg-neutral-100 px-2.5 py-0.5 text-xs text-neutral-700 dark:bg-neutral-800 dark:text-neutral-300"
                  >
                    {entity}
                  </span>
                ))}
              </div>
            )}
          </div>
        </div>
      ))}

      <details className="rounded-xl border border-neutral-200 bg-white p-4 dark:border-neutral-800 dark:bg-neutral-900">
        <summary className="cursor-pointer text-sm font-medium text-neutral-600 dark:text-neutral-400">
          查看原始 JSON
        </summary>
        <pre className="mt-3 overflow-x-auto rounded-md bg-neutral-50 p-3 text-xs text-neutral-800 dark:bg-neutral-950 dark:text-neutral-200">
          {JSON.stringify(result, null, 2)}
        </pre>
      </details>
    </div>
  );
}
