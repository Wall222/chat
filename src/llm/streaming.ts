/**
 * 流式输出的最小契约。
 *
 * 为什么单独抽一个文件，而不是把回调塞进图的状态里？
 * 因为「已经输出了多少 token」是运行期的临时现象，不是业务流程数据：
 *   - 放进 State 会让 LangGraph 的 checkpoint / 子图合并都多背一份不断增长的字符串；
 *   - 用回调旁路传出后，图的状态仍然只保存最终结果，职责边界清晰。
 *
 * onReset 的存在是因为「最终回答」并非一次生成就固定：
 * summary 子图的 Critic 可能打回初版并触发 refine 重写。此时前端必须清空
 * 已经渲染的初版，否则用户会看到两份报告首尾相接。
 */
export interface AnalysisStreamSink {
  /** 收到一个增量文本片段。调用方负责按顺序拼接。 */
  onToken?(chunk: string): void;
  /** 最终回答被重新生成（例如 Critic 未通过触发 refine），调用方应清空已渲染内容。 */
  onReset?(): void;
}
