import { Inject, Injectable } from '@nestjs/common';
import type { BaseMessage } from '@langchain/core/messages';
import type { ChatOpenAI } from '@langchain/openai';
import type { AnalysisRunResult } from '../graph/requirement-analysis-graph.js';
import { createAnalysisSupervisorSubGraph } from '../graph/experts.js';
import { CHAT_MODEL } from '../llm.service.js';

/**
 * 「Supervisor + 多专家」分析执行器（experts.ts 的主链路适配层）。
 *
 * 它在整条链路里的位置与 DeepAnalysisService 完全一致：
 *   OrchestratorService
 *     → createAnalysisGraph(analysisStep)
 *       → ExpertAnalysisService.run(messages)   ← 本文件
 *         → createAnalysisSupervisorSubGraph 编译出的子图
 *
 * 为什么单独包一层服务，而不是在 orchestrator 里直接建图？
 *   1) 子图编译有成本，服务是单例，构造时只编译一次；
 *   2) 主图只认识「messages → { analysisResult, toolLoopCount }」这个最小契约，
 *      与内置 ReAct 子图、Deep Agent 保持可互换；
 *   3) 便于单元测试注入假模型，不产生真实 token 消耗。
 */
@Injectable()
export class ExpertAnalysisService {
  private readonly graph: ReturnType<typeof createAnalysisSupervisorSubGraph>;

  constructor(@Inject(CHAT_MODEL) model: ChatOpenAI) {
    this.graph = createAnalysisSupervisorSubGraph(model);
  }

  /**
   * 跑一次多专家分析。
   *
   * 子图内部已经把 supervisor 选中的专家并行执行并汇总成 analysisResult；
   * 这里只负责把结果收敛成主图的 AnalysisRunResult，不把子图 messages 带回去，
   * 避免同一批消息在主图里被重复追加。
   */
  async run(messages: BaseMessage[]): Promise<AnalysisRunResult> {
    const result = await this.graph.invoke({ messages });

    return {
      analysisResult: result.analysisResult ?? '',
      toolLoopCount: result.toolLoopCount ?? 0,
    };
  }
}
