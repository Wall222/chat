"use client";

import { useState } from "react";
import type { UIAction, UISelectionComponent } from "@/lib/types";

interface SelectionCardProps {
  component: UISelectionComponent;
  onAction: (action: UIAction) => void;
  /** 历史消息里的旧组件会被禁用，避免用户操作一个已经过期的界面。 */
  disabled?: boolean;
}

/**
 * 选择卡片：渲染单选 / 多选选项。
 *
 * 交互约定：
 *   - 单选：点击某个选项立即回调 onAction（少一次「提交」点击，符合选卡片的直觉）；
 *   - 多选：点击累积选中项，再由底部按钮统一提交。
 * 两种模式共用同一份「选中态」，只是触发时机不同。
 */
export function SelectionCard({
  component,
  onAction,
  disabled = false,
}: SelectionCardProps) {
  const [selected, setSelected] = useState<string[]>([]);

  /** 把选中值按协议包装成 UIAction 回传。componentId 用于让服务端知道是哪个组件被操作。 */
  function submit(values: string[]) {
    onAction({ type: "selection", componentId: component.id, values });
  }

  function handleOptionClick(value: string) {
    if (disabled) {
      return;
    }

    if (!component.multiple) {
      submit([value]);
      return;
    }

    setSelected((prev) =>
      prev.includes(value)
        ? prev.filter((item) => item !== value)
        : [...prev, value],
    );
  }

  return (
    <div className="rounded-xl border border-neutral-200 bg-white p-4 dark:border-neutral-800 dark:bg-neutral-900">
      <h3 className="text-sm font-semibold">{component.title}</h3>
      {component.description ? (
        <p className="mt-1 text-xs text-neutral-500 dark:text-neutral-400">
          {component.description}
        </p>
      ) : null}

      <div className="mt-3 space-y-2">
        {component.options.map((option) => {
          const active = selected.includes(option.value);

          return (
            <button
              key={option.value}
              type="button"
              onClick={() => handleOptionClick(option.value)}
              disabled={disabled}
              className={`block w-full rounded-lg border px-3 py-2 text-left transition-colors disabled:cursor-not-allowed disabled:opacity-60 ${
                active
                  ? "border-indigo-500 bg-indigo-50 dark:border-indigo-500 dark:bg-indigo-950/50"
                  : "border-neutral-200 hover:border-indigo-400 hover:bg-neutral-50 dark:border-neutral-700 dark:hover:border-indigo-600 dark:hover:bg-neutral-800"
              }`}
            >
              <span className="flex items-center justify-between gap-3">
                <span className="text-sm font-medium">{option.label}</span>
                {active ? (
                  <span className="text-indigo-600 dark:text-indigo-400">✓</span>
                ) : null}
              </span>
              {option.description ? (
                <span className="mt-0.5 block text-xs text-neutral-500 dark:text-neutral-400">
                  {option.description}
                </span>
              ) : null}
            </button>
          );
        })}
      </div>

      {component.multiple ? (
        <button
          type="button"
          onClick={() => submit(selected)}
          disabled={disabled || selected.length === 0}
          className="mt-3 rounded-md bg-indigo-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-indigo-500 disabled:cursor-not-allowed disabled:opacity-60"
        >
          {component.submitLabel ?? "提交"}
        </button>
      ) : null}
    </div>
  );
}
