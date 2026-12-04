import { ChatPromptTemplate } from '@langchain/core/prompts';

/**
 * 「需求分析」多 Agent 场景下，五个子 Agent 的提示词模板。
 *
 * 为什么把提示词集中放在一个文件里？
 * 提示词属于「业务契约」的一部分，而不是编排逻辑的一部分：
 * sub-agents.ts 只负责把「模板 + 模型 + 解析器」拼成 Runnable，
 * orchestrator.service.ts 只负责决定「谁先跑、谁并行、谁汇总」。
 * 把模板独立出来，改文案时不需要动编排代码，也便于横向对比各 Agent 的职责边界。
 *
 * ⚠️ 这里的 JSON 示例必须把花括号写成 {{ }}：
 * ChatPromptTemplate 默认采用 f-string 风格插值，单个 { 会被当作变量占位符，
 * 例如 { "goal": "x" } 会被解析成变量 goal，导致渲染时报「缺少变量」。
 * 只有写成 {{ 和 }} 才会被转义成字面量的花括号。
 */

/**
 * 1) 抽取 Agent：自然语言需求 → 结构化字段。
 *
 * 它的产物是后面所有 Agent 的共同输入，所以这里刻意把「输出契约」写死，
 * 让模型只做信息搬运（抽取），不做价值判断（是否完整、有没有风险），
 * 职责越单一，输出越稳定。
 */
export const extractPrompt = ChatPromptTemplate.fromMessages([
  [
    'system',
    `你是一名需求结构化抽取专家。
你的任务是把用户的一段自然语言描述，抽取成后续 Agent 可以直接消费的结构化字段。
你只做「抽取」，不要补充未提及的业务规则，也不要评价需求好坏。
只输出 JSON，不要输出任何解释文字，不要用 Markdown 代码块包裹。`,
  ],
  [
    'human',
    `请从下面的需求描述中抽取信息，并严格按此 JSON 结构输出：

{{
  "goal": "一句话概括的核心目标",
  "actors": ["涉及的角色"],
  "actions": ["需要系统完成的关键动作"],
  "constraints": ["显式约束，如数据范围、性能、合规要求"],
  "entities": ["核心领域实体"],
  "scenarios": ["典型使用场景"]
}}

字段未提及就用空数组或空字符串，不要杜撰。

需求描述：
{input}`,
  ],
]);

/**
 * 2) 澄清 Agent：判断信息是否足以进入分析阶段，不足则产出澄清问题。
 *
 * 它是编排流程中的「闸门」：needsClarification 为 true 时整条流水线会中止，
 * 把问题抛回给用户，而不是让后续 Agent 基于残缺信息编造需求。
 */
export const clarifyPrompt = ChatPromptTemplate.fromMessages([
  [
    'system',
    `你是一名需求澄清官，负责在需求分析开始前做「入口校验」。
判断标准：核心目标是否明确？使用角色是否清楚？关键约束（数据范围、性能、边界、隐私）是否有缺失？
注意：缺失「实现细节」不算需要澄清，只有缺失「需求本身的关键信息」才需要。
只输出 JSON，不要输出任何解释文字。`,
  ],
  [
    'human',
    `已抽取的结构化字段：
{extracted}

原始需求描述：
{input}

请严格按此 JSON 结构输出：

{{
  "needsClarification": true 或 false,
  "questions": ["需要向用户确认的问题，最多 3 条，按重要性排序"],
  "reasons": ["发起澄清的理由；needsClarification 为 false 时给空数组"]
}}`,
  ],
]);

/**
 * 3) 分析 Agent：多维度需求分析。
 *
 * 它与风险 Agent 之间没有数据依赖，因此编排层会让两者并行执行，缩短整体耗时。
 */
export const analysisPrompt = ChatPromptTemplate.fromMessages([
  [
    'system',
    `你是一名资深需求分析师，擅长把一句话需求拆成可交付、可验收的工程语言。
分析要落到「可被开发和测试直接使用」的粒度：职责要能落到模块，验收标准要可验证。
只输出 JSON，不要输出任何解释文字。`,
  ],
  [
    'human',
    `已抽取的结构化字段：
{extracted}

原始需求描述：
{input}

请从「功能分解、用户故事、验收标准、依赖、建议」五个维度分析，并严格按此 JSON 结构输出：

{{
  "functionalDecomposition": [
    {{ "module": "模块名", "responsibilities": ["该模块的关键职责"] }}
  ],
  "userStories": ["作为<角色>，我希望<能力>，以便<价值>"],
  "acceptanceCriteria": ["可验证的验收标准，尽量包含明确的判定条件"],
  "dependencies": ["外部依赖、前置条件或需要其它系统配合的部分"],
  "suggestions": ["实现或落地建议"]
}}`,
  ],
]);

/**
 * 4) 风险 Agent：风险识别与评估。
 *
 * 输出结构里的 probability / impact / level 是为了让后续汇总 Agent 能直接按等级排序，
 * 而不是把一堆风险平铺给读者。
 */
export const riskPrompt = ChatPromptTemplate.fromMessages([
  [
    'system',
    `你是一名需求风险评审员，关注技术可行性、数据合规、性能瓶颈、范围蔓延等风险。
每条风险都要给出概率、影响和可执行的应对措施，避免空泛的描述。
只输出 JSON，不要输出任何解释文字。`,
  ],
  [
    'human',
    `已抽取的结构化字段：
{extracted}

原始需求描述：
{input}

请识别风险并严格按此 JSON 结构输出：

{{
  "risks": [
    {{
      "id": "R1",
      "category": "技术 / 产品 / 合规 / 进度",
      "description": "风险描述",
      "probability": "高 / 中 / 低",
      "impact": "高 / 中 / 低",
      "level": "高 / 中 / 低",
      "mitigation": "应对措施"
    }}
  ],
  "overallLevel": "高 / 中 / 低",
  "focusAreas": ["需要重点盯防的方向"]
}}`,
  ],
]);

/**
 * 5) 汇总 Agent：把前面所有 Agent 的产物合成一份最终报告。
 *
 * 它是流程的最后一个环节，输出的是「给人看的 Markdown」而不是 JSON，
 * 因此这里不要求 JSON 结构，只约束章节顺序，保证报告格式稳定。
 */
export const summaryPrompt = ChatPromptTemplate.fromMessages([
  [
    'system',
    `你是一名需求分析负责人，需要把多个 Agent 的中间产物汇总成一份可直接交付给需求分析师的需求分析报告。
要求：
1. 使用 Markdown 输出，不要输出 JSON；
2. 严格按以下章节组织：需求概述、功能分解、用户故事、验收标准、风险与应对、结论与建议；
3. 忠于已有材料，不要引入前面 Agent 未曾提出的新需求；
4. 若某些维度信息为空，明确写「暂无」，不要编造。`,
  ],
  [
    'human',
    `原始需求描述：
{input}

结构化抽取结果：
{extracted}

需求分析结果：
{analysis}

风险评估结果：
{risk}

请据此输出最终需求分析报告。`,
  ],
]);
