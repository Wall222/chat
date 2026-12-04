import {
  HumanMessage,
  SystemMessage,
  type BaseMessage,
} from '@langchain/core/messages';
import {
  Annotation,
  END,
  MessagesAnnotation,
  START,
  StateGraph,
} from '@langchain/langgraph';
import type { ChatOpenAI } from '@langchain/openai';
import { z } from 'zod';
import type { AnalysisStreamSink } from '../streaming.js';
import type { AgentPayload } from './requirement-analysis-graph.js';

/**
 * 「综合报告」Critic-Refine 子图。
 *
 * 为什么要把「写报告」做成一个带循环的子图？
 *   - 一次生成很难同时满足「章节完整 / 排期含依赖 / 冲突有方案 / 前后不矛盾」这些硬性要求；
 *   - 于是引入「生成 → 评审 → 不通过则修订 → 复审」的闭环（Actor-Critic 模式），
 *     由 reviewer 把关质量，而不是把所有约束都押在一条提示词上；
 *   - 循环被封在子图内部，主图依旧是一条线性链路，保持「局部复杂、整体清晰」。
 *
 * 子图结构（refine → critic 是一条回边，构成循环）：
 *
 *   START → actor ──→ critic ──(通过／达上限)──→ END
 *                        ↑                        │
 *                        └────────(未通过)────────┘
 *                                  refine
 *
 * 为什么循环不会失控？
 *   1) 硬上限：reviseCount 每修订一次 +1，达到 MAX_REVISIONS 后 shouldRefine 强制走 END；
 *   2) 软闸门：critic 的提示词里明确「不要过度严格，只检查核心要素」，
 *      避免评审方为追求完美而反复打回（这是 Critic-Refine 最容易翻车的点）。
 */

/** 修订次数硬上限：达到即强制收口，避免 Critic 过严导致无限循环。 */
export const MAX_REVISIONS = 2;

/**
 * 子图状态。
 *
 * 与主图共享的键（只有「主图与子图都定义」的键才会在主/子图之间传递）：
 *   messages      —— 复用 MessagesAnnotation（进入子图时已含本轮需求输入）；
 *   extracted     —— 抽取结果（actor 拼提示词时用）；
 *   analysisResult—— ReAct 分析子图产出的结论；
 *   risk          —— 风险评估结果；
 *   summary       —— 最终产物：综合报告（actor 写初版、refine 覆盖修订）；
 *   critique      —— 评审意见（覆盖型）：「空字符串」表示通过评审；
 *   reviseCount   —— 修订次数（覆盖型）：用于硬上限检查。
 * 因此这 7 个键在主图中也必须存在。
 *
 * ⚠️ 关于 default：
 * 在 @langchain/langgraph v1.4 里 `Annotation<T>({ default: () => x })`（只给 default、
 * 不给 reducer）运行时会被忽略。default 只在「带 reducer」时才生效，所以这里显式给出
 * 「后写覆盖前值」的 reducer + default。critique / reviseCount 都是「覆盖型」语义：
 * 我们只关心最新一次评审意见与当前修订次数，不需要保留历史版本。
 */
export const SummarySubgraphState = Annotation.Root({
  ...MessagesAnnotation.spec,
  extracted: Annotation<AgentPayload>(),
  analysisResult: Annotation<string>(),
  risk: Annotation<AgentPayload>(),
  summary: Annotation<string>(),
  critique: Annotation<string>({
    reducer: (_previous, next) => next,
    default: () => '',
  }),
  reviseCount: Annotation<number>({
    reducer: (_previous, next) => next,
    default: () => 0,
  }),
});

/** 子图状态值类型，供节点与路由函数复用。 */
type SummaryStateValue = typeof SummarySubgraphState.State;

/**
 * actorNode 的 System Prompt：把「报告长什么样」写成可核对的硬性清单，
 * 让生成方与评审方共享同一套验收标准（否则两者对「完整」的理解不一致）。
 */
const ACTOR_SYSTEM_PROMPT = `你是资深需求分析师。根据分析和风险评估生成综合报告。

**报告必需章节**：
1. 需求摘要：200-300 字概述
2. 功能分解：主要模块和子功能
3. 冲突分析：与现有需求的冲突点 + 解决方案
4. 技术复杂度：评估（低/中/高）+ 理由
5. 开发排期：各阶段时长 + 依赖项

**格式要求**：
- 使用 Markdown 标题（## 和 ###）
- 关键信息用粗体或列表
- 排期必须标明依赖关系
- 冲突分析必须包含解决方案，不能只描述问题`;

/**
 * criticNode 的 System Prompt。
 *
 * 关键在最后一句「不要过度严格」：Critic-Refine 的失败模式几乎都是「评审方无限挑刺」，
 * 因此这里把评审范围收敛到 4 条核心要素，并显式排除主观性评价（如「语言不够优美」），
 * 与 shouldRefine 的硬上限形成「软约束 + 硬兜底」双保险。
 */
const CRITIC_SYSTEM_PROMPT = `你是资深需求评审专家。按以下标准检查综合报告：

**评审标准**（必须全部满足）：
1. 章节完整性：必须包含"需求摘要"、"冲突分析"、"技术复杂度"、"开发排期"
2. 排期依赖项：排期章节必须标明各阶段的依赖关系（如"前端开发依赖后端 API 完成"）
3. 冲突解决方案：如果存在冲突，必须给出具体解决方案，不能只描述问题
4. 逻辑一致性：各章节之间不能有明显矛盾（如摘要说低复杂度，但技术分析提到大规模重构）

**输出要求**：
- 如果全部满足，返回 pass=true, critique=""
- 如果任一不满足，返回 pass=false，并给出最关键的 1-2 条修改意见
- 修改意见要具体，指出缺少什么或哪里矛盾
- 避免主观性评价（如"语言不够优美"）

**重要**：不要过度严格，只检查核心要素，否则会导致无限循环。`;

/**
 * refineNode 的 System Prompt。
 *
 * 明确「只改被指出的问题、其余保持不变」：既要防止模型把正确内容也一并重写（引入新错误），
 * 也保证「修订」相对「重新生成」是收敛的——这也是 Critic-Refine 能稳定收敛的前提。
 */
const REFINE_SYSTEM_PROMPT = `你是需求分析师。根据评审意见修订报告。

**修订原则**：
1. 只修改被指出的问题部分
2. 未被批评的章节保持不变
3. 补充缺失的章节或内容
4. 修正逻辑矛盾

**禁止行为**：
- 不要重新生成整个报告
- 不要删除正确的内容
- 不要改变原有的结构和风格`;

/**
 * criticNode 的结构化输出 schema。
 *
 * 用 withStructuredOutput 把它转成「函数签名」交给模型，模型回包后按同一份 schema 解析校验，
 * 我们拿到的是 { pass, critique, issues } 对象，而不是需要手工解析的纯文本。
 */
const critiqueSchema = z.object({
  pass: z.boolean().describe('是否通过评审'),
  critique: z.string().describe('不通过时的修改意见，通过时为空'),
  issues: z.array(z.string()).optional().describe('具体问题列表'),
});

/**
 * 构建并编译「综合报告」Critic-Refine 子图。
 *
 * @param model 共享的 ChatOpenAI 单例。
 * @param stream 可选的流式出口：actor / refine 生成报告时逐 token 上报；
 *               critic 是结构化评审、不对外输出。
 *
 * 之所以 model 用注入（而非在节点内部 createChatModel）：
 * 全项目遵循「模型只创建一次」；同时让单元/集成测试能替换为假模型。
 */
export function createSummarySubGraph(
  model: ChatOpenAI,
  stream?: AnalysisStreamSink,
) {
  // 最终输出出口。注意：actor / refine 的 token 不直接推给前端，
  // 而是先写入 draftBuffer；只有确认这一版是最终报告时才一次性 flush。
  // 这样 Critic 打回重写时，用户不会看到「初版 → 清空 → 重写版」的闪动与重复。
  const emitToken = stream?.onToken
    ? (chunk: string) => stream.onToken?.(chunk)
    : undefined;

  // 当前这版报告的完整草稿；每次 actor / refine 重新生成前清空。
  let draftBuffer = '';

  // 生成阶段只收集、不推送；没有流式出口时保持 undefined，generateText 会走 invoke。
  const collectToken = emitToken
    ? (chunk: string) => {
        draftBuffer += chunk;
      }
    : undefined;

  /** 确认草稿就是最终版本后，一次性推给前端。 */
  function flushDraft(): void {
    if (!emitToken || draftBuffer.length === 0) {
      return;
    }
    emitToken(draftBuffer);
    draftBuffer = '';
  }

  // actorNode：生成初版报告。把「原始需求 + 提取 + 分析 + 风险」四份输入拼成提示词。
  async function actorNode(state: SummaryStateValue) {
    // 新的一版开始：丢掉上一版可能残留的草稿。
    draftBuffer = '';

    const summary = await generateText(
      model,
      [
        new SystemMessage(ACTOR_SYSTEM_PROMPT),
        new HumanMessage(
          `原始需求：${requirementInput(state.messages)}

提取结果：${toJsonText(state.extracted)}

分析结果：${state.analysisResult ?? ''}

风险评估：${toJsonText(state.risk)}

请生成完整的综合报告。`,
        ),
      ],
      collectToken,
    );

    return { summary };
  }

  // criticNode：评审检查。用结构化输出拿到 pass / critique，把「是否通过」变成可编程的布尔值。
  async function criticNode(state: SummaryStateValue) {
    // 必须显式 method: 'functionCalling'：LangChain 默认按「模型名不以 gpt- 开头即支持
    // json_schema」的启发式判断，会对 deepseek 误发它不支持的
    // response_format: { type: 'json_schema' } 而返回 400（见项目经验）。
    const structured = model.withStructuredOutput(critiqueSchema, {
      method: 'functionCalling',
    });

    const result = await structured.invoke([
      new SystemMessage(CRITIC_SYSTEM_PROMPT),
      new HumanMessage(
        `待评审报告：

${state.summary ?? ''}

请按标准评审。`,
      ),
    ]);

    console.log(`[Critic] pass=${result.pass}, critique=${result.critique}`);

    // 通过时把 critique 归一化为空字符串——因为「空 critique」正是 shouldRefine 判定「通过」的信号。
    const finalCritique = result.pass ? '' : result.critique;

    // 这里与 shouldRefine 使用同一套判定，决定这一版是不是最终报告：
    //   - 评审通过（critique 为空）→ 最终版；
    //   - 达到修订上限 → 也强制收口，当前这版就是最终版；
    //   - 否则还要 refine，丢弃这版草稿，不让用户看到中间产物。
    const reachedLimit = state.reviseCount >= MAX_REVISIONS;
    if (finalCritique.trim() === '' || reachedLimit) {
      flushDraft();
    } else {
      draftBuffer = '';
    }

    return { critique: finalCritique };
  }

  // refineNode：根据评审意见修订报告，并让修订次数 +1。
  async function refineNode(state: SummaryStateValue) {
    // 修订会整篇重写报告。因为上一版从未推给前端（只在 draftBuffer 里），
    // 这里只需清空草稿，不需要通知前端清屏，也就不会出现「刷新后重复」。
    draftBuffer = '';

    const summary = await generateText(
      model,
      [
        new SystemMessage(REFINE_SYSTEM_PROMPT),
        new HumanMessage(
          `原报告：

${state.summary ?? ''}

评审意见：

${state.critique}

请根据评审意见修订报告，只改有问题的地方。`,
        ),
      ],
      collectToken,
    );

    console.log(`[Refine] reviseCount=${state.reviseCount + 1}`);

    return {
      summary,
      reviseCount: state.reviseCount + 1,
    };
  }

  return (
    new StateGraph(SummarySubgraphState)
      .addNode('actor', actorNode)
      .addNode('critic', criticNode)
      .addNode('refine', refineNode)
      // 开始 → 生成初版。
      .addEdge(START, 'actor')
      // 初版 → 评审。
      .addEdge('actor', 'critic')
      // 评审后分叉：通过／达上限 → 结束；未通过 → 修订。
      .addConditionalEdges('critic', shouldRefine, {
        [END]: END,
        refine: 'refine',
      })
      // 修订完 → 重新评审（回边，构成循环）。
      .addEdge('refine', 'critic')
      .compile()
  );
}

/**
 * critic 之后的路由（三档优先级）：
 *   1) 硬上限：reviseCount >= MAX_REVISIONS → END（防止无限循环）；
 *   2) 通过评审：critique 为空 → END；
 *   3) 需要修订：→ 'refine'。
 *
 * 为什么把「硬上限」放在最前？
 * 因为它是唯一不依赖评审结果的兜底闸门：即便 critic 一直不通过，也能保证流程一定终止。
 */
export function shouldRefine(state: SummaryStateValue): typeof END | 'refine' {
  if (state.reviseCount >= MAX_REVISIONS) {
    console.log('[Critic子图] 达到修订上限，强制终止');
    return END;
  }

  if (!state.critique || state.critique.trim() === '') {
    console.log('[Critic子图] 通过评审，完成');
    return END;
  }

  console.log('[Critic子图] 未通过评审，进入 refine');
  return 'refine';
}

/**
 * 生成文本：有流式回调时走 model.stream 逐块上报，否则保持原来的 invoke。
 *
 * 为什么不在有回调时也直接 invoke 再「假分块」？
 * 假分块只是把完整文本切片后快速写完，既没有首字延迟收益，也无法在中途失败时
 * 保留已生成内容。真流式则让用户在大模型思考时就看到输出，体验与成本都更好。
 *
 * 注意：只有传了 onToken 才走 stream。这样既让无流式需求的调用方（测试、脚本）
 * 继续使用最简单的 invoke，也兼容只实现了 invoke 的假模型。
 */
async function generateText(
  model: ChatOpenAI,
  messages: BaseMessage[],
  onToken?: (chunk: string) => void,
): Promise<string> {
  if (!onToken) {
    return messageText(await model.invoke(messages));
  }

  let text = '';
  const stream = await model.stream(messages);

  for await (const chunk of stream) {
    const delta = messageText(chunk);
    if (delta.length === 0) {
      continue;
    }

    text += delta;
    onToken(delta);
  }

  return text;
}

/**
 * 取「本轮输入文本」：从 messages 里找最近一条用户消息；找不到就退回最后一条。
 * 与主图同名的私有工具保持一致，保证子图拿到的输入与主图一致。
 */
function requirementInput(messages: BaseMessage[]): string {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.getType() === 'human') {
      return messageText(message);
    }
  }

  return messages.length > 0 ? messageText(messages[messages.length - 1]) : '';
}

/** 兼容 content 为字符串或多模态数组两种形态，统一转成可拼接的字符串。 */
function messageText(message: BaseMessage): string {
  return typeof message.content === 'string'
    ? message.content
    : JSON.stringify(message.content);
}

/** 把结构化产物转成提示词可读的文本（缩进便于模型识别层级）。 */
function toJsonText(payload: AgentPayload): string {
  return JSON.stringify(payload, null, 2);
}
