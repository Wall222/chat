import { readFile } from 'node:fs/promises';

/**
 * TXT / Markdown 解析器。
 *
 * 为什么单独拆成一个文件？
 * 「按 MIME 路由」的工厂（parser.factory.ts）只负责选择，具体抽取逻辑各归其位：
 * 纯文本与 PDF/docx 的抽取机制完全不同（前者是编码问题，后者是二进制格式解析），
 * 放在一起会让单个文件不断膨胀，也不利于单独测试与替换。
 *
 * 实现说明：
 * 把整个文件读成 Buffer 再按 UTF-8 解码即可。对 txt/markdown 来说这就是全部——
 * 它们本身就是文本容器，没有需要「解析」的内部结构（Markdown 的语法保留原样，
 * 交给后续分块与模型理解即可，不必先转 HTML）。
 */
export async function parseTextFile(filePath: string): Promise<string> {
  const buffer = await readFile(filePath);

  return buffer.toString('utf-8');
}
