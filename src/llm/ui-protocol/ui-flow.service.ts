import { Injectable } from '@nestjs/common';
import type {
  AIUIResponse,
  RequirementFlowStage,
  UIAction,
  UIActionButtonsComponent,
  UIConfirmationComponent,
  UIFormComponent,
  UISelectionComponent,
  UIStepsComponent,
  UITableComponent,
} from './ui-types.js';

/**
 * UIFlowService —— 需求分析流程的「确定性状态机」。
 *
 * 职责边界：
 *   - 本服务完全**不调用模型**，只依据「当前阶段 + 用户操作」决定下一步（确定性、可预测）。
 *   流程类交互（选类型 → 填详情 → 确认 → 提交）的跳转规则是固定的，
 *   交给模型反而会出现「该确认时又给表单」「漏掉进度条」等不稳定行为；
 *   把固定部分收敛成状态机，系统整体才可控、可测试。
 *
 * ⚠️ 本服务是**无状态**的纯函数：不持有任何会话状态（advance 接收旧状态、返回新状态）。
 *   状态的持久化交给 ConversationInteractionService（写入 Conversation.interactionState），
 *   因此进程重启、换设备都不会丢失进行中的流程，多实例之间也天然共享。
 */

/** 交互流程状态：由 ConversationInteractionService 持久化在 Conversation.interactionState。 */
export interface UIFlowState {
  stage: RequirementFlowStage;
  /** 用户在 selection 组件里选择的需求类型 value。 */
  requirementType?: string;
  /** 对应的展示文案，便于回显。 */
  requirementTypeLabel?: string;
  /** 用户在 form 组件里填写的详情（字段名 → 值）。 */
  details?: Record<string, string | number>;
  /**
   * 分析完成后的阶段（仅 stage = completed 时有意义）：
   *   - review：报告已产出，正在需求评审；
   *   - schedule：评审已通过，正在排期开发；
   *   - 缺省：分析失败转人工，流程停在需求分析。
   */
  completedPhase?: 'review' | 'schedule';
}

/** 一次推进的结果：新状态 + 要返回给前端的回复。 */
export interface UIFlowStep {
  state: UIFlowState;
  response: AIUIResponse;
}

/**
 * 需求分析流程的固定步骤。
 * 抽成常量是为了让「进度条」与「状态机」共用同一份定义——
 * 无论哪个阶段渲染 steps，步骤名称与顺序都不会出现两处不一致。
 */
const REQUIREMENT_STEPS = [
  { key: 'submit', title: '提交需求' },
  { key: 'analyze', title: '需求分析' },
  { key: 'review', title: '需求评审' },
  { key: 'schedule', title: '排期开发' },
] as const;

/** 需求类型的候选值（与 selection 组件的 value 一一对应）。 */
const REQUIREMENT_TYPE_OPTIONS = [
  { value: 'feature', label: '新功能需求', description: '增加全新的业务功能' },
  {
    value: 'improvement',
    label: '功能优化',
    description: '改进已有功能的体验或性能',
  },
  {
    value: 'bugfix',
    label: '缺陷修复',
    description: '修复线上或测试环境的问题',
  },
  {
    value: 'refactor',
    label: '技术重构',
    description: '不改变外部行为的技术改造',
  },
] as const;

/**
 * 每个阶段「应该」接收的操作类型。
 *
 * 用途：advance 在处理前校验操作与阶段是否匹配，拒绝旧组件/乱序操作导致的跳步
 * （例如在 idle 阶段直接回传 confirmation，把流程一步推到 completed）。
 * 这不是业务规则，而是「状态机只能沿既定路径前进」的一致性保证。
 */
const EXPECTED_ACTION_TYPE: Record<RequirementFlowStage, UIAction['type']> = {
  idle: 'selection',
  collecting_details: 'form',
  confirming: 'confirmation',
  completed: 'action_buttons',
  // 被澄清闸门打回后只接受纯文本补充：表单信息已经收过一次，不再要求重填。
  awaiting_supplement: 'text',
};

@Injectable()
export class UIFlowService {
  /** 初始状态：尚未选择需求类型。 */
  initialState(): UIFlowState {
    return { stage: 'idle' };
  }

  /** 流程启动时渲染的第一个回复（选择需求类型）。 */
  startResponse(): AIUIResponse {
    return {
      message: '请选择需求类型，我会据此收集需求详情。',
      // 进度条 + 选择卡：首次进入和被澄清闸门打回时都会走到这里，
      // 统一把进度条拉回第 0 步，用户能直观看到「流程回到了提交需求」。
      components: [this.buildSteps(0), this.buildTypeSelection()],
    };
  }

  /**
   * 处理一次 UI 操作，返回新状态与下一步回复。
   *
   * 纯函数：只依赖入参 state 与 action，不读写任何存储——持久化交给调用方。
   *
   * @param state  当前流程状态。
   * @param action 用户在 UI 上产生的操作（选择 / 提交表单 / 确认 / 点按钮 / 输入文本）。
   */
  advance(state: UIFlowState, action: UIAction): UIFlowStep {
    // 阶段校验：非自由文本的操作必须与当前阶段期望的类型一致；
    // 否则说明是旧组件或乱序操作，直接拒绝，避免状态机被跳步带偏。
    if (
      action.type !== 'text' &&
      action.type !== EXPECTED_ACTION_TYPE[state.stage]
    ) {
      throw new Error(
        `操作类型 ${action.type} 与当前阶段 ${state.stage} 不匹配`,
      );
    }

    // 按 action.type 分发：UIAction 是可辨识联合，TS 会在每个分支里把 action 收窄到具体类型。
    switch (action.type) {
      case 'selection':
        return this.onSelection(state, action);
      case 'form':
        return this.onFormSubmit(state, action);
      case 'confirmation':
        return this.onConfirmation(state, action);
      case 'action_buttons':
        return this.onActionButton(state, action);
      case 'text':
        // 自由文本不改变阶段，只把当前阶段对应的组件重新渲染一遍，
        // 起到「引导用户回到流程正轨」的作用。
        return { state, response: this.renderStage(state) };
    }
  }

  // ------------------------------------------------------------------------
  // 各操作的确定性处理
  // ------------------------------------------------------------------------

  /** 用户选择了需求类型 → 进入「收集详情」阶段，返回表单 + 进度条。 */
  private onSelection(
    state: UIFlowState,
    action: Extract<UIAction, { type: 'selection' }>,
  ): UIFlowStep {
    // 约定单选取第一个值；即便客户端多传，也只认首个，保证状态唯一。
    const value = action.values[0] ?? '';
    const option = REQUIREMENT_TYPE_OPTIONS.find(
      (item) => item.value === value,
    );
    const nextState: UIFlowState = {
      ...state,
      stage: 'collecting_details',
      requirementType: value,
      requirementTypeLabel: option?.label ?? value,
    };

    return {
      state: nextState,
      response: {
        message: `已选择需求类型「${nextState.requirementTypeLabel}」，请补充需求详情。`,
        // 进度条放前面让用户先看到所处阶段，再看到要填的表单。
        components: [this.buildSteps(0), this.buildDetailsForm(nextState)],
      },
    };
  }

  /** 用户提交了详情表单 → 进入「等待确认」阶段，返回 confirmation + steps。 */
  private onFormSubmit(
    state: UIFlowState,
    action: Extract<UIAction, { type: 'form' }>,
  ): UIFlowStep {
    const nextState: UIFlowState = {
      ...state,
      stage: 'confirming',
      details: action.values,
    };

    return {
      state: nextState,
      response: {
        message: '请核对以下信息，确认无误后提交需求分析。',
        // 测试期望：此处应返回 confirmation 组件 + steps 组件。
        components: [this.buildConfirmation(nextState), this.buildSteps(0)],
      },
    };
  }

  /** 用户在确认框上点了确认 / 取消。 */
  private onConfirmation(
    state: UIFlowState,
    action: Extract<UIAction, { type: 'confirmation' }>,
  ): UIFlowStep {
    // 未确认（点了取消）→ 退回详情阶段，允许继续修改。
    if (!action.confirmed) {
      const nextState: UIFlowState = {
        ...state,
        stage: 'collecting_details',
      };

      return {
        state: nextState,
        response: {
          message: '已取消提交，你可以继续修改需求详情。',
          components: [this.buildSteps(0), this.buildDetailsForm(nextState)],
        },
      };
    }

    // 已确认 → 本次提交流程走完，流程推进到「需求分析」阶段。
    // 注意：这里只返回「分析中」的进度条，不返回操作按钮——
    // 真正的报告与后续动作要等 analyze 跑完后再由 afterAnalysisResponse 生成，
    // 否则按钮会先于报告出现，等报告消息落库后又变成历史组件而不可点。
    const nextState: UIFlowState = {
      ...state,
      stage: 'completed',
    };

    return {
      state: nextState,
      response: {
        message: '需求已提交，正在进入需求分析阶段。',
        // current = 1：第一步「提交需求」已完成，「需求分析」成为当前步骤。
        components: [this.buildSteps(1)],
      },
    };
  }

  /**
   * 分析结束后的收尾回复：把「进度条 + 后续操作」放进一条新的 assistant 消息。
   *
   * 为什么单独一个方法？
   *   分析结果只有跑完才知道，而它是决定流程能否向前的唯一依据：
   *   - completed：自动推进到「需求评审」，并提供「评审通过，进入排期」；
   *   - failed：停在「需求分析」，只给查看列表 / 重新提交，不假装已评审。
   *   由状态机统一生成组件，保证进度条与按钮永远和真实阶段一致。
   */
  afterAnalysisResponse(
    state: UIFlowState,
    status: 'completed' | 'failed',
  ): AIUIResponse {
    if (status === 'failed') {
      return {
        message: '需求分析未完成，已转入人工复核。你可以查看需求列表或重新提交需求。',
        components: [
          this.buildSteps(1),
          this.buildCompletionActions(undefined),
        ],
      };
    }

    // 分析成功 → 自动进入评审阶段（completedPhase = review）。
    return this.renderCompleted({
      ...state,
      stage: 'completed',
      completedPhase: 'review',
    });
  }

  /** 用户点击了操作按钮。 */
  private onActionButton(
    state: UIFlowState,
    action: Extract<UIAction, { type: 'action_buttons' }>,
  ): UIFlowStep {
    switch (action.value) {
      case 'view_list':
        return {
          state,
          response: {
            message: '这是最近提交的需求列表。',
            // 表格之后重新带上进度条与后续动作：
            // 只返回表格会让这条消息变成最后一条、表格下面没有按钮，
            // 用户就再也点不到「评审通过 / 再提一个」了。
            components: [
              this.buildRequirementTable(state),
              ...this.renderCompleted(state).components,
            ],
          },
        };

      case 'pass_review':
        // 只有评审阶段才能通过；其它阶段点进来（旧组件/伪造请求）保持原状态。
        if (state.stage !== 'completed' || state.completedPhase !== 'review') {
          return {
            state,
            response: {
              message: '当前阶段不需要评审确认。',
              components: this.renderStage(state).components,
            },
          };
        }

        return {
          state: { ...state, completedPhase: 'schedule' },
          response: {
            message: '评审已通过，已进入排期开发阶段。',
            components: [
              this.buildSteps(3),
              this.buildCompletionActions('schedule'),
            ],
          },
        };

      case 'create_another':
        // 重置回 idle，重新走一遍提交流程。
        return {
          state: { stage: 'idle' },
          response: {
            message: '好的，请选择新需求的类型。',
            components: [this.buildSteps(0), this.buildTypeSelection()],
          },
        };

      default:
        // 未知动作值：不改变状态，只回一段文本提示，避免状态机被非法输入带偏。
        return {
          state,
          response: {
            message: `暂不支持的操作：${action.value}`,
            components: [
              { type: 'text', content: '请从界面提供的按钮中选择。' },
            ],
          },
        };
    }
  }

  // ------------------------------------------------------------------------
  // 组件构造（把「数据 → UI 组件」的映射收敛在这里，处理函数只关心状态流转）
  // ------------------------------------------------------------------------

  /** 依据当前阶段，重新渲染该阶段对应的组件。 */
  private renderStage(state: UIFlowState): AIUIResponse {
    switch (state.stage) {
      case 'idle':
        return {
          message: '请先选择需求类型。',
          components: [this.buildSteps(0), this.buildTypeSelection()],
        };
      case 'collecting_details':
        return {
          message: '请补充需求详情。',
          components: [this.buildSteps(0), this.buildDetailsForm(state)],
        };
      case 'confirming':
        return {
          message: '请确认后再提交。',
          components: [this.buildConfirmation(state), this.buildSteps(0)],
        };
      case 'completed':
        return this.renderCompleted(state);
      case 'awaiting_supplement':
        return {
          message:
            '已保留你之前填写的需求信息。请直接在输入框补充下面的内容后发送，无需重新选择类型或填写表单。',
          components: [
            this.buildSteps(1),
            {
              type: 'text',
              content: '补充示例：核心目标是……；使用角色是……；关键约束是……。',
            },
          ],
        };
    }
  }

  /**
   * 分析完成后的阶段渲染（completed 阶段专用）。
   * completedPhase 决定进度条停在哪一步，以及提供哪些下一步动作。
   */
  private renderCompleted(state: UIFlowState): AIUIResponse {
    if (state.completedPhase === 'review') {
      return {
        message: '需求分析已完成，已进入需求评审阶段。',
        components: [
          this.buildSteps(2),
          this.buildCompletionActions('review'),
        ],
      };
    }

    if (state.completedPhase === 'schedule') {
      return {
        message: '评审已通过，已进入排期开发阶段。',
        components: [
          this.buildSteps(3),
          this.buildCompletionActions('schedule'),
        ],
      };
    }

    return {
      message: '需求分析未完成，已转入人工复核。',
      components: [
        this.buildSteps(1),
        this.buildCompletionActions(undefined),
      ],
    };
  }

  /** 需求类型选择卡片。 */
  private buildTypeSelection(): UISelectionComponent {
    return {
      type: 'selection',
      id: 'requirement-type',
      title: '请选择需求类型',
      description: '不同类型对应不同的后续处理流程',
      multiple: false,
      options: REQUIREMENT_TYPE_OPTIONS.map((option) => ({
        value: option.value,
        label: option.label,
        description: option.description,
      })),
      submitLabel: '下一步',
    };
  }

  /** 需求详情表单，覆盖 input / select / textarea / date / number 五种字段类型。 */
  private buildDetailsForm(state: UIFlowState): UIFormComponent {
    return {
      type: 'form',
      id: 'requirement-details',
      title: '需求详情',
      description: `需求类型：${state.requirementTypeLabel ?? '未选择'}`,
      submitLabel: '提交需求分析',
      fields: [
        {
          name: 'title',
          label: '需求标题',
          type: 'input',
          required: true,
          placeholder: '用一句话概括需求',
        },
        {
          name: 'priority',
          label: '优先级',
          type: 'select',
          required: true,
          options: [
            { value: 'P0', label: 'P0 - 最高' },
            { value: 'P1', label: 'P1 - 高' },
            { value: 'P2', label: 'P2 - 中' },
            { value: 'P3', label: 'P3 - 低' },
          ],
        },
        {
          name: 'expectedDate',
          label: '期望上线日期',
          type: 'date',
          required: true,
        },
        {
          name: 'description',
          label: '需求描述',
          type: 'textarea',
          required: true,
          placeholder: '描述业务背景、目标与验收标准',
        },
        {
          name: 'scope',
          label: '影响范围',
          type: 'textarea',
          placeholder: '涉及哪些模块 / 用户角色',
        },
        {
          name: 'estimatedUsers',
          label: '预估影响用户数',
          type: 'number',
          min: 0,
          helperText: '用于评估影响面与优先级',
        },
      ],
    };
  }

  /** 提交前的确认对话框，摘要取自用户填写的详情。 */
  private buildConfirmation(state: UIFlowState): UIConfirmationComponent {
    const details = state.details ?? {};

    return {
      type: 'confirmation',
      id: 'submit-analysis',
      title: '确认提交需求分析',
      summary: `即将提交「${details.title ?? '未命名需求'}」进行需求分析。`,
      // 只列出「值得让用户再核对一眼」的字段，而不是把整个表单原样搬过来。
      details: [
        { label: '需求类型', value: state.requirementTypeLabel ?? '未选择' },
        { label: '需求标题', value: String(details.title ?? '待补充') },
        { label: '优先级', value: String(details.priority ?? '待补充') },
        { label: '期望上线', value: String(details.expectedDate ?? '待补充') },
        {
          label: '预估影响用户数',
          value: String(details.estimatedUsers ?? '待补充'),
        },
      ],
      confirmLabel: '确认提交',
      cancelLabel: '返回修改',
    };
  }

  /**
   * 构造进度条组件。
   * @param current 当前步骤下标（0 基）。小于它的步骤标 done，等于它的标 current，其余 pending。
   */
  private buildSteps(current: number): UIStepsComponent {
    return {
      type: 'steps',
      id: 'requirement-progress',
      title: '需求分析流程',
      current,
      steps: REQUIREMENT_STEPS.map((step, index) => ({
        key: step.key,
        title: step.title,
        status:
          index < current ? 'done' : index === current ? 'current' : 'pending',
      })),
    };
  }

  /**
   * 分析结束后的下一步动作按钮组。
   * @param phase 当前完成态：review 额外提供「评审通过」；schedule / undefined 只保留通用动作。
   */
  private buildCompletionActions(
    phase?: 'review' | 'schedule',
  ): UIActionButtonsComponent {
    return {
      type: 'action_buttons',
      id: 'requirement-next-actions',
      title: '接下来',
      buttons: [
        ...(phase === 'review'
          ? [
              {
                value: 'pass_review',
                label: '评审通过，进入排期',
                style: 'primary' as const,
              },
            ]
          : []),
        {
          value: 'view_list',
          label: '查看需求列表',
          // 评审阶段把主按钮让给「评审通过」，其它阶段「查看列表」是主操作。
          style: phase === 'review' ? undefined : ('primary' as const),
        },
        { value: 'create_another', label: '再提一个需求' },
      ],
    };
  }

  /**
   * 需求列表表格。
   * 演示环境没有真实的持久化需求库，因此除当前会话这条数据外，其余为示例数据，
   * 目的是展示 table 组件如何批量承载结构化数据。
   */
  private buildRequirementTable(state: UIFlowState): UITableComponent {
    const details = state.details ?? {};

    const currentRow =
      state.stage === 'completed'
        ? [
            {
              code: 'REQ-20240315-001',
              title: String(details.title ?? '未命名需求'),
              type: state.requirementTypeLabel ?? '未选择',
              priority: String(details.priority ?? '-'),
              status: '需求分析中',
            },
          ]
        : [];

    return {
      type: 'table',
      id: 'requirement-list',
      title: '需求列表',
      columns: [
        { key: 'code', header: '需求编号' },
        { key: 'title', header: '标题' },
        { key: 'type', header: '类型' },
        { key: 'priority', header: '优先级' },
        { key: 'status', header: '状态' },
      ],
      rows: [
        ...currentRow,
        {
          code: 'REQ-20240310-007',
          title: '支持手机号登录',
          type: '新功能需求',
          priority: 'P1',
          status: '需求评审',
        },
        {
          code: 'REQ-20240308-003',
          title: '优化订单列表加载速度',
          type: '功能优化',
          priority: 'P2',
          status: '排期开发',
        },
      ],
    };
  }
}
