/**
 * UI 响应协议 —— 类型定义（手写「契约」）。
 *
 * 背景：普通对话接口只能返回一段纯文本，前端无法据此渲染出「选择卡片 / 表单 / 确认框」。
 * 本文件把「模型可以返回哪些 UI 组件」显式地定义成一套 TypeScript 类型，
 * 相当于人和模型之间的一份协议文档。
 *
 * 为什么类型要和 Zod Schema 分开写（见 ui-schemas.ts）？
 *   - 这里定义的是「**给人看**的协议」：字段含义、取值范围一目了然，前端同学照着它写渲染逻辑；
 *   - ui-schemas.ts 定义的是「**给运行时用**的校验器」：它会被转成 JSON Schema 交给模型，
 *     并在模型回包后做一次解析校验。
 * 二者描述同一件事，因此 ui-schemas.ts 末尾用编译期断言保证它们**逐字段一致**，
 * 一旦有人只改了一边，类型检查就会失败，不会悄悄漂移。
 *
 * ⚠️ 每个组件都带 `type` 字段作为「判别式（discriminant）」：
 * 前端只要看 `type` 就能决定用哪个组件去渲染，无需猜测；这也是后面
 * z.discriminatedUnion 能精确匹配的前提。
 */

// --------------------------------------------------------------------------
// 一、通用基础结构（被多个组件复用）
// --------------------------------------------------------------------------

/** 按钮的视觉样式。仅影响外观，不参与业务语义。 */
export type UIButtonStyle = 'primary' | 'default' | 'danger';

/** 选择组件里的一个候选项。 */
export interface UISelectionOption {
  /** 唯一值：用户点选后回传的就是它，而不是展示用的 label。 */
  value: string;
  /** 展示文案。 */
  label: string;
  /** 补充说明，帮助用户做决定。 */
  description?: string;
}

/**
 * 动态表单支持的字段类型。
 * 之所以限定成这五种（而不是让模型自由发挥），是为了让前端能穷举渲染分支。
 */
export type UIFormFieldType =
  | 'input' // 单行文本
  | 'select' // 下拉选择
  | 'textarea' // 多行文本
  | 'date' // 日期
  | 'number'; // 数字

/** select 字段的可选项。 */
export interface UIFormFieldOption {
  value: string;
  label: string;
}

/** 表单中的一个字段描述。 */
export interface UIFormField {
  /** 字段名：表单提交时作为回传对象的 key。 */
  name: string;
  /** 展示标签。 */
  label: string;
  type: UIFormFieldType;
  /** 是否必填，前端据此做前置校验。 */
  required?: boolean;
  placeholder?: string;
  /** 字段下方的辅助说明。 */
  helperText?: string;
  /** 仅 type = 'select' 时使用。 */
  options?: UIFormFieldOption[];
  /** 仅 type = 'number' 时使用，用于限定取值范围。 */
  min?: number;
  max?: number;
}

/** 通用的「标签 - 值」展示单元，供 card / confirmation 复用。 */
export interface UIKeyValue {
  label: string;
  value: string;
}

/** 表格列定义。 */
export interface UITableColumn {
  /** 对应行数据里的 key。 */
  key: string;
  /** 表头展示文案。 */
  header: string;
}

/**
 * 表格的一行。
 * 用 Record 而不是强类型列，是为了让同一张 table 组件能承载任意业务表格
 * （需求列表、分析结果明细……），列结构由 columns 描述，行数据跟着走。
 */
export type UITableRow = Record<string, string>;

/** 流程步骤的状态。 */
export type UIStepStatus = 'pending' | 'current' | 'done';

/** steps 组件里的一个步骤。 */
export interface UIStep {
  key: string;
  title: string;
  description?: string;
  status: UIStepStatus;
}

/** 操作按钮组里的一个按钮。 */
export interface UIButton {
  /** 点击后回传的动作值（不是文案）。 */
  value: string;
  label: string;
  style?: UIButtonStyle;
}

// --------------------------------------------------------------------------
// 二、八种 UI 组件
// --------------------------------------------------------------------------

/** 纯文本 / Markdown 回复：不需要任何交互时使用。 */
export interface UITextComponent {
  type: 'text';
  content: string;
  format?: 'plain' | 'markdown';
}

/** 单选 / 多选卡片：让用户在少量候选项中做选择。 */
export interface UISelectionComponent {
  type: 'selection';
  /** 组件实例 id：用户提交时要原样回传，服务端据此知道是哪个组件被操作了。 */
  id: string;
  title: string;
  description?: string;
  /** true = 多选，false = 单选。 */
  multiple: boolean;
  options: UISelectionOption[];
  submitLabel?: string;
}

/** 动态表单：需要收集多个字段时使用。 */
export interface UIFormComponent {
  type: 'form';
  id: string;
  title: string;
  description?: string;
  fields: UIFormField[];
  submitLabel?: string;
}

/** 确认对话框：在执行有副作用的操作前，展示操作摘要并让用户确认 / 取消。 */
export interface UIConfirmationComponent {
  type: 'confirmation';
  id: string;
  title: string;
  /** 一句话说清「即将发生什么」，是用户决策的主要依据。 */
  summary: string;
  /** 需要用户核对的结构化明细（如需求标题、优先级、上线日期）。 */
  details?: UIKeyValue[];
  confirmLabel?: string;
  cancelLabel?: string;
}

/** 信息展示卡片：只读地呈现单条业务对象（需求详情、商品信息等）。 */
export interface UICardComponent {
  type: 'card';
  id: string;
  title: string;
  subtitle?: string;
  fields: UIKeyValue[];
  imageUrl?: string;
  footer?: string;
}

/** 步骤进度条：展示流程当前处于哪个阶段。 */
export interface UIStepsComponent {
  type: 'steps';
  id: string;
  title?: string;
  /** 当前步骤的下标（0 基）。前端据此高亮。 */
  current: number;
  steps: UIStep[];
}

/** 数据表格：批量展示结构化数据。 */
export interface UITableComponent {
  type: 'table';
  id: string;
  title?: string;
  columns: UITableColumn[];
  rows: UITableRow[];
}

/** 操作按钮组：给用户一组可点击的下一步动作。 */
export interface UIActionButtonsComponent {
  type: 'action_buttons';
  id: string;
  title?: string;
  buttons: UIButton[];
}

/**
 * UIResponse —— 八种组件构成的**可辨识联合**。
 * 前端拿到任意一个元素，switch (response.type) 即可穷举渲染，
 * 且 TypeScript 会在每个分支里自动收窄到具体组件类型。
 */
export type UIResponse =
  | UITextComponent
  | UISelectionComponent
  | UIFormComponent
  | UIConfirmationComponent
  | UICardComponent
  | UIStepsComponent
  | UITableComponent
  | UIActionButtonsComponent;

// --------------------------------------------------------------------------
// 三、AI 的完整回复
// --------------------------------------------------------------------------

/**
 * AIUIResponse —— 一次回复的完整载荷。
 *
 * 为什么要用 components 数组而不是单个组件？
 * 因为一次回复常常需要多个组件配合表达，例如「提交需求分析」时同时给出
 * confirmation（让用户确认）+ steps（展示流程进度）。数组让模型可以自由组合，
 * 这也是本协议相比「一次只返回一个组件」更强的地方。
 */
export interface AIUIResponse {
  /** 自然语言开场 / 说明，和组件一起展示。 */
  message: string;
  /** 需要前端渲染的组件列表，至少一个。 */
  components: UIResponse[];
}

// --------------------------------------------------------------------------
// 四、用户操作回传（UIAction）
// --------------------------------------------------------------------------

/**
 * UIAction —— 用户在 UI 上的操作**回传**给服务端的数据。
 *
 * 与 UIResponse 的关系：UIResponse 是「服务端 → 前端」的渲染指令，
 * UIAction 是「前端 → 服务端」的操作事件，二者通过 componentId 关联
 * （这个 id 就是 UIResponse 里那个 id）。
 *
 * 同样用 `type` 做判别式：type 表示「用户操作了哪一类组件」，
 * 这样状态机（ui-flow.service.ts）就能用同一个 switch 分发处理。
 */
export type UIAction =
  /** 用户在 selection 组件上提交了选择。 */
  | { type: 'selection'; componentId: string; values: string[] }
  /** 用户提交了 form 组件，values 是「字段名 → 输入值」。 */
  | {
      type: 'form';
      componentId: string;
      values: Record<string, string | number>;
    }
  /** 用户在 confirmation 组件上点了确认（true）或取消（false）。 */
  | { type: 'confirmation'; componentId: string; confirmed: boolean }
  /** 用户点击了 action_buttons 里的某个按钮，value 是按钮的动作值。 */
  | { type: 'action_buttons'; componentId: string; value: string }
  /** 用户直接输入了自由文本（没有绑定具体组件）。 */
  | { type: 'text'; message: string };

// --------------------------------------------------------------------------
// 五、需求分析流程的阶段与生成上下文
// --------------------------------------------------------------------------

/**
 * 需求分析系统的流程阶段。
 *
 * 它是「确定性状态机」的状态枚举：由用户的操作一步一步推进
 * （选择类型 → 填写详情 → 确认提交 → 完成），不依赖模型判断，
 * 因此每一步的跳转都是可预测、可测试的。
 */
export type RequirementFlowStage =
  | 'idle' // 会话开始，尚未选择需求类型
  | 'collecting_details' // 已选类型，正在收集需求详情
  | 'confirming' // 详情已填，等待用户确认提交
  | 'completed' // 已提交完成（分析成功后进入评审/排期）
  | 'awaiting_supplement'; // 已填过表单但被澄清闸门打回，改为纯文本补充

/**
 * generateUIResponse 的可选上下文。
 *
 * 它把「模型不可见的会话状态」显式喂给模型，让生成结果与当前流程阶段保持一致，
 * 例如在 confirming 阶段应给出 confirmation 组件，而不是又抛出一个表单。
 */
export interface UIGenerationContext {
  sessionId?: string;
  /** 当前流程阶段。 */
  stage?: RequirementFlowStage;
  /** 已收集到的业务数据（如已选需求类型、已填详情），供模型参考。 */
  collected?: Record<string, unknown>;
}
