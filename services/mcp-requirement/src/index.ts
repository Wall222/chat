/**
 * 最小可用的 MCP Server：需求分析工具箱
 *
 * 暴露 4 个工具：
 *   1. analyze_completeness    —— 需求完整性自检（六维度关键词命中）
 *   2. estimate_complexity     —— 复杂度估算（复杂因子加权 + 规模/工期映射）
 *   3. check_conflicts         —— 与既有需求的重叠冲突检测
 *   4. generate_user_stories   —— 从需求文本抽取 User Story
 *
 * 另外暴露 2 个 resource（六维度清单、复杂因子表）与 1 个 prompt（需求评审工作流）：
 * resource 让客户端直接读取「判定标准」这类稳定知识，prompt 提供可复用的指令模板。
 *
 * 为什么用 stdio 而不是 HTTP？
 * MCP 的 stdio 传输把「标准输入/标准输出」当成一条双向的 JSON-RPC 通道：
 * 客户端（如 Claude Desktop / 各类 IDE 插件）启动本进程后，通过 stdin 发请求、从 stdout 读响应。
 * 因此有一条铁律：**stdout 只能写协议消息**，任何人类可读的日志都必须走 stderr，
 * 否则会被客户端当成非法协议帧而报错。本文件里所有日志都用 console.error 就是这个原因。
 *
 * 数据流向：
 *   客户端 --(stdin: JSON-RPC tools/call)--> StdioServerTransport --> McpServer 按 tool 名路由
 *        --> 对应纯函数（analyzeCompleteness / estimateComplexity / checkConflicts / generateUserStories）
 *        --> 返回 CallToolResult --> StdioServerTransport --(stdout: JSON-RPC result)--> 客户端
 *   （resources/read 与 prompts/get 走同一条通道：前者返回只读数据，后者返回消息模板，都没有副作用）
 *
 * 角色分工：
 *   - McpServer：协议层，负责握手、能力协商（tools/list、tools/call）与参数校验。
 *   - zod inputSchema：把「参数契约」声明出来，SDK 会据此生成 JSON Schema 暴露给客户端，
 *     并在调用前做一次运行时校验（校验失败会返回协议级错误，而不是进入我们的业务代码）。
 *   - 各业务函数：纯函数，不依赖任何 MCP 概念，方便单测与复用。
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

/* -------------------------------------------------------------------------- */
/* 一、六个维度的定义（供 analyze_completeness 使用）                           */
/* -------------------------------------------------------------------------- */

/**
 * 维度的稳定标识符。
 * 用「英文 key」而不是中文名作为对外输出的标识，是为了让下游程序（或另一个 Agent）能稳定地
 * 做判断，而不会被文案微调影响；中文名只用于展示与生成建议文案。
 */
type DimensionKey =
  | "userRole"
  | "functionalDescription"
  | "acceptanceCriteria"
  | "priority"
  | "nonFunctional"
  | "edgeCases";

interface Dimension {
  /** 机器可读标识，出现在 coveredDimensions / missingDimensions 中 */
  key: DimensionKey;
  /** 人类可读名称，用于生成建议文案 */
  label: string;
  /**
   * 命中关键词（全部预置为小写）。
   * 匹配采用最简单的「子串包含」策略：够快、够透明，也便于教学时观察命中原因。
   * 代价是会有误报（例如提到「优先级」但没给出具体值），对「完整性提醒」这个场景可以接受。
   */
  keywords: readonly string[];
  /** 缺失时给出的补充指引 */
  hint: string;
}

/**
 * 维度清单。顺序即输出顺序，也决定了打分权重（等权）。
 */
const DIMENSIONS: readonly Dimension[] = [
  {
    key: "userRole",
    label: "用户角色",
    keywords: [
      "用户",
      "角色",
      "管理员",
      "访客",
      "运营",
      "操作员",
      "使用者",
      "干系人",
      "谁",
      "user",
      "role",
      "persona",
      "actor",
    ],
    hint: "说明「谁」会使用该能力，例如：管理员、普通用户、访客。",
  },
  {
    key: "functionalDescription",
    label: "功能描述",
    keywords: [
      "功能",
      "支持",
      "可以",
      "能够",
      "实现",
      "提供",
      "允许",
      "能够",
      "feature",
      "function",
      "support",
      "shall",
    ],
    hint: "用动宾结构描述系统要提供的能力，例如：支持按标签筛选订单。",
  },
  {
    key: "acceptanceCriteria",
    label: "验收标准",
    keywords: [
      "验收",
      "标准",
      "预期",
      "应当",
      "必须",
      "成功条件",
      "通过条件",
      "acceptance",
      "criteria",
      "given",
      "when",
      "then",
      "expected",
    ],
    hint: "给出可判定的通过条件，建议用 Given/When/Then 或「应当…」句式，并尽量可量化。",
  },
  {
    key: "priority",
    label: "优先级",
    keywords: [
      "优先级",
      "优先",
      "p0",
      "p1",
      "p2",
      "高优",
      "中优",
      "低优",
      "重要",
      "紧急",
      "priority",
      "must have",
      "should have",
    ],
    hint: "标注需求优先级，例如：P0/Must、P1/Should，便于排期。",
  },
  {
    key: "nonFunctional",
    label: "非功能需求",
    keywords: [
      "性能",
      "响应时间",
      "并发",
      "吞吐",
      "安全",
      "可用性",
      "可靠",
      "兼容",
      "可扩展",
      "扩展性",
      "容量",
      "监控",
      "日志",
      "可用率",
      "qps",
      "tps",
      "sla",
      "performance",
      "security",
      "reliability",
      "scalab",
      "accessib",
    ],
    hint: "补充质量属性指标，例如：P95 响应时间 ≤ 200ms、并发 1000、可用率 99.9%。",
  },
  {
    key: "edgeCases",
    label: "边界条件",
    keywords: [
      "边界",
      "异常",
      "失败",
      "错误",
      "为空",
      "空值",
      "上限",
      "下限",
      "极值",
      "冲突",
      "超时",
      "非法",
      "重复",
      "越界",
      "降级",
      "重试",
      "edge case",
      "error",
      "exception",
      "invalid",
      "empty",
      "null",
      "overflow",
      "timeout",
      "fallback",
      "retry",
    ],
    hint: "枚举异常与边界场景，例如：输入为空、超长文本、并发冲突、网络失败时的兜底。",
  },
];

/** 维度总数，用于把命中数线性映射到 0-100 分。 */
const TOTAL_DIMENSIONS = DIMENSIONS.length;

/* -------------------------------------------------------------------------- */
/* 二、analyze_completeness：需求完整性分析（纯函数）                           */
/* -------------------------------------------------------------------------- */

/** 工具的返回结构，和 tool 描述里承诺的字段一一对应。 */
interface CompletenessResult {
  /** 0-100 的整数，命中维度数 / 总维度数 * 100（四舍五入） */
  completenessScore: number;
  /** 已覆盖的维度 key 列表 */
  coveredDimensions: DimensionKey[];
  /** 缺失的维度 key 列表 */
  missingDimensions: DimensionKey[];
  /** 给需求作者的自然语言改进建议 */
  suggestion: string;
}

/**
 * 需求文本完整性分析。
 *
 * 设计取舍：这里刻意用「关键词命中」而不是调用大模型来判定。
 * 原因有三：1) 零依赖、零延迟、零成本，适合嵌在工具调用链路里；2) 结果完全可复现，
 * 方便写单测和调试；3) 只是「提醒清单」而非最终裁决，误报/漏报由 LLM 侧再兜一层即可。
 */
function analyzeCompleteness(requirementText: string): CompletenessResult {
  // 统一转小写后做子串匹配：中文不受影响，英文关键词可以大小写不敏感。
  const normalized = requirementText.toLowerCase();

  const coveredDimensions: DimensionKey[] = [];
  const missingDimensions: DimensionKey[] = [];
  const missingHints: string[] = [];

  for (const dimension of DIMENSIONS) {
    // some() 短路：只要命中任意一个关键词，就认为该维度已覆盖。
    const hit = dimension.keywords.some((keyword) =>
      normalized.includes(keyword),
    );

    if (hit) {
      coveredDimensions.push(dimension.key);
    } else {
      missingDimensions.push(dimension.key);
      missingHints.push(`- ${dimension.label}：${dimension.hint}`);
    }
  }

  // 等权打分：每覆盖一个维度得 100/6 ≈ 16.67 分。
  const completenessScore = Math.round(
    (coveredDimensions.length / TOTAL_DIMENSIONS) * 100,
  );

  const suggestion =
    missingHints.length === 0
      ? "六个维度均已覆盖，需求描述较为完整。建议再复核验收标准是否可量化、边界条件是否可枚举。"
      : `建议补充以下 ${missingHints.length} 个维度：\n${missingHints.join("\n")}`;

  return {
    completenessScore,
    coveredDimensions,
    missingDimensions,
    suggestion,
  };
}

/* -------------------------------------------------------------------------- */
/* 三、estimate_complexity：复杂度估算（纯函数）                                */
/* -------------------------------------------------------------------------- */

/**
 * 一个「复杂因子」= 一类会显著拉高工作量的技术要素。
 *
 * weight 是相对权重，可理解为「出现该要素时大约折算多少分」。
 * 为什么权重不同：权限、实时、AI、支付这几类看着只有一句话，实际会牵出联调、数据一致性、
 * 灰度回滚等隐性工作，所以给到 4；而拖拽/图表这类纯前端交互相对局部，只给 1。
 */
interface ComplexityFactor {
  key: string;
  label: string;
  weight: number;
  /**
   * 用「非全局」正则：不要加 g 标志。
   * 因为 g 正则的 lastIndex 会在多次 test/match 之间残留状态，同一份配置在不同调用里会得到不同结果。
   */
  patterns: readonly RegExp[];
}

const COMPLEXITY_FACTORS: readonly ComplexityFactor[] = [
  {
    key: "integration",
    label: "外部系统集成",
    weight: 3,
    patterns: [
      /集成/,
      /对接/,
      /接入/,
      /第三方/,
      /外部系统/,
      /回调/,
      /webhook/i,
      /\bsdk\b/i,
      /openapi/i,
    ],
  },
  {
    key: "auth",
    label: "权限与鉴权",
    weight: 2,
    patterns: [
      /权限/,
      /鉴权/,
      /认证/,
      /授权/,
      /角色/,
      /\brbac\b/i,
      /\bsso\b/i,
      /\boauth\b/i,
      /单点登录/,
      /登录/,
    ],
  },
  {
    key: "realtime",
    label: "实时与长连接",
    weight: 3,
    patterns: [
      /实时/,
      /推送/,
      /websocket/i,
      /长连接/,
      /流式/,
      /\bsse\b/i,
      /轮询/,
      /消息队列/,
      /kafka/i,
      /mqtt/i,
    ],
  },
  {
    key: "ai",
    label: "AI 与算法能力",
    weight: 4,
    patterns: [
      /\bai\b/i,
      /大模型/,
      /\bllm\b/i,
      /智能/,
      /算法/,
      /推荐/,
      /向量/,
      /\brag\b/i,
      /embedding/i,
      /机器学习/,
      /识别/,
      /自然语言/,
    ],
  },
  {
    key: "security",
    label: "安全与合规",
    weight: 3,
    patterns: [
      /安全/,
      /加密/,
      /脱敏/,
      /合规/,
      /审计/,
      /风控/,
      /隐私/,
      /\bgdpr\b/i,
      /等保/,
      /防篡改/,
    ],
  },
  {
    key: "data",
    label: "数据处理与迁移",
    weight: 2,
    patterns: [
      /数据迁移/,
      /迁移/,
      /分库/,
      /分表/,
      /归档/,
      /大数据/,
      /\betl\b/i,
      /数据同步/,
      /历史数据/,
    ],
  },
  {
    key: "performance",
    label: "性能与容量",
    weight: 2,
    patterns: [
      /性能/,
      /响应时间/,
      /延迟/,
      /吞吐/,
      /\bqps\b/i,
      /\btps\b/i,
      /毫秒/,
      /高并发/,
      /压测/,
      /扩容/,
    ],
  },
  {
    key: "workflow",
    label: "流程与审批",
    weight: 3,
    patterns: [
      /审批/,
      /工作流/,
      /流程编排/,
      /状态机/,
      /多步骤/,
      /流转/,
      /工单/,
    ],
  },
  {
    key: "payment",
    label: "支付与资金",
    weight: 4,
    patterns: [/支付/, /交易/, /退款/, /结算/, /对账/, /资金/, /账单/, /发票/],
  },
  {
    key: "richUi",
    label: "复杂前端交互",
    weight: 1,
    patterns: [
      /拖拽/,
      /可视化/,
      /图表/,
      /富文本/,
      /画布/,
      /\bcanvas\b/i,
      /动画/,
      /编辑器/,
      /地图/,
    ],
  },
];

/** 规模档位：只由 complexityScore 决定，天数再在档位区间内插值，避免「档位与天数互相矛盾」。 */
type SizeLabel = "S" | "M" | "L" | "XL";

interface SizeBand {
  size: SizeLabel;
  /** 该档位的分数下界（含） */
  minScore: number;
  /** 该档位的分数上界（含）；XL 的 17 只是插值用的名义上界，分数更高会夹到区间顶端 */
  maxScore: number;
  /** 该档位的工期下界（人日） */
  minDays: number;
  /** 该档位的工期上界（人日） */
  maxDays: number;
}

/** 区间必须按 minScore 升序排列：下面的 find 依赖「第一个分数不超上界的档位」这个语义。 */
const SIZE_BANDS: readonly SizeBand[] = [
  { size: "S", minScore: 0, maxScore: 2, minDays: 1, maxDays: 3 },
  { size: "M", minScore: 3, maxScore: 6, minDays: 4, maxDays: 8 },
  { size: "L", minScore: 7, maxScore: 11, minDays: 9, maxDays: 20 },
  { size: "XL", minScore: 12, maxScore: 17, minDays: 21, maxDays: 60 },
];

interface ComplexityFactorHit {
  key: string;
  label: string;
  weight: number;
  /** 命中的原文片段，用于让人核对「为什么判成复杂」，最多 3 条 */
  evidence: string[];
}

interface EstimateComplexityResult {
  size: SizeLabel;
  estimatedDays: number;
  /** 命中因子权重之和，越大越复杂 */
  complexityScore: number;
  factors: ComplexityFactorHit[];
}

/**
 * 复杂度估算。
 *
 * techStack 是可选的第二份扫描文本：技术栈本身也隐含复杂度，
 * 例如技术栈里写了 "WebSocket" 就等于声明了实时能力，写了 "Kafka" 就等于声明了消息队列。
 */
function estimateComplexity(
  requirementText: string,
  techStack?: string,
): EstimateComplexityResult {
  const texts = techStack ? [requirementText, techStack] : [requirementText];

  const factors: ComplexityFactorHit[] = [];
  let complexityScore = 0;

  for (const factor of COMPLEXITY_FACTORS) {
    const evidence: string[] = [];

    for (const pattern of factor.patterns) {
      // match() 返回首个命中（含命中文本），比 test() 更适合用来收集 evidence。
      for (const text of texts) {
        const matched = text.match(pattern);
        if (matched) evidence.push(matched[0].toLowerCase());
      }
      // 同一个因子最多留 3 条证据，避免输出被同类命中刷屏。
      if (evidence.length >= 3) break;
    }

    if (evidence.length === 0) continue;

    factors.push({
      key: factor.key,
      label: factor.label,
      weight: factor.weight,
      evidence: [...new Set(evidence)].slice(0, 3),
    });
    // 一个因子只计一次权重：命中 5 个「集成」相关词不代表复杂度翻 5 倍。
    complexityScore += factor.weight;
  }

  // 找第一个「分数不超过其上界」的档位；分数超过最大档上界时兜底取最后一档（XL）。
  const band =
    SIZE_BANDS.find((item) => complexityScore <= item.maxScore) ??
    SIZE_BANDS[SIZE_BANDS.length - 1]!;

  // 在档位区间内按分数位置做线性插值：0 分→下界，满档→上界。
  const rawRatio =
    (complexityScore - band.minScore) /
    Math.max(1, band.maxScore - band.minScore);
  const ratio = Math.min(1, Math.max(0, rawRatio));
  const estimatedDays = Math.round(
    band.minDays + ratio * (band.maxDays - band.minDays),
  );

  return { size: band.size, estimatedDays, complexityScore, factors };
}

/* -------------------------------------------------------------------------- */
/* 四、check_conflicts：与既有需求的重叠检测（纯函数）                          */
/* -------------------------------------------------------------------------- */

/**
 * 领域词表。
 *
 * 为什么不用「中文 n-gram 切词」：中文没有空格分隔，按字符 n-gram 切会把
 * 「订单列表」和「订单详情」算成大量重叠，几乎任意两条需求都会被判为冲突。
 * 所以这里改为「词典命中」：只有业务名词命中才算关键词。
 * 同样刻意不放「用户 / 系统 / 功能」这类通用词——它们几乎出现在每条需求里，只会制造噪声。
 */
const DOMAIN_KEYWORDS: readonly string[] = [
  "订单",
  "商品",
  "库存",
  "购物车",
  "优惠券",
  "促销",
  "会员",
  "积分",
  "客户",
  "商机",
  "支付",
  "退款",
  "结算",
  "对账",
  "发票",
  "账单",
  "预算",
  "费用",
  "报销",
  "合同",
  "权限",
  "鉴权",
  "登录",
  "注册",
  "验证码",
  "密码",
  "加密",
  "脱敏",
  "审计",
  "日志",
  "审批",
  "流程",
  "工单",
  "任务",
  "日程",
  "会议",
  "通知",
  "消息",
  "邮件",
  "短信",
  "推送",
  "评论",
  "点赞",
  "收藏",
  "分享",
  "关注",
  "搜索",
  "筛选",
  "排序",
  "分页",
  "导出",
  "导入",
  "上传",
  "下载",
  "附件",
  "报表",
  "统计",
  "图表",
  "看板",
  "监控",
  "告警",
  "配置",
  "备份",
  "缓存",
  "队列",
  "接口",
  "标签",
  "分类",
  "地址",
  "物流",
  "配送",
  "评价",
  "客服",
  "会话",
  "聊天",
  "文件",
  "版本",
  "草稿",
  "发布",
  "审核",
];

/** 英文停用词：抽取英文 token 时过滤掉无业务含义的连接词与助动词。 */
const EN_STOPWORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "that",
  "this",
  "from",
  "into",
  "when",
  "then",
  "than",
  "should",
  "must",
  "can",
  "could",
  "would",
  "will",
  "shall",
  "are",
  "was",
  "were",
  "has",
  "have",
  "had",
  "not",
  "but",
  "all",
  "any",
  "each",
  "user",
  "users",
]);

/** 重叠关键词数量达到该阈值即判定为冲突。 */
const CONFLICT_THRESHOLD = 3;

/**
 * 抽取关键词，返回一个 Set（天然去重）。
 * 两条来源：
 *   1) 英文/数字 token：正则直取，配合停用词过滤；
 *   2) 中文：走 DOMAIN_KEYWORDS 词典命中。
 */
function extractKeywords(text: string): Set<string> {
  const normalized = text.toLowerCase();
  const keywords = new Set<string>();

  for (const token of normalized.match(/[a-z][a-z0-9_-]{2,}/g) ?? []) {
    if (!EN_STOPWORDS.has(token)) keywords.add(token);
  }

  for (const keyword of DOMAIN_KEYWORDS) {
    if (normalized.includes(keyword)) keywords.add(keyword);
  }

  return keywords;
}

/** 入参中单条既有需求的形状；用 zod schema 推导类型，避免手写 interface 与校验规则不同步。 */
const existingRequirementSchema = z.object({
  id: z.string().describe("需求唯一标识，如 REQ-2026-001"),
  title: z.string().describe("需求标题"),
  description: z.string().describe("需求描述"),
});

type ExistingRequirement = z.infer<typeof existingRequirementSchema>;

interface ConflictItem {
  id: string;
  title: string;
  /** 与新需求共享的关键词 */
  overlapKeywords: string[];
  /** 共享关键词数量，也就是「重叠度」；>= CONFLICT_THRESHOLD 才会进入本列表 */
  overlapCount: number;
}

interface CheckConflictsResult {
  hasConflicts: boolean;
  conflictCount: number;
  conflicts: ConflictItem[];
  suggestion: string;
}

/**
 * 冲突检测。
 *
 * 判据：新需求与某条既有需求「共享 >= 3 个领域关键词」即视为潜在冲突。
 * 注意这是召回优先的启发式规则：它只提示「可能重复/可能互斥」，最终判断仍需人来做，
 * 所以 suggestion 里给的是「怎么处理」，而不是直接下结论。
 */
function checkConflicts(
  newRequirement: string,
  existingRequirements: ExistingRequirement[],
): CheckConflictsResult {
  const newKeywords = extractKeywords(newRequirement);

  const conflicts: ConflictItem[] = [];

  for (const existing of existingRequirements) {
    // title 也参与抽取：标题往往比描述更精炼，包含核心业务名词。
    const existingKeywords = extractKeywords(
      `${existing.title} ${existing.description}`,
    );
    const overlapKeywords = [...newKeywords].filter((keyword) =>
      existingKeywords.has(keyword),
    );

    if (overlapKeywords.length >= CONFLICT_THRESHOLD) {
      conflicts.push({
        id: existing.id,
        title: existing.title,
        overlapKeywords,
        overlapCount: overlapKeywords.length,
      });
    }
  }

  // 重叠度高的排前面，方便评审时先看最可能重复的那几条。
  conflicts.sort((a, b) => b.overlapCount - a.overlapCount);

  const suggestion =
    conflicts.length === 0
      ? "未检测到明显重叠（与每条既有需求共享的关键词均少于 3 个）。仍建议人工复核业务规则是否存在互斥约束。"
      : `检测到 ${conflicts.length} 条需求与本次新增需求高度重叠（共享关键词 >= ${CONFLICT_THRESHOLD}）：` +
        `${conflicts.map((item) => item.id).join("、")}。` +
        "建议先确认是「扩展同一需求」还是「新增独立需求」：若属前者，请把差异并入既有需求并更新验收标准；" +
        "若属后者，请在标题与描述中显式写出差异点，避免重复开发与验收口径冲突。";

  return {
    hasConflicts: conflicts.length > 0,
    conflictCount: conflicts.length,
    conflicts,
    suggestion,
  };
}

/* -------------------------------------------------------------------------- */
/* 五、generate_user_stories：用户故事生成（纯函数）                            */
/* -------------------------------------------------------------------------- */

/** User Story 的标准三段式：作为<角色>，我希望<功能>，以便<价值>。 */
interface UserStory {
  id: string;
  story: string;
  acceptanceCriteria: string[];
  /** P0/P1/P2/P3 */
  priority: string;
}

/**
 * 角色正则。
 * 第一条处理显式写法「作为管理员」；第二条做兜底：在句子里找已有的角色名词。
 * 两条都只捕获「角色词本身」，不做前缀扩展（否则「后台管理员」这种会连修饰语一起吞掉）。
 * 注意顺序：长词在前，避免「运营人员」被「运营」截断。
 */
const ROLE_PATTERNS: readonly RegExp[] = [
  /作为\s*([^，,。；;、！!？?\s]{1,12})/,
  /(管理员|运营人员|审核员|客服人员|开发者|产品经理|客服|运营|访客|游客|员工|主管|客户|买家|卖家|商家|用户)/,
];

/**
 * 动作正则：捕获动词短语到下一个标点为止。
 * 「能够|可以|支持|允许」放在「可|能」前面，保证在「可以实现筛选」这类文本里优先命中更长的引导词。
 */
const ACTION_PATTERNS: readonly RegExp[] = [
  /(?:能够|可以|支持|允许|可|能)([^，,。；;！!？?]{2,40})/,
  /我希望([^，,。；;！!？?]{2,40})/,
];

/** 价值从句：能从原文里抽到「以便 XX」就用原文，抽不到再用兜底文案。 */
const BENEFIT_PATTERN =
  /(?:以便|从而|使得|为了|目的是)([^，,。；;！!？?]{2,40})/;

/** 判定「这是验收句」的标志词；验收句不参与生成故事，而是作为故事下的验收标准候选。 */
const CRITERIA_PATTERN = /验收|应当|必须|预期|不得|成功条件|通过条件|不允许/;

/** 优先级识别规则，按「从高到低」排列，取第一个命中。 */
const PRIORITY_RULES: ReadonlyArray<{ priority: string; pattern: RegExp }> = [
  { priority: "P0", pattern: /\bp0\b|最高优先|紧急|must\s*have/i },
  { priority: "P1", pattern: /\bp1\b|高优|重要|should\s*have/i },
  { priority: "P2", pattern: /\bp2\b|中优|一般优先/i },
  { priority: "P3", pattern: /\bp3\b|低优|可选|nice\s*to\s*have/i },
];

/** 需求未标注优先级时的中性默认值，避免输出空的 priority 字段。 */
const DEFAULT_PRIORITY = "P2";

/** 原文没写价值从句时的兜底价值说明。 */
const DEFAULT_BENEFIT = "顺利完成该业务目标";

/** 原文没有可复用的验收句时，给出一个通用的异常路径验收标准。 */
const FALLBACK_CRITERIA = "当输入为空或非法时，应给出明确提示，且不产生脏数据";

/**
 * 切句。
 * 第一步按句末标点切开；第二步只在「逗号后紧跟动作/角色引导词」时再切一刀，
 * 这样 `管理员可以导出订单，支持按时间筛选` 会拆成两条故事，
 * 而 `支持筛选，并支持导出` 这种并列从句不会被误拆。
 */
function splitSentences(text: string): string[] {
  return text
    .split(/[。；;！!？?\n]+/)
    .flatMap((sentence) =>
      sentence.split(
        /[，,](?=(?:并)?(?:能够|可以|支持|允许|作为|应当|必须|需要))/,
      ),
    )
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence.length >= 4);
}

/** 判断两段文本是否共享任意一个中文/英文二元组（bigram），用于把验收句挂到语义相近的故事上。 */
function sharesBigram(left: string, right: string): boolean {
  for (let index = 0; index + 2 <= left.length; index += 1) {
    if (right.includes(left.slice(index, index + 2))) return true;
  }
  return false;
}

/** 依次尝试多个正则，返回第一个成功捕获的分组 1。 */
function extractFirstMatch(
  text: string,
  patterns: readonly RegExp[],
): string | undefined {
  for (const pattern of patterns) {
    const matched = text.match(pattern);
    if (matched?.[1]) return matched[1].trim();
  }
  return undefined;
}

/** 识别优先级；句子级没标就往上层（整段需求）找。 */
function detectPriority(text: string): string | undefined {
  return PRIORITY_RULES.find((rule) => rule.pattern.test(text))?.priority;
}

/**
 * 生成 User Story。
 *
 * 抽不到「动作」的句子直接跳过——这是过滤验收句/背景句的主要手段：
 * 「验收标准：导出文件应包含全部字段」有角色词但没有动作引导词，所以不会变成一条故事。
 */
function generateUserStories(
  requirementText: string,
  maxStories: number,
): UserStory[] {
  const sentences = splitSentences(requirementText);
  // 验收句池：先收集起来，后面按关键词相似度分给各条故事。
  const criteriaPool = sentences.filter((sentence) =>
    CRITERIA_PATTERN.test(sentence),
  );
  const globalPriority = detectPriority(requirementText) ?? DEFAULT_PRIORITY;

  const stories: UserStory[] = [];
  const seenActions = new Set<string>();

  for (const sentence of sentences) {
    if (stories.length >= maxStories) break;

    const action = extractFirstMatch(sentence, ACTION_PATTERNS);
    if (!action) continue;

    // 去掉动作尾部残留的标点与空白，避免生成「我希望导出订单列表，，」这类文本。
    const normalizedAction = action
      .replace(/\s+/g, "")
      .replace(/[，,。；;、！!？?]+$/, "");
    if (normalizedAction.length < 2) continue;
    // 同一动作只生成一条故事，防止原文重复表述导致故事重复。
    if (seenActions.has(normalizedAction)) continue;
    seenActions.add(normalizedAction);

    const role = extractFirstMatch(sentence, ROLE_PATTERNS) ?? "用户";
    const benefit =
      extractFirstMatch(sentence, [BENEFIT_PATTERN]) ?? DEFAULT_BENEFIT;

    const matchedCriteria = criteriaPool
      .filter((criteria) => sharesBigram(normalizedAction, criteria))
      .slice(0, 2);

    stories.push({
      id: `US-${stories.length + 1}`,
      story: `作为${role}，我希望${normalizedAction}，以便${benefit}。`,
      // 第一条永远是动作本身对应的正向验收标准；再挂 1-2 条从原文抽到的验收句（抽不到就用兜底）。
      acceptanceCriteria: [
        `应当能够${normalizedAction}`,
        ...(matchedCriteria.length > 0 ? matchedCriteria : [FALLBACK_CRITERIA]),
      ].slice(0, 3),
      priority: detectPriority(sentence) ?? globalPriority,
    });
  }

  return stories;
}

/* -------------------------------------------------------------------------- */
/* 六、MCP Server 装配                                                         */
/* -------------------------------------------------------------------------- */

const server = new McpServer({
  // name/version 会在 initialize 握手时返回给客户端，用于标识服务。
  name: "mcp-requirement",
  version: "0.0.1",
});

/**
 * 注册工具 1：analyze_completeness。
 *
 * registerTool 的第二个参数是工具元数据：
 *   - title/description：给模型看的，模型据此决定「什么时候该调用这个工具」，所以要把
 *     六个维度的含义写清楚，否则模型可能在不需要时也调用它。
 *   - inputSchema：zod 的「裸对象」写法（ZodRawShape），SDK 会把它转成 JSON Schema。
 * 第三个参数是 handler，返回值必须是 CallToolResult（content 数组）。
 */
server.registerTool(
  "analyze_completeness",
  {
    title: "需求完整性分析",
    description:
      "检查一段需求文本是否覆盖了六个维度：userRole(用户角色)、functionalDescription(功能描述)、" +
      "acceptanceCriteria(验收标准)、priority(优先级)、nonFunctional(非功能需求)、edgeCases(边界条件)。" +
      "返回 0-100 的 completenessScore、已覆盖维度(coveredDimensions)、缺失维度(missingDimensions) " +
      "以及改进建议(suggestion)。适用于需求评审前的自检。",
    inputSchema: {
      requirementText: z
        .string()
        .min(1, "需求文本不能为空")
        .describe("待分析的需求文本，自然语言，中英文均可"),
    },
  },
  // handler 的入参类型由 inputSchema 自动推导，此处 requirementText 已被推断为 string。
  async ({ requirementText }) => {
    const result = analyzeCompleteness(requirementText);

    // 日志走 stderr，避免污染 stdout 上的 JSON-RPC 协议流。
    console.error(
      `[analyze_completeness] score=${result.completenessScore} missing=${result.missingDimensions.join(",") || "none"}`,
    );

    return {
      // MCP 的 content 是「内容块数组」，纯文本结果用 text 块承载。
      // 这里把结构体序列化成 JSON 字符串，让调用方（通常是 LLM）能读到全部字段。
      content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
    };
  },
);

/**
 * 注册工具 2：estimate_complexity。
 */
server.registerTool(
  "estimate_complexity",
  {
    title: "需求复杂度估算",
    description:
      "用复杂因子正则匹配需求文本，加权计分后给出规模(size: S/M/L/XL)、估算人日(estimatedDays)、" +
      "复杂度分数(complexityScore)与命中因子明细(factors)。" +
      "识别的因子包括：外部系统集成、权限与鉴权、实时与长连接、AI 与算法、安全与合规、" +
      "数据处理与迁移、性能与容量、流程与审批、支付与资金、复杂前端交互。" +
      "结论是「量级参考」而非承诺工期，仅用于排期前的快速灰度判断。",
    inputSchema: {
      requirementText: z
        .string()
        .min(1, "需求文本不能为空")
        .describe("待估算的需求文本"),
      techStack: z
        .string()
        .optional()
        .describe(
          '可选：涉及的技术栈，逗号分隔，如 "NestJS, PostgreSQL, WebSocket"。技术栈本身也隐含复杂度',
        ),
    },
  },
  async ({ requirementText, techStack }) => {
    const result = estimateComplexity(requirementText, techStack);

    console.error(
      `[estimate_complexity] size=${result.size} days=${result.estimatedDays} score=${result.complexityScore}`,
    );

    return {
      content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
    };
  },
);

/**
 * 注册工具 3：check_conflicts。
 */
server.registerTool(
  "check_conflicts",
  {
    title: "需求冲突检测",
    description:
      "把新增需求与既有需求列表做关键词重叠度比对，共享领域关键词 >= 3 个即判定为潜在冲突。" +
      "返回 hasConflicts、conflictCount、conflicts(含 id/title/overlapKeywords/overlapCount) 与处理建议(suggestion)。" +
      "用于需求评审前发现重复需求或口径互斥。注意：判定基于词典命中，属召回优先的启发式规则，最终需人工确认。",
    inputSchema: {
      newRequirement: z
        .string()
        .min(1, "新增需求文本不能为空")
        .describe("本次新增的需求文本"),
      existingRequirements: z
        .array(existingRequirementSchema)
        .describe("已存在的需求列表；传空数组表示当前没有历史需求可比对"),
    },
  },
  async ({ newRequirement, existingRequirements }) => {
    const result = checkConflicts(newRequirement, existingRequirements);

    console.error(
      `[check_conflicts] hasConflicts=${result.hasConflicts} count=${result.conflictCount}`,
    );

    return {
      content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
    };
  },
);

/**
 * 注册工具 4：generate_user_stories。
 */
server.registerTool(
  "generate_user_stories",
  {
    title: "生成用户故事",
    description:
      "从需求文本中抽取角色（作为 XX）与动作（能够 XX），生成标准三段式 User Story：" +
      "「作为<角色>，我希望<功能>，以便<价值>」。每条故事附带 acceptanceCriteria 与 priority(P0-P3)。" +
      "识别不到角色时默认「用户」，识别不到优先级时默认 P2；抽不到动作的句子会被跳过（通常是验收句或背景说明）。",
    inputSchema: {
      requirementText: z
        .string()
        .min(1, "需求文本不能为空")
        .describe("待拆解的需求文本"),
      // .default(3)：字段可省略，省略时 zod 会填 3，SDK 生成的 JSON Schema 里也会带上 default。
      maxStories: z
        .number()
        .int()
        .min(1, "至少生成 1 条故事")
        .max(10, "最多生成 10 条故事")
        .default(3)
        .describe("最多生成多少条用户故事，默认 3"),
    },
  },
  async ({ requirementText, maxStories }) => {
    const stories = generateUserStories(requirementText, maxStories);

    console.error(
      `[generate_user_stories] count=${stories.length} max=${maxStories}`,
    );

    return {
      content: [{ type: "text", text: JSON.stringify({ stories }, null, 2) }],
    };
  },
);

/* ---- 资源（Resource）：只读参考数据 -------------------------------------------------- */

/**
 * Resource 与 Tool 的能力划分（理解 MCP 的关键一步）：
 *   - Tool 是「让模型做一件事」：有参数、可能有副作用，由模型自己决定何时调用；
 *   - Resource 是「让客户端读一份数据」：只读、无副作用、无参数，由用户/客户端决定是否把它
 *     注入上下文。
 * 所以「六维度清单」「复杂因子表」这类稳定知识更适合做成资源：客户端读一次就能缓存复用，
 * 不必每次都调用工具去问「你的判定标准是什么」。
 *
 * URI 用了自定义 scheme（requirement://）。MCP 不限制 scheme，只要求是合法 URI；
 * 客户端会把它原样回传，静态资源的 read 回调直接忽略路径即可。
 */
const DIMENSIONS_RESOURCE_URI = "requirement://dimensions";
const COMPLEXITY_FACTORS_RESOURCE_URI = "requirement://complexity-factors";

/** 把结构化数据包成 MCP 的 ReadResourceResult（text 内容 + application/json）。 */
function toJsonResource(uri: URL, payload: unknown) {
  return {
    contents: [
      {
        uri: uri.href,
        mimeType: "application/json",
        text: JSON.stringify(payload, null, 2),
      },
    ],
  };
}

server.registerResource(
  "requirement-dimensions",
  DIMENSIONS_RESOURCE_URI,
  {
    title: "需求完整性六维度清单",
    description:
      "analyze_completeness 使用的六个维度、判定关键词与补充指引，可直接当作需求模板参考。",
    mimeType: "application/json",
  },
  // DIMENSIONS 本身就是对外要暴露的形状（key/label/keywords/hint），无需再转换。
  async (uri) => toJsonResource(uri, DIMENSIONS),
);

server.registerResource(
  "requirement-complexity-factors",
  COMPLEXITY_FACTORS_RESOURCE_URI,
  {
    title: "复杂度因子表与规模档位",
    description:
      "estimate_complexity 使用的复杂因子、权重、正则规则源码，以及 S/M/L/XL 的分数与工期区间。",
    mimeType: "application/json",
  },
  async (uri) =>
    toJsonResource(uri, {
      // RegExp 直接 JSON.stringify 会变成 {}，所以必须显式取 pattern.source 转成字符串。
      factors: COMPLEXITY_FACTORS.map(({ key, label, weight, patterns }) => ({
        key,
        label,
        weight,
        patterns: patterns.map((pattern) => pattern.source),
      })),
      sizeBands: SIZE_BANDS,
    }),
);

/* ---- 提示词（Prompt）：可复用的指令模板 ---------------------------------------------- */

/**
 * Prompt 是「给用户/客户端的指令模板」：它不接触业务数据，只把参数拼成一段消息，
 * 由客户端决定何时使用。注意回调返回的是 GetPromptResult（messages 数组）而不是执行结果——
 * 真正的计算仍然发生在 tool 里，prompt 只负责把「该怎么用这些 tool」固化下来。
 */
function buildReviewInstruction(
  requirementText: string,
  existingRequirements?: string,
): string {
  return [
    "请对下面这段需求做一次结构化评审，严格按以下步骤执行：",
    "",
    "1. 调用 analyze_completeness，拿到六维度覆盖情况与缺失项；",
    "2. 调用 estimate_complexity，得到规模、估算人日与命中的复杂因子；",
    "3. 调用 generate_user_stories，拆出用户故事与验收标准；",
    "4. 仅在提供了既有需求时，调用 check_conflicts 找出与之重叠的历史需求。",
    "",
    "最后输出评审报告，包含以下小节：",
    "- 完整性：分数 + 缺失维度（按对交付的影响排序）",
    "- 复杂度：规模、人日与主要风险因子",
    "- 用户故事：拆解结果",
    "- 冲突：与既有需求的重叠情况与处理建议",
    "- 待澄清问题：只列出真正有歧义、必须由需求提出方回答的问题",
    "",
    "待评审需求：",
    requirementText,
    "",
    "既有需求（JSON）：",
    existingRequirements?.trim() || "（未提供）",
  ].join("\n");
}

server.registerPrompt(
  "review_requirement",
  {
    title: "需求评审",
    description:
      "把待评审的需求包装成一条结构化评审指令，引导模型依次调用四个工具后输出评审报告。",
    argsSchema: {
      requirementText: z.string().describe("待评审的需求文本"),
      existingRequirements: z
        .string()
        .optional()
        .describe(
          '可选：既有需求列表的 JSON 字符串，形如 [{"id":"REQ-1","title":"...","description":"..."}]',
        ),
    },
  },
  ({ requirementText, existingRequirements }) => ({
    messages: [
      {
        role: "user",
        content: {
          type: "text",
          text: buildReviewInstruction(requirementText, existingRequirements),
        },
      },
    ],
  }),
);

/* -------------------------------------------------------------------------- */
/* 七、启动：连接 stdio 传输                                                   */
/* -------------------------------------------------------------------------- */

async function main(): Promise<void> {
  const transport = new StdioServerTransport();
  // connect() 之后进程会常驻，持续从 stdin 读取 JSON-RPC 请求，直到客户端关闭管道。
  await server.connect(transport);
  console.error("[mcp-requirement] 已通过 stdio 启动，等待客户端调用…");
}

// 顶层不能直接 await 时用 .catch 兜底：启动失败必须显式退出并让退出码非 0，
// 这样客户端能立刻感知到服务不可用，而不是一直傻等。
main().catch((error: unknown) => {
  console.error("[mcp-requirement] 启动失败：", error);
  process.exit(1);
});
