"use client";

import type { UIAction, UIResponse } from "@/lib/types";
import { ActionButtons } from "./ActionButtons";
import { ConfirmationDialog } from "./ConfirmationDialog";
import { DataTable } from "./DataTable";
import { DynamicForm } from "./DynamicForm";
import { InfoCard } from "./InfoCard";
import { SelectionCard } from "./SelectionCard";
import { StepsProgress } from "./StepsProgress";

export interface ComponentRendererProps {
  /** 后端下发的一个 UI 组件描述。 */
  response: UIResponse;
  /** 交互类组件产生操作时回调，由容器负责回传后端。 */
  onAction: (action: UIAction) => void;
  /** 是否禁用交互（用于历史消息里的旧组件）。 */
  disabled?: boolean;
}

/**
 * 组件映射器：根据 UIResponse.type 分发到对应的 React 组件。
 *
 * 它是「协议 → 界面」的唯一翻译层：
 *   - 上层（会话页 chat/page.tsx）只管拿到 UIResponse[]；
 *   - 下层各组件只关心自己的字段，互不感知。
 * 将来新增一种组件类型，只需在这里加一个 case 并实现对应组件。
 *
 * 用 switch（而非 Record 映射）是刻意的：switch 的穷举性可以被 TypeScript 检查，
 * 若 union 新增了成员却忘了处理，response 会被推断为 never 而报错（前提是不写 default）。
 * 这里的 default 只作为**运行时兜底**——后端版本领先于前端时可能出现未知 type，
 * 返回 null 让界面优雅降级，而不是整页崩溃。
 */
export function ComponentRenderer({
  response,
  onAction,
  disabled = false,
}: ComponentRendererProps) {
  switch (response.type) {
    case "text":
      // 暂不引入 Markdown 渲染库：content 里可能含 Markdown 语法，
      // 这里以纯文本 + 保留换行的方式展示，后续可无痛替换为 markdown 渲染器。
      return (
        <p className="whitespace-pre-wrap break-words text-sm text-neutral-800 dark:text-neutral-200">
          {response.content}
        </p>
      );

    case "selection":
      return (
        <SelectionCard
          component={response}
          onAction={onAction}
          disabled={disabled}
        />
      );

    case "form":
      return (
        <DynamicForm
          component={response}
          onAction={onAction}
          disabled={disabled}
        />
      );

    case "confirmation":
      return (
        <ConfirmationDialog
          component={response}
          onAction={onAction}
          disabled={disabled}
        />
      );

    case "card":
      return <InfoCard component={response} />;

    case "steps":
      return <StepsProgress component={response} />;

    case "table":
      return <DataTable component={response} />;

    case "action_buttons":
      return (
        <ActionButtons
          component={response}
          onAction={onAction}
          disabled={disabled}
        />
      );

    default:
      return null;
  }
}
