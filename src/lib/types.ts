/**
 * 前端与后端共享的响应类型。
 *
 * 为什么前端要自己写一份、而不直接 import 后端的类型？
 * 因为前后端是两个独立的构建单元（不同的 tsconfig / 运行环境），前端不应依赖
 * 后端的源码。这里只按「后端实际返回的 JSON 形状」声明类型，属于前后端之间的
 * 最小契约。真正需要跨端复用的契约（如需求抽取结果）已经放在 @autix/contracts 里，
 * 那种才会两边共同 import。
 */

/** 登录/注册成功后返回的用户信息（对应后端 PublicUser，不含密码哈希）。 */
export interface User {
  id: string;
  username: string;
  /** 后端返回的是 ISO 字符串（Date 经 JSON 序列化后的形态）。 */
  createdAt: string;
}

/** POST /api/auth/register、/api/auth/login 的响应体。 */
export interface AuthResponse {
  accessToken: string;
  user: User;
}

/** 会话列表项（对应 Prisma 的 Conversation 模型）。 */
export interface Conversation {
  id: string;
  userId: string;
  title: string;
  createdAt: string;
  updatedAt: string;
}

/** 消息发送方。后端用 Prisma 枚举，序列化后就是这两个字面量。 */
export type MessageRole = "USER" | "ASSISTANT";

/** 单条消息（对应 Prisma 的 Message 模型）。 */
export interface Message {
  id: string;
  conversationId: string;
  role: MessageRole;
  content: string;
  /** 结构化附加信息。AI 交互协议下，assistant 消息用它携带待渲染的组件。 */
  metadata: { components?: UIResponse[] } | null;
  createdAt: string;
}

/** POST /api/conversations/:id/chat 的响应体。 */
export interface ChatReply {
  conversationId: string;
  reply: string;
}

/**
 * 流式聊天中后端推送的「步骤事件」。
 *
 * agent 是后端编排层的逻辑节点名（classifier / extract / clarify / analysis /
 * risk / summary / query / chat）。前端只用于展示进度，不应据此做业务判断——
 * 真正的结果始终以 done 事件里的完整响应为准。
 */
export interface ChatStreamStep {
  agent: string;
  status: "succeeded" | "failed";
  durationMs: number;
  error?: string;
}

/* ---------------------------------------------------------------------------
 * AI UI 响应协议
 *
 * 对应后端 services/chat/src/llm/ui-protocol/ui-types.ts。
 * 仍然遵循本文件开头的原则：前端不 import 后端源码，只按「后端实际返回的 JSON 形状」
 * 声明一份镜像类型。后端任何协议变更都需要在此同步（这也是前后端契约需要被测试覆盖的原因）。
 * 每个组件都带 type 字段作为判别式，渲染器据此分发。
 * ------------------------------------------------------------------------- */

/** 按钮视觉样式。 */
export type UIButtonStyle = "primary" | "default" | "danger";

/** 选择组件的一个候选项。 */
export interface UISelectionOption {
  value: string;
  label: string;
  description?: string;
}

/** 动态表单支持的字段类型。 */
export type UIFormFieldType =
  | "input"
  | "select"
  | "textarea"
  | "date"
  | "number";

/** select 字段的可选项。 */
export interface UIFormFieldOption {
  value: string;
  label: string;
}

/** 表单字段描述。 */
export interface UIFormField {
  name: string;
  label: string;
  type: UIFormFieldType;
  required?: boolean;
  placeholder?: string;
  helperText?: string;
  /** 仅 type = "select" 时使用。 */
  options?: UIFormFieldOption[];
  /** 仅 type = "number" 时使用。 */
  min?: number;
  max?: number;
}

/** 通用「标签 - 值」展示单元。 */
export interface UIKeyValue {
  label: string;
  value: string;
}

/** 表格列定义。 */
export interface UITableColumn {
  key: string;
  header: string;
}

/** 表格一行：列 key → 单元格文本。 */
export type UITableRow = Record<string, string>;

/** 步骤状态。 */
export type UIStepStatus = "pending" | "current" | "done";

/** 步骤项。 */
export interface UIStep {
  key: string;
  title: string;
  description?: string;
  status: UIStepStatus;
}

/** 操作按钮。 */
export interface UIButton {
  value: string;
  label: string;
  style?: UIButtonStyle;
}

/** 纯文本 / Markdown 回复。 */
export interface UITextComponent {
  type: "text";
  content: string;
  format?: "plain" | "markdown";
}

/** 单选 / 多选卡片。 */
export interface UISelectionComponent {
  type: "selection";
  id: string;
  title: string;
  description?: string;
  multiple: boolean;
  options: UISelectionOption[];
  submitLabel?: string;
}

/** 动态表单。 */
export interface UIFormComponent {
  type: "form";
  id: string;
  title: string;
  description?: string;
  fields: UIFormField[];
  submitLabel?: string;
}

/** 确认对话框。 */
export interface UIConfirmationComponent {
  type: "confirmation";
  id: string;
  title: string;
  summary: string;
  details?: UIKeyValue[];
  confirmLabel?: string;
  cancelLabel?: string;
}

/** 信息展示卡片。 */
export interface UICardComponent {
  type: "card";
  id: string;
  title: string;
  subtitle?: string;
  fields: UIKeyValue[];
  imageUrl?: string;
  footer?: string;
}

/** 步骤进度条。 */
export interface UIStepsComponent {
  type: "steps";
  id: string;
  title?: string;
  current: number;
  steps: UIStep[];
}

/** 数据表格。 */
export interface UITableComponent {
  type: "table";
  id: string;
  title?: string;
  columns: UITableColumn[];
  rows: UITableRow[];
}

/** 操作按钮组。 */
export interface UIActionButtonsComponent {
  type: "action_buttons";
  id: string;
  title?: string;
  buttons: UIButton[];
}

/** 八种 UI 组件构成的可辨识联合。 */
export type UIResponse =
  | UITextComponent
  | UISelectionComponent
  | UIFormComponent
  | UIConfirmationComponent
  | UICardComponent
  | UIStepsComponent
  | UITableComponent
  | UIActionButtonsComponent;

/** 一次 AI 回复：一段说明 + 一组待渲染组件。 */
export interface AIUIResponse {
  message: string;
  components: UIResponse[];
}

/** 用户在 UI 上的操作，回传给 /api/conversations/:id/action。 */
export type UIAction =
  | { type: "selection"; componentId: string; values: string[] }
  | {
      type: "form";
      componentId: string;
      values: Record<string, string | number>;
    }
  | { type: "confirmation"; componentId: string; confirmed: boolean }
  | { type: "action_buttons"; componentId: string; value: string }
  | { type: "text"; message: string };
