"use client";

import type { UICardComponent } from "@/lib/types";

interface InfoCardProps {
  component: UICardComponent;
}

/**
 * 信息展示卡片：只读地呈现单条业务对象（需求详情、商品信息等）。
 *
 * 它不产生任何 UIAction —— 纯展示，不参与交互，因此无需 onAction 属性。
 * imageUrl 用原生 <img>：卡片图片来自模型/后端下发的任意地址，
 * 走 next/image 需要预先配置 remotePatterns，对演示场景属于过度约束。
 */
export function InfoCard({ component }: InfoCardProps) {
  return (
    <div className="overflow-hidden rounded-xl border border-neutral-200 bg-white dark:border-neutral-800 dark:bg-neutral-900">
      {component.imageUrl ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={component.imageUrl}
          alt={component.title}
          className="h-40 w-full object-cover"
        />
      ) : null}

      <div className="p-4">
        <h3 className="text-sm font-semibold">{component.title}</h3>
        {component.subtitle ? (
          <p className="mt-0.5 text-xs text-neutral-500 dark:text-neutral-400">
            {component.subtitle}
          </p>
        ) : null}

        <dl className="mt-3 divide-y divide-neutral-100 dark:divide-neutral-800">
          {component.fields.map((field) => (
            <div
              key={field.label}
              className="flex items-start justify-between gap-4 py-2"
            >
              <dt className="shrink-0 text-xs text-neutral-500 dark:text-neutral-400">
                {field.label}
              </dt>
              <dd className="text-right text-sm text-neutral-900 dark:text-neutral-100">
                {field.value}
              </dd>
            </div>
          ))}
        </dl>

        {component.footer ? (
          <p className="mt-3 border-t border-neutral-100 pt-3 text-xs text-neutral-400 dark:border-neutral-800">
            {component.footer}
          </p>
        ) : null}
      </div>
    </div>
  );
}
