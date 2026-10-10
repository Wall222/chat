"use client";

import type { UIConfirmationComponent, UIAction } from "@/lib/types";

interface ConfirmationDialogProps {
  component: UIConfirmationComponent;
  onAction: (action: UIAction) => void;
  disabled?: boolean;
}

/**
 * 确认对话框：展示操作摘要 + 确认 / 取消。
 *
 * 它是「有副作用操作」前的最后一道闸门。因此结构刻意突出**摘要**（summary）与
 * **待核对明细**（details），并把默认焦点/视觉权重给「确认」按钮。
 * 两个按钮都回传同一种 UIAction，用 confirmed 布尔值区分用户的选择。
 */
export function ConfirmationDialog({
  component,
  onAction,
  disabled = false,
}: ConfirmationDialogProps) {
  function respond(confirmed: boolean) {
    onAction({ type: "confirmation", componentId: component.id, confirmed });
  }

  return (
    <div className="rounded-xl border border-amber-300 bg-amber-50 p-4 dark:border-amber-700/60 dark:bg-amber-950/30">
      <h3 className="text-sm font-semibold text-amber-900 dark:text-amber-200">
        {component.title}
      </h3>
      <p className="mt-1 text-sm text-amber-800 dark:text-amber-300">
        {component.summary}
      </p>

      {component.details && component.details.length > 0 ? (
        <dl className="mt-3 divide-y divide-amber-200 rounded-lg border border-amber-200 bg-white/70 dark:divide-amber-800/60 dark:border-amber-800/60 dark:bg-neutral-900/60">
          {component.details.map((detail) => (
            <div
              key={detail.label}
              className="flex items-start justify-between gap-4 px-3 py-2"
            >
              <dt className="text-xs text-neutral-500 dark:text-neutral-400">
                {detail.label}
              </dt>
              <dd className="text-right text-xs font-medium text-neutral-900 dark:text-neutral-100">
                {detail.value}
              </dd>
            </div>
          ))}
        </dl>
      ) : null}

      <div className="mt-4 flex items-center gap-2">
        <button
          type="button"
          onClick={() => respond(true)}
          disabled={disabled}
          className="rounded-md bg-indigo-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-indigo-500 disabled:cursor-not-allowed disabled:opacity-60"
        >
          {component.confirmLabel ?? "确认"}
        </button>
        <button
          type="button"
          onClick={() => respond(false)}
          disabled={disabled}
          className="rounded-md border border-neutral-300 px-4 py-2 text-sm font-medium text-neutral-700 transition-colors hover:bg-neutral-100 disabled:cursor-not-allowed disabled:opacity-60 dark:border-neutral-700 dark:text-neutral-300 dark:hover:bg-neutral-800"
        >
          {component.cancelLabel ?? "取消"}
        </button>
      </div>
    </div>
  );
}
