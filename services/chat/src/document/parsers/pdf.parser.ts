import { readFile } from 'node:fs/promises';
import { PDFParse } from 'pdf-parse';

/**
 * PDF 解析器：抽取 PDF 中的纯文本。
 *
 * 数据流向：
 *   磁盘文件 → Buffer → new PDFParse({ data }) 加载（底层用 pdf.js 解析 PDF 结构）
 *   → getText() 逐页抽取文本 → 拼接为整篇字符串
 *
 * 为什么必须有 destroy()？
 * PDFParse 在 Node 下会持有 pdf.js 的文档与 worker 资源；不释放会持续占用内存，
 * 处理多份 PDF 后内存只增不减。因此放进 finally：无论抽取成功还是抛错都释放。
 */
export async function parsePdfFile(filePath: string): Promise<string> {
  const buffer = await readFile(filePath);

  const parser = new PDFParse({ data: buffer });

  try {
    const result = await parser.getText();

    return result.text;
  } finally {
    await parser.destroy();
  }
}
