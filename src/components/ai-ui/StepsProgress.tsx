"use client";

import type { UIStepsComponent, UIStepStatus } from "@/lib/types";

interface StepsProgressProps {
  component: UIStepsComponent;
}

/** 每种状态对应的圆点配色。集中成映射，避免在 JSX 里堆叠三元表达式。 */
const DOT_CLASS: Record<UIStepStatus, string> = {
  done: "border-indigo-600 bg-indigo-600 text-white",
  current:
    "border-indigo-600 bg-white text-indigo-600 dark:bg-neutral-900 dark:text-indigo-400",
  pending:
    "border-neutral-300 bg-white text-neutral-400 dark:border-neutral-600 dark:bg-neutral-900",
};

/** 每种状态对应的标题配色。 */
const TITLE_CLASS: Record<UIStepStatus, string> = {
  done: "text-neutral-900 dark:text-neutral-100",
  current: "text-indigo-700 dark:text-indigo-300",
  pending: "text-neutral-400",
};

/**
 * 步骤进度条：展示流程当前处于哪一阶段。
 *
 * 状态由后端给出（steps[].status），本组件不自行根据 current 推断——
 * 这样「服务端是真相来源」，前端只负责把状态翻译成视觉。
 */
export function StepsProgress({ component }: StepsProgressProps) {
  return (
    <div className="rounded-xl border border-neutral-200 bg-white p-4 dark:border-neutral-800 dark:bg-neutral-900">
      {component.title ? (
        <h3 className="mb-3 text-sm font-semibold">{component.title}</h3>
      ) : null}

      <ol className="flex items-start">
        {component.steps.map((step, index) => (
          <li key={step.key} className="flex flex-1 flex-col items-center">
            <div className="flex w-full items-center">
              {/* 左侧连接线：第一步没有左线，用一个不可见的占位保持各列对齐。 */}
              <span
                className={`h-px flex-1 ${
                  index === 0
                    ? "invisible"
                    : step.status === "pending"
                      ? "bg-neutral-200 dark:bg-neutral-700"
                      : "bg-indigo-500"
                }`}
              />
              <span
                className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-full border text-xs font-medium ${DOT_CLASS[step.status]}`}
              >
                {step.status === "done" ? "✓" : index + 1}
              </span>
              <span
                className={`h-px flex-1 ${
                  index === component.steps.length - 1
                    ? "invisible"
                    : step.status === "done"
                      ? "bg-indigo-500"
                      : "bg-neutral-200 dark:bg-neutral-700"
                }`}
              />
            </div>

            <span
              className={`mt-2 text-center text-xs font-medium ${TITLE_CLASS[step.status]}`}
            >
              {step.title}
            </span>
            {step.description ? (
              <span className="mt-0.5 text-center text-[11px] text-neutral-400">
                {step.description}
              </span>
            ) : null}
          </li>
        ))}
      </ol>
    </div>
  );
}
