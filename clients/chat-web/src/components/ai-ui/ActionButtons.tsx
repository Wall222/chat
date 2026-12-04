"use client";

import type { UIAction, UIActionButtonsComponent, UIButtonStyle } from "@/lib/types";

interface ActionButtonsProps {
  component: UIActionButtonsComponent;
  onAction: (action: UIAction) => void;
  disabled?: boolean;
}

/** 按钮样式名 → Tailwind className。集中映射，避免每个按钮重复写。 */
const STYLE_CLASS: Record<UIButtonStyle, string> = {
  primary:
    "bg-indigo-600 text-white hover:bg-indigo-500 border border-transparent",
  default:
    "border border-neutral-300 text-neutral-700 hover:bg-neutral-100 dark:border-neutral-700 dark:text-neutral-300 dark:hover:bg-neutral-800",
  danger: "bg-red-600 text-white hover:bg-red-500 border border-transparent",
};

/**
 * 操作按钮组：渲染一组可点击的动作按钮。
 *
 * 点击后回传的是 button.value（动作值），而不是 label（展示文案）——
 * 文案可以随时改，动作值才是前后端约定的稳定标识。
 */
export function ActionButtons({
  component,
  onAction,
  disabled = false,
}: ActionButtonsProps) {
  return (
    <div className="rounded-xl border border-neutral-200 bg-white p-4 dark:border-neutral-800 dark:bg-neutral-900">
      {component.title ? (
        <h3 className="mb-3 text-sm font-semibold">{component.title}</h3>
      ) : null}

      <div className="flex flex-wrap gap-2">
        {component.buttons.map((button) => (
          <button
            key={button.value}
            type="button"
            disabled={disabled}
            onClick={() =>
              onAction({
                type: "action_buttons",
                componentId: component.id,
                value: button.value,
              })
            }
            className={`rounded-md px-4 py-2 text-sm font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-60 ${
              STYLE_CLASS[button.style ?? "default"]
            }`}
          >
            {button.label}
          </button>
        ))}
      </div>
    </div>
  );
}
