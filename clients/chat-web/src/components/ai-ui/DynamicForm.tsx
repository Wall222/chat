"use client";

import { useState, type ChangeEvent, type FormEvent } from "react";
import type { UIAction, UIFormComponent, UIFormField } from "@/lib/types";

interface DynamicFormProps {
  component: UIFormComponent;
  onAction: (action: UIAction) => void;
  disabled?: boolean;
}

/** 输入类控件的公共样式，避免五种字段类型各写一遍。 */
const FIELD_CLASS =
  "w-full rounded-md border border-neutral-300 bg-transparent px-3 py-2 text-sm outline-none transition-colors focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500 disabled:cursor-not-allowed disabled:opacity-60 dark:border-neutral-700";

/**
 * 动态表单：按后端下发的字段描述渲染控件，提交后把「字段名 → 值」回传。
 *
 * 之所以叫「动态」，是因为字段不是写死的 JSX，而是运行时的数据（UIFormField[]）。
 * 因此这里只需为支持的 5 种字段类型各写一个渲染分支，就能组合出任意表单。
 *
 * 值的暂存统一用 string（浏览器表单的原生形态），只在提交时把 number 字段转成数字，
 * 这样输入过程中不会因为「空字符串转数字变成 NaN」而产生半成品状态。
 */
export function DynamicForm({
  component,
  onAction,
  disabled = false,
}: DynamicFormProps) {
  const [values, setValues] = useState<Record<string, string>>({});
  const [error, setError] = useState("");

  function setValue(name: string, value: string) {
    setValues((prev) => ({ ...prev, [name]: value }));
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();

    if (disabled) {
      return;
    }

    // 前端做一次必填校验，能立刻给出反馈、省掉一次网络往返。
    // 注意这只是体验优化，服务端仍应独立校验（前端校验不可信）。
    const missing = component.fields.filter(
      (field) => field.required && !values[field.name]?.trim(),
    );
    if (missing.length > 0) {
      setError(`请填写：${missing.map((field) => field.label).join("、")}`);
      return;
    }

    setError("");

    const result: Record<string, string | number> = {};
    for (const field of component.fields) {
      const raw = values[field.name] ?? "";
      if (raw === "") {
        // 未填写的可选字段直接省略，而不是回传空串——
        // 让「用户没填」和「用户填了空」在协议层面保持一致。
        continue;
      }
      result[field.name] = field.type === "number" ? Number(raw) : raw;
    }

    onAction({ type: "form", componentId: component.id, values: result });
  }

  /** 单个字段 → 控件。类型不匹配的字段（如 select 缺 options）退化为普通输入。 */
  function renderField(field: UIFormField) {
    const value = values[field.name] ?? "";
    // 所有控件共享的属性。placeholder 不放在这里：<select> 不接受该属性，
    // 它的占位提示改由第一个空值 <option> 承担。
    const common = {
      id: `${component.id}-${field.name}`,
      name: field.name,
      value,
      disabled,
      className: FIELD_CLASS,
      onChange: (
        event: ChangeEvent<
          HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement
        >,
      ) => setValue(field.name, event.target.value),
    };

    switch (field.type) {
      case "textarea":
        return (
          <textarea
            {...common}
            rows={4}
            placeholder={field.placeholder}
            className={`${FIELD_CLASS} resize-y`}
          />
        );

      case "select":
        return (
          <select {...common}>
            <option value="">{field.placeholder ?? "请选择"}</option>
            {(field.options ?? []).map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        );

      case "date":
        return <input {...common} type="date" />;

      case "number":
        return (
          <input {...common} type="number" min={field.min} max={field.max} />
        );

      default:
        return (
          <input {...common} type="text" placeholder={field.placeholder} />
        );
    }
  }

  return (
    <form
      onSubmit={handleSubmit}
      className="rounded-xl border border-neutral-200 bg-white p-4 dark:border-neutral-800 dark:bg-neutral-900"
    >
      <h3 className="text-sm font-semibold">{component.title}</h3>
      {component.description ? (
        <p className="mt-1 text-xs text-neutral-500 dark:text-neutral-400">
          {component.description}
        </p>
      ) : null}

      <div className="mt-3 space-y-3">
        {component.fields.map((field) => (
          <div key={field.name}>
            <label
              htmlFor={`${component.id}-${field.name}`}
              className="mb-1 block text-xs font-medium text-neutral-600 dark:text-neutral-400"
            >
              {field.label}
              {field.required ? (
                <span className="ml-0.5 text-red-500">*</span>
              ) : null}
            </label>
            {renderField(field)}
            {field.helperText ? (
              <p className="mt-1 text-xs text-neutral-400">
                {field.helperText}
              </p>
            ) : null}
          </div>
        ))}
      </div>

      {error ? (
        <p className="mt-3 rounded-md bg-red-50 px-3 py-2 text-xs text-red-600 dark:bg-red-950/40 dark:text-red-400">
          {error}
        </p>
      ) : null}

      <button
        type="submit"
        disabled={disabled}
        className="mt-4 rounded-md bg-indigo-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-indigo-500 disabled:cursor-not-allowed disabled:opacity-60"
      >
        {component.submitLabel ?? "提交"}
      </button>
    </form>
  );
}
