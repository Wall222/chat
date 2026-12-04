import { z } from 'zod';
import type {
  AIUIResponse,
  UIAction,
  UIResponse,
} from './ui-types.js';

/**
 * UI 响应协议 —— Zod Schema（运行时校验器）。
 *
 * 本文件与 ui-types.ts 描述同一套协议，但职责不同：
 *   - ui-types.ts 是「给人看的契约」，讲清楚每个字段的业务含义；
 *   - 本文件是「给运行时用的约束」，它会在两处发挥作用：
 *       1) Structured Output：withStructuredOutput 会把这里的 Zod Schema 转成 JSON Schema，
 *          作为「函数签名」告诉模型必须按此格式返回；
 *       2) 模型回包后，LangChain 用同一份 Schema 解析并校验，格式不对会直接报错。
 *
 * 因此这里每个字段都补了 .describe()。因为在 function calling 模式下，
 * 这些描述会进入 JSON Schema 的 description，是模型「理解字段该怎么填」的重要线索——
 * 不写描述，模型很容易把 value/label 混用或漏填。
 *
 * 文件末尾有一段「编译期断言」，保证本文件推导出的类型与 ui-types.ts 的手写类型完全一致，
 * 避免只改一边导致协议漂移。
 */

// --------------------------------------------------------------------------
// 一、通用基础结构
// --------------------------------------------------------------------------

/** 按钮样式：枚举取值，防止模型编造出 'success' 之类的非法值。 */
const buttonStyleSchema = z.enum(['primary', 'default', 'danger']);

const selectionOptionSchema = z.object({
  value: z.string().describe('选项唯一值，用户选择后回传的就是它'),
  label: z.string().describe('选项展示文案'),
  description: z.string().optional().describe('选项补充说明，帮助用户决策'),
});

const formFieldOptionSchema = z.object({
  value: z.string(),
  label: z.string(),
});

const formFieldSchema = z.object({
  name: z.string().describe('字段名，表单提交时作为回传对象的 key'),
  label: z.string().describe('字段展示标签'),
  type: z
    .enum(['input', 'select', 'textarea', 'date', 'number'])
    .describe('字段类型，决定前端用什么控件渲染'),
  required: z.boolean().optional().describe('是否必填'),
  placeholder: z.string().optional(),
  helperText: z.string().optional().describe('字段下方的辅助说明'),
  options: z
    .array(formFieldOptionSchema)
    .optional()
    .describe('仅当 type 为 select 时提供候选项'),
  min: z.number().optional().describe('仅当 type 为 number 时的最小值'),
  max: z.number().optional().describe('仅当 type 为 number 时的最大值'),
});

/** 「标签 - 值」，被 card 与 confirmation 复用。 */
const keyValueSchema = z.object({
  label: z.string(),
  value: z.string().describe('统一用字符串表达，避免前端处理多种类型'),
});

const tableColumnSchema = z.object({
  key: z.string().describe('对应行数据中的字段名'),
  header: z.string().describe('表头文案'),
});

/** 表格行的取值统一为字符串，保证行与行结构一致。 */
const tableRowSchema = z.record(z.string());

const stepSchema = z.object({
  key: z.string(),
  title: z.string(),
  description: z.string().optional(),
  status: z.enum(['pending', 'current', 'done']),
});

const buttonSchema = z.object({
  value: z.string().describe('按钮动作值，点击后回传'),
  label: z.string(),
  style: buttonStyleSchema.optional(),
});

// --------------------------------------------------------------------------
// 二、八种组件的 Schema
// --------------------------------------------------------------------------
// 每个 Schema 的首个字段都是 `type: z.literal('xxx')`：
// 它既是「这个组件是哪一类」的判别式，也是 z.discriminatedUnion 精确匹配的依据。

const textComponentSchema = z.object({
  type: z.literal('text'),
  content: z.string().describe('正文内容，format 为 markdown 时可用 Markdown 语法'),
  format: z.enum(['plain', 'markdown']).optional(),
});

const selectionComponentSchema = z.object({
  type: z.literal('selection'),
  id: z.string().describe('组件实例 id，用户提交时会原样回传'),
  title: z.string(),
  description: z.string().optional(),
  multiple: z.boolean().describe('true 为多选，false 为单选'),
  options: z.array(selectionOptionSchema).min(1).describe('候选项，至少一个'),
  submitLabel: z.string().optional().describe('提交按钮文案'),
});

const formComponentSchema = z.object({
  type: z.literal('form'),
  id: z.string(),
  title: z.string(),
  description: z.string().optional(),
  fields: z.array(formFieldSchema).min(1).describe('表单字段列表，至少一个'),
  submitLabel: z.string().optional(),
});

const confirmationComponentSchema = z.object({
  type: z.literal('confirmation'),
  id: z.string(),
  title: z.string(),
  summary: z.string().describe('一句话说明即将执行的操作，是用户决策的主要依据'),
  details: z
    .array(keyValueSchema)
    .optional()
    .describe('需要用户核对的结构化明细'),
  confirmLabel: z.string().optional(),
  cancelLabel: z.string().optional(),
});

const cardComponentSchema = z.object({
  type: z.literal('card'),
  id: z.string(),
  title: z.string(),
  subtitle: z.string().optional(),
  fields: z.array(keyValueSchema).describe('卡片内展示的标签-值列表'),
  imageUrl: z.string().optional(),
  footer: z.string().optional(),
});

const stepsComponentSchema = z.object({
  type: z.literal('steps'),
  id: z.string(),
  title: z.string().optional(),
  current: z.number().int().nonnegative().describe('当前步骤下标（0 基）'),
  steps: z.array(stepSchema).min(1),
});

const tableComponentSchema = z.object({
  type: z.literal('table'),
  id: z.string(),
  title: z.string().optional(),
  columns: z.array(tableColumnSchema).min(1),
  rows: z.array(tableRowSchema),
});

const actionButtonsComponentSchema = z.object({
  type: z.literal('action_buttons'),
  id: z.string(),
  title: z.string().optional(),
  buttons: z.array(buttonSchema).min(1),
});

/**
 * uiResponseSchema —— 单个 UI 组件的统一 Schema。
 *
 * 用 z.discriminatedUnion（而不是 z.union）的关键差别：
 *   z.union 会「逐个尝试」各分支，报错时也只能给出笼统信息；
 *   discriminatedUnion 先读 `type` 字段，直接命中对应分支——
 *   既更快，也让「模型把 type 写错」这类错误能被精确定位到具体分支。
 */
export const uiResponseSchema = z.discriminatedUnion('type', [
  textComponentSchema,
  selectionComponentSchema,
  formComponentSchema,
  confirmationComponentSchema,
  cardComponentSchema,
  stepsComponentSchema,
  tableComponentSchema,
  actionButtonsComponentSchema,
]);

/**
 * aiUIResponseSchema —— 模型的完整回复：一段说明 + 一组组件。
 *
 * 注意 components 是「组件的数组」：这正是支持
 * 「confirmation + steps 同时返回」这类组合场景的原因。
 */
export const aiUIResponseSchema = z.object({
  message: z.string().describe('给用户的自然语言开场说明，会和组件一起展示'),
  components: z
    .array(uiResponseSchema)
    .min(1)
    .describe('需要前端渲染的 UI 组件列表，至少一个；一次回复可包含多个组件组合展示'),
});

/**
 * uiActionSchema —— 用户操作回传数据的校验器。
 *
 * 它用在 Controller 的入参边界：客户端（不可信）传来的 action 先过一遍校验，
 * 非法结构直接在入口被拒绝，而不是让脏数据流进状态机。
 */
export const uiActionSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('selection'),
    componentId: z.string(),
    values: z.array(z.string()),
  }),
  z.object({
    type: z.literal('form'),
    componentId: z.string(),
    values: z.record(z.union([z.string(), z.number()])),
  }),
  z.object({
    type: z.literal('confirmation'),
    componentId: z.string(),
    confirmed: z.boolean(),
  }),
  z.object({
    type: z.literal('action_buttons'),
    componentId: z.string(),
    value: z.string(),
  }),
  z.object({ type: z.literal('text'), message: z.string() }),
]);

// --------------------------------------------------------------------------
// 三、编译期一致性断言
// --------------------------------------------------------------------------
// 下面几行的作用是：让 TypeScript 检查「Schema 推导出的类型」与
// ui-types.ts 里手写的类型是否**双向可赋值**（即结构完全一致）。
// 只要有人只改了一边，`true satisfies false` 会立刻报错，从而在编译期暴露协议漂移。
// 之所以用「双向」，是因为单向可赋值存在「类型 A 更宽」时也能通过的情况，无法真正保证一致。

/** A 与 B 互相可赋值时才为 true（元组包裹可避免联合类型的分发效应）。 */
type MutuallyAssignable<A, B> = [A] extends [B]
  ? [B] extends [A]
    ? true
    : false
  : false;

const _uiResponseMatchesTypes = true satisfies MutuallyAssignable<
  z.infer<typeof uiResponseSchema>,
  UIResponse
>;
const _aiUIResponseMatchesTypes = true satisfies MutuallyAssignable<
  z.infer<typeof aiUIResponseSchema>,
  AIUIResponse
>;
const _uiActionMatchesTypes = true satisfies MutuallyAssignable<
  z.infer<typeof uiActionSchema>,
  UIAction
>;

// 引用一次，避免「声明后未使用」的告警；无任何运行时开销。
void _uiResponseMatchesTypes;
void _aiUIResponseMatchesTypes;
void _uiActionMatchesTypes;
