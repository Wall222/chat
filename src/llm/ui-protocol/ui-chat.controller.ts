import { BadRequestException, Body, Controller, Post } from '@nestjs/common';
import { UIFlowService } from './ui-flow.service.js';
import { uiActionSchema } from './ui-schemas.js';
import { UIResponseService } from './ui-response.service.js';
import type { AIUIResponse } from './ui-types.js';

/**
 * UI 对话路由（/api/ui-chat）。
 *
 * 本控制器只做「入参校验 + 转发」，不承载任何业务规则：
 *   - 输入交给 UIResponseService（模型驱动，生成 UI）；
 *   - 操作交给 UIFlowService（状态机驱动，推进流程）。
 *
 * 两条接口对应 UI 交互的两个方向：
 *   POST /chat   用户「说话」     → 服务端决定渲染什么组件；
 *   POST /action 用户「操作组件」 → 服务端推进流程并返回下一步。
 */
@Controller('api/ui-chat')
export class UIChatController {
  constructor(
    private readonly uiResponseService: UIResponseService,
    private readonly uiFlowService: UIFlowService,
  ) {}

  /**
   * POST /api/ui-chat/chat
   * 入参：{ sessionId, input }，返回 AIUIResponse（message + components[]）。
   *
   * 例：input = '我要提一个新需求' → 返回 selection 组件让用户选择需求类型。
   */
  @Post('chat')
  async chat(
    @Body() body: { sessionId: string; input: string },
  ): Promise<AIUIResponse> {
    // 当前为无状态调用：暂未接入会话历史，因此 history 传空数组。
    // context 里带上 sessionId，模型可据此保持同一会话的上下文一致。
    return this.uiResponseService.generateUIResponse(body.input, [], {
      sessionId: body.sessionId,
    });
  }

  /**
   * POST /api/ui-chat/action
   * 入参：{ sessionId, action: UIAction }，返回推进后的 AIUIResponse。
   *
   * 例：提交表单 → 返回 confirmation + steps；点击确认 → 流程进入下一阶段。
   */
  @Post('action')
  action(@Body() body: { sessionId: string; action: unknown }): AIUIResponse {
    // 客户端数据属于不可信输入，先过一遍 schema 再进入状态机：
    // 结构非法（缺字段、type 写错）会在此直接 400，而不是让脏数据污染会话状态。
    const parsed = uiActionSchema.safeParse(body.action);

    if (!parsed.success) {
      throw new BadRequestException(`非法的 UI 操作：${parsed.error.message}`);
    }

    return this.uiFlowService.handleAction(body.sessionId, parsed.data);
  }
}
