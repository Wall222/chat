import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { tool } from '@langchain/core/tools';
import { z } from 'zod';

/**
 * 业务工具：把「文件系统读写」暴露给模型。
 *
 * 与 basic.tools.ts 的区别：
 *   - basic 工具是纯计算（不碰外部世界），更安全；
 *   - 本文件的工具会**真实读写磁盘**，属于有副作用的工具，因此安全边界必须由我们自己兜住：
 *     模型给出的路径是不可信输入，任何一次越界写入都可能破坏项目文件。
 *
 * 安全策略：所有路径先经过 safePath() 归一化 + 沙箱校验，
 * 保证最终落点一定在 workspace 目录内（见下方 safePath 的详细说明）。
 */

/**
 * 沙箱根目录。
 *
 * 为什么不写成模块级常量？
 * 因为 main.ts 里 `import 'dotenv/config'` 排在 AppModule 之后，模块被 import 时
 * process.env 还没加载完；若在模块顶层读取 WORKSPACE_DIR 会拿到 undefined。
 * 改成「调用时再读」——工具执行发生在某个请求里，那时环境变量早已就绪。
 *
 * 默认值 'workspace' 是相对路径，会按进程工作目录（services/chat）解析，
 * 与 config/langchain.yaml 的解析方式保持一致；可用 WORKSPACE_DIR 覆盖（如容器里的挂载点）。
 */
function workspaceRoot(): string {
  return resolve(process.env.WORKSPACE_DIR ?? 'workspace');
}

/**
 * 沙箱核心：把「workspace 下的相对路径」解析成绝对路径，并验证没有越界。
 *
 * 校验分三步，缺一不可：
 *   1) 拒绝绝对路径：否则 resolve 会直接丢弃 root，指向磁盘任意位置；
 *   2) 用 resolve 把 root 与输入拼起来 —— 这一步会**归一化** `..`、`.`、重复斜杠，
 *      所以 `../../etc/passwd` 会被展开成真实落点，而不是停留在字面量；
 *   3) 用 relative 反算「落点相对 root 的位置」：只要结果以 `..` 开头（或又变成绝对路径），
 *      就说明落点在 root 之外，直接拒绝。
 *
 * 注意第 3 步不能用 `target.startsWith(root)` 这种字符串前缀判断：
 * `/data/workspace-evil` 也以 `/data/workspace` 开头，会漏判。
 * 用 relative + 判断 `..` 才是可靠的做法。
 */
function safePath(input: string): string {
  const root = workspaceRoot();

  // 容错：模型可能习惯性带上 ./ 或 workspace/ 前缀，先去掉（测试用例要求用裸相对路径）。
  const cleaned = input
    .trim()
    .replace(/^\.\//, '')
    .replace(/^workspace[/\\]/, '');

  if (!cleaned) {
    throw new Error('路径不能为空');
  }

  if (isAbsolute(cleaned)) {
    throw new Error(`不允许使用绝对路径：${input}`);
  }

  const target = resolve(root, cleaned);
  const rel = relative(root, target);

  // rel === '' 表示落点就是 root 本身（如 "a/.."），同样视为越界。
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`路径越出 workspace 沙箱：${input}`);
  }

  return target;
}

/**
 * 把异常统一转成「错误 JSON 字符串」而不是抛出。
 *
 * 原因：工具返回值会作为 ToolMessage 回填给模型。以数据形式返回错误，
 * 模型就能看到「文件不存在 / 路径越界」并自行纠正（换路径、换单号）——这正是工具闭环的价值。
 * 若直接抛异常，整个请求会中断，模型失去纠错机会。
 */
function errorResult(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return JSON.stringify({ error: message });
}

/**
 * 工具一：按需求单号读取需求详情。
 *
 * 实际读取 workspace/requirements/{requirementId}.json。
 * requirementId 额外做一次字符白名单校验：它是业务主键，不应包含 `/`、`..` 之类
 * 会改变路径语义的字符（沙箱虽然能拦住越界，但白名单能让「误读别的文件」也不可能发生）。
 */
export const queryRequirementTool = tool(
  async ({ requirementId }) => {
    try {
      const id = requirementId.trim();

      if (!/^[A-Za-z0-9._-]+$/.test(id)) {
        return errorResult(`需求单号含非法字符：${requirementId}`);
      }

      const filePath = safePath(`requirements/${id}.json`);
      const raw = await readFile(filePath, 'utf8');

      return JSON.stringify({
        requirementId: id,
        found: true,
        requirement: JSON.parse(raw),
      });
    } catch (error) {
      return errorResult(error);
    }
  },
  {
    name: 'query_requirement',
    description:
      '根据需求单号读取该需求的完整详情（标题、描述、约束、涉及实体等）。当用户提到某个具体需求单号、或需要基于某需求单内容做判断时调用。',
    schema: z.object({
      requirementId: z
        .string()
        .describe('需求单号，例如 REQ-2026-001（不要带目录前缀）'),
    }),
  },
);

/**
 * 工具二：读取 workspace 下的任意文本文件。
 *
 * 用于获取「规范、标准、模板」等参考材料——模型据此才能判断一份需求是否完整、合规。
 */
export const readFileTool = tool(
  async ({ path }) => {
    try {
      const filePath = safePath(path);
      const content = await readFile(filePath, 'utf8');

      return JSON.stringify({ path, content });
    } catch (error) {
      return errorResult(error);
    }
  },
  {
    name: 'read_file',
    description:
      '读取 workspace 下指定相对路径的文本文件（如规范、标准、模板）。需要参考既有标准来判断需求是否合规时调用。',
    schema: z.object({
      path: z
        .string()
        .describe(
          'workspace 下的相对路径，例如 standards/requirement-spec.md；不要带 workspace/ 前缀',
        ),
    }),
  },
);

/**
 * 工具三：把内容写入 workspace 下的文件。
 *
 * mkdir recursive 让模型可以直接写 reports/xxx.md 而无需先建目录——
 * 少一次工具调用，也让「产出报告」这种场景一步到位。
 */
export const writeFileTool = tool(
  async ({ path, content }) => {
    try {
      const filePath = safePath(path);

      await mkdir(dirname(filePath), { recursive: true });
      await writeFile(filePath, content, 'utf8');

      return JSON.stringify({
        path,
        written: true,
        bytes: Buffer.byteLength(content, 'utf8'),
      });
    } catch (error) {
      return errorResult(error);
    }
  },
  {
    name: 'write_file',
    description:
      '把文本内容写入 workspace 下指定相对路径（父目录会自动创建），用于产出分析报告、评审结论等制品。',
    schema: z.object({
      path: z
        .string()
        .describe(
          'workspace 下的相对路径，例如 reports/REQ-2026-001-analysis.md；不要带 workspace/ 前缀',
        ),
      content: z.string().describe('要写入的完整文本内容'),
    }),
  },
);

/** 汇总所有业务工具，供 model.bindTools(businessTools) 一次性绑定。 */
export const businessTools = [
  queryRequirementTool,
  readFileTool,
  writeFileTool,
];

/**
 * 统一的工具执行入口（把「模型说出的工具名 + 参数」变成「真实返回值」）。
 *
 * 与 runBasicTool 同样的理由：businessTools 是三个不同泛型的 DynamicStructuredTool
 * 组成的联合类型，无法直接在联合上 invoke，改用 switch 按名字分发。
 *
 * args 来自模型输出（系统边界上的外部输入）：这里先做窄化断言，invoke 内部还会
 * 用各自的 zod schema 再校验一次。
 */
export async function runBusinessTool(
  name: string,
  args: Record<string, unknown>,
): Promise<string> {
  switch (name) {
    case queryRequirementTool.name:
      return queryRequirementTool.invoke(args as { requirementId: string });
    case readFileTool.name:
      return readFileTool.invoke(args as { path: string });
    case writeFileTool.name:
      return writeFileTool.invoke(args as { path: string; content: string });
    default:
      // 模型偶尔会幻觉出不存在的工具名，返回错误信息让它自我纠正，而不是抛异常中断请求。
      return JSON.stringify({ error: `未找到工具：${name}` });
  }
}
