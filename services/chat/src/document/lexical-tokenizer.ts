/**
 * 统一词法分析器：入库与查询必须使用同一套算法，否则召回口径不一致。
 *
 * 为什么不用 PostgreSQL 默认分词？
 *   `to_tsvector('simple', 中文)` 会把一整段中文当成一个词，查询几乎不可能命中。
 *   本文件把中文切成**相邻二字（bigram）**，英文/数字保留完整 token，
 *   再用空格拼成 `lexicalText`，PostgreSQL 就能按词建 GIN 索引并做 OR 查询。
 *
 * 关于 jieba：设计稿首选 `@node-rs/jieba`，但它需要新增原生依赖；
 * 本实现先用零依赖的 bigram 方案落地，接口保持 `analyzeLexical()` 不变，
 * 将来替换成分词器只需改本文件并把 LEXICAL_VERSION 升级，触发重新回填即可。
 *
 * 版本号会写入每个分片；回填任务与「是否允许默认启用 hybrid」都以它为准。
 */
export const LEXICAL_VERSION = 'zh-bigram-v1';

/** 单个中文汉字（含扩展 A 区）。 */
const CJK_CHAR = /[\u3400-\u9fff]/;

/**
 * 抽取 token 的扫描规则：
 *   - 连续中文：按 bigram 处理；
 *   - 英文/数字：保留完整单词，允许内部出现 - _ . /（如 REQ-2026-001）。
 */
const TOKEN_PATTERN = /[\u3400-\u9fff]+|[a-z0-9]+(?:[-_./][a-z0-9]+)*/g;

/** 单字虚词/代词：它们几乎不携带检索价值，放在词法查询里只会放大噪声。 */
const SINGLE_CHAR_STOPWORDS = new Set([
  '的', '了', '是', '和', '与', '及', '或', '在', '有', '对', '中', '为',
  '个', '我', '你', '他', '它', '这', '那', '就', '都', '而', '也', '被',
  '把', '从', '到', '上', '下', '要', '会', '能',
]);

/** 查询词上限：避免用户粘贴长文导致 tsquery 过长、数据库计划变差。 */
const MAX_QUERY_TOKENS = 32;

/** 编号 token 上限：一条查询里不太可能真的有几十个编号。 */
const MAX_EXACT_TOKENS = 20;

export interface LexicalAnalysis {
  /** 用空格拼好的词法文本，直接写入 document_chunks.lexicalText。 */
  lexicalText: string;
  /** 去重后的 token（主要用于调试与测试）。 */
  tokens: string[];
  /** 规范化后的完整编号（如 REQ-2026-001），用于精确召回。 */
  exactTokens: string[];
  version: string;
}

/** 对文档分片做完整词法分析（入库路径）。 */
export function analyzeLexical(text: string): LexicalAnalysis {
  const tokens = tokenize(text);

  return {
    lexicalText: tokens.join(' '),
    tokens: Array.from(new Set(tokens)),
    exactTokens: extractExactTokens(text),
    version: LEXICAL_VERSION,
  };
}

/**
 * 文本归一化：NFKC（全角转半角、兼容字符折叠）→ 小写 → 压缩空白。
 * 入库与查询都走同一条归一化，避免「全角 ＲＥＱ」与「半角 REQ」互不命中。
 */
export function normalizeText(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
}

export interface TokenizeOptions {
  /** 是否去重（查询端去重；文档端保留重复以保留词频信息）。 */
  dedupe?: boolean;
  /** 最多保留多少个 token。 */
  maxTokens?: number;
}

/** 把一段文本切成词法 token（中文 bigram + 英文/数字完整 token）。 */
export function tokenize(text: string, options: TokenizeOptions = {}): string[] {
  const normalized = normalizeText(text);
  const matches = normalized.match(TOKEN_PATTERN) ?? [];
  const tokens: string[] = [];
  const seen = new Set<string>();
  const maxTokens = options.maxTokens ?? Number.POSITIVE_INFINITY;

  for (const match of matches) {
    const produced = expandMatch(match);

    for (const token of produced) {
      if (tokens.length >= maxTokens) {
        return tokens;
      }

      if (options.dedupe) {
        if (seen.has(token)) {
          continue;
        }
        seen.add(token);
      }

      tokens.push(token);
    }
  }

  return tokens;
}

/** 中文按相邻二字切分；单字保留（除非是停用词）；英文/数字原样保留。 */
function expandMatch(match: string): string[] {
  if (!CJK_CHAR.test(match)) {
    return match.length >= 2 ? [match] : [];
  }

  const chars = Array.from(match);

  if (chars.length === 1) {
    return SINGLE_CHAR_STOPWORDS.has(chars[0]) ? [] : [chars[0]];
  }

  const bigrams: string[] = [];
  for (let index = 0; index < chars.length - 1; index += 1) {
    bigrams.push(chars[index] + chars[index + 1]);
  }

  return bigrams;
}

/**
 * 从文本中提取「完整编号」：
 *   - 必须包含数字，避免把普通英文短语（如 user-service）当成编号；
 *   - 支持 REQ-2026-001、REQ-20240415-002、E-1001 等形态；
 *   - 统一大写，入库与查询用同一形式比较。
 */
export function extractExactTokens(text: string): string[] {
  const normalized = normalizeText(text);
  const withSeparator = normalized.match(/[a-z][a-z0-9]*(?:[-_][a-z0-9]+)+/g) ?? [];
  const compact = normalized.match(/[a-z]{2,}\d{3,}/g) ?? [];

  const tokens = [...withSeparator, ...compact]
    .filter((token) => /\d/.test(token))
    .map((token) => token.toUpperCase());

  return Array.from(new Set(tokens)).slice(0, MAX_EXACT_TOKENS);
}

/**
 * 构造受控的 tsquery 字符串（OR 语义）。
 *
 * 不直接把用户输入拼进 SQL：先经统一分词，再把每个 token 裁剪到
 * 「字母/数字/中文」范围，最后用 ` | ` 连接。这样既没有注入面，
 * 也不会让用户输入的 `&`、`!` 等操作符改变查询语义。
 * 没有有效 token 时返回 null，调用方应跳过词法召回，而不是全库扫描。
 */
export function buildTsQuery(query: string): string | null {
  const tokens = tokenize(query, {
    dedupe: true,
    maxTokens: MAX_QUERY_TOKENS,
  })
    .map((token) => token.replace(/[^a-z0-9\u3400-\u9fff]/g, ''))
    .filter((token) => token.length > 0);

  return tokens.length > 0 ? tokens.join(' | ') : null;
}
