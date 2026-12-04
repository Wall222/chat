"use client";

import type { UITableComponent } from "@/lib/types";

interface DataTableProps {
  component: UITableComponent;
}

/**
 * 数据表格：批量展示结构化数据。
 *
 * rows 是「列 key → 单元格文本」的映射，与 columns[].key 对应。
 * 取值时用 `row[column.key] ?? ""` 兜底：模型偶尔会漏填某列，
 * 渲染成空白比渲染成 "undefined" 更可控。
 *
 * 外层套 overflow-x-auto：列多时表格横向滚动，而不是把整页撑破。
 */
export function DataTable({ component }: DataTableProps) {
  return (
    <div className="rounded-xl border border-neutral-200 bg-white p-4 dark:border-neutral-800 dark:bg-neutral-900">
      {component.title ? (
        <h3 className="mb-3 text-sm font-semibold">{component.title}</h3>
      ) : null}

      <div className="overflow-x-auto">
        <table className="w-full border-collapse text-sm">
          <thead>
            <tr className="border-b border-neutral-200 dark:border-neutral-800">
              {component.columns.map((column) => (
                <th
                  key={column.key}
                  className="whitespace-nowrap px-3 py-2 text-left text-xs font-medium text-neutral-500 dark:text-neutral-400"
                >
                  {column.header}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {component.rows.length === 0 ? (
              <tr>
                <td
                  colSpan={component.columns.length}
                  className="px-3 py-4 text-center text-xs text-neutral-400"
                >
                  暂无数据
                </td>
              </tr>
            ) : (
              component.rows.map((row, rowIndex) => (
                // 行没有稳定业务 id，用下标作 key：表格是一次性快照、不会重排。
                <tr
                  key={rowIndex}
                  className="border-b border-neutral-100 last:border-0 dark:border-neutral-800/60"
                >
                  {component.columns.map((column) => (
                    <td
                      key={column.key}
                      className="whitespace-nowrap px-3 py-2 text-neutral-800 dark:text-neutral-200"
                    >
                      {row[column.key] ?? ""}
                    </td>
                  ))}
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
