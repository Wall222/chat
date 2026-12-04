import { tool } from '@langchain/core/tools';
import { z } from 'zod';

/**
 * 「需求分析 ReAct 子图」可调用的两个工具（Mock 实现）。
 *
 * 为什么先用 Mock？
 * 本项目的重点是把「模型 → 工具 → 模型」的 ReAct 闭环跑通，而不是接真实的需求系统。
 * Mock 让流程可复现、可测试（不依赖数据库/网络）；将来接真实系统时，只需替换函数体，
 * 工具的 name / description / schema 保持不变即可，模型侧无需任何改动。
 *
 * 约定：工具返回值统一序列化成 JSON 字符串。
 * 因为它最终会作为 ToolMessage 回填给模型，结构化字符串比随手拼接的自然语言更稳定、可解析。
 */

/** 模拟的一张「需求库」，键是需求编号。 */
const REQUIREMENT_DB: Record<
  string,
  {
    title: string;
    status: string;
    description: string;
    constraints: string[];
    domain: string;
  }
> = {
  'REQ-20240315-001': {
    title: '在线问卷系统',
    status: '评审中',
    description: '开发一个在线问卷系统，支持单选、多选、填空、评分等多种题型，并支持统计分析。',
    constraints: ['单份问卷题目数不超过 100', '需支持导出统计结果'],
    domain: '数据采集',
  },
  'REQ-20240415-002': {
    title: '用户中心登录改造',
    status: '开发中',
    description: '对现有用户中心进行登录流程改造，接入统一认证，支持手机号与密码登录。',
    constraints: ['必须复用统一认证中心', '密码至少 8 位'],
    domain: '用户与认证',
  },
};

/**
 * 工具一：按需求编号查询需求详情。
 *
 * description 写清楚「什么时候该调用」是关键——ReAct 的 agentNode 完全靠它来决定是否触发工具。
 */
export const searchRequirementTool = tool(
  async ({ reqId }) => {
    const id = reqId.trim();
    const requirement = REQUIREMENT_DB[id];

    return JSON.stringify(
      requirement
        ? { reqId: id, found: true, requirement }
        : { reqId: id, found: false, requirement: null, hint: '未找到该需求编号' },
    );
  },
  {
    name: 'search_requirement',
    description:
      '根据需求编号（形如 REQ-20240315-001）查询需求的完整详情：标题、状态、描述、约束、所属领域。当输入中出现需求编号、需要基于某个已有需求做分析时，应先调用本工具获取详情。',
    schema: z.object({
      reqId: z.string().describe('需求编号，例如 REQ-20240315-001'),
    }),
  },
);

/** 触发词 → 冲突条目。用于模拟「与既有系统/规范冲突」的检测规则。 */
const CONFLICT_RULES: Array<{
  pattern: RegExp;
  with: string;
  description: string;
  level: '高' | '中' | '低';
}> = [
  {
    pattern: /(登录|认证|鉴权|权限|账号|密码|token|session)/i,
    with: '统一认证中心',
    description:
      '登录与认证能力已由统一认证中心提供，若本需求自行实现登录将造成账号体系割裂与安全风险',
    level: '中',
  },
  {
    pattern: /(支付|订单|交易)/,
    with: '支付网关',
    description: '交易与支付应统一走支付网关，避免重复对账与合规风险',
    level: '高',
  },
  {
    pattern: /(导出|报表|统计)/,
    with: '数据平台导出规范',
    description: '数据导出需遵循数据平台的脱敏与审计规范',
    level: '低',
  },
];

/**
 * 工具二：检测需求与既有系统/规范的冲突。
 *
 * 这里用关键词规则模拟「冲突知识库」。真实项目里应替换为规则引擎或历史需求比对服务，
 * 但对 ReAct 闭环而言，只要返回值结构稳定，模型侧的行为就是一致的。
 */
export const checkConflictsTool = tool(
  async ({ reqId, description }) => {
    const id = reqId.trim();
    const text = description ?? '';

    const conflicts = CONFLICT_RULES.filter((rule) => rule.pattern.test(text)).map(
      (rule, index) => ({
        id: `C${index + 1}`,
        with: rule.with,
        level: rule.level,
        description: rule.description,
      }),
    );

    return JSON.stringify({
      reqId: id,
      conflictCount: conflicts.length,
      conflicts,
    });
  },
  {
    name: 'check_conflicts',
    description:
      '根据需求编号与需求描述，检测该需求是否与既有系统或规范存在冲突（例如重复实现登录/认证、绕过支付网关、未遵循导出规范）。当需要评估冲突或重复建设风险时调用。',
    schema: z.object({
      reqId: z.string().describe('需求编号，例如 REQ-20240315-001'),
      description: z.string().describe('用于检测冲突的需求描述或关键要点'),
    }),
  },
);

/**
 * 汇总所有分析工具，供 model.bindTools(analysisTools) 绑定、以及 ToolNode 执行。
 * bindTools 只是把工具定义挂到请求上（让模型知道有哪些工具），真正的执行发生在 ToolNode。
 */
export const analysisTools = [searchRequirementTool, checkConflictsTool];
