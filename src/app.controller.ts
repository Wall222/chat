import { Body, Controller, Get, Post } from '@nestjs/common';
import { AppService } from './app.service.js';
import { RequirementService } from './llm/requirement.service.js';

/**
 * 应用级控制器（无路由前缀，直接挂在根路径上）。
 * 这里承载「面向前端的业务接口」，与 LlmService 那一堆演示 LangChain
 * 调用方式的 /api/langchain/* 路由区分开：
 * 前者是产品能力，后者是教学用的能力展示。
 */
@Controller()
export class AppController {
  /**
   * @param appService 健康检查 / 共享包验证等基础能力
   * @param requirementService 需求结构化抽取能力（由 LlmModule 导出后注入到这里）
   */
  constructor(
    private readonly appService: AppService,
    private readonly requirementService: RequirementService,
  ) {}

  // 健康探针：为 Compose/监控提供稳定入口
  @Get('health')
  getHealth() {
    return this.appService.getHealth();
  }

  // 验证「共享包 + API 返回 + 前端消费」的最小闭环
  @Get('hello')
  getHello() {
    return this.appService.getHello();
  }

  /**
   * 需求结构化抽取接口（前端页面调用的就是这个）。
   *
   * 契约：请求体 { input: string }；响应体为 RequirementResult，
   * 形如 { requirements: [{ action, constraints, entities }] }。
   *
   * 控制器只负责「取参数 → 交给 service → 返回结果」，
   * 提示词组装、结构化输出约束等业务逻辑都封装在 RequirementService 里。
   */
  @Post('requirement/extract')
  async extractRequirement(@Body() body: { input: string }) {
    return this.requirementService.extract(body.input);
  }
}
