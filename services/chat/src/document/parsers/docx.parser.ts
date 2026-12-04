import { readFile } from 'node:fs/promises';
import mammoth from 'mammoth';

/**
 * DOCX 解析器：抽取 Word 文档的纯文本。
 *
 * 为什么用 mammoth.extractRawText 而不是 convertToHtml？
 * .docx 本质是 zip + 一堆 XML（document.xml 里是带样式的段落）。
 * 我们后续要做的是「分块 + 向量化」，只需要语义正文，不需要保留粗体/表格/颜色等排版；
 * extractRawText 正好只返回纯文本，省去再解析 HTML 的一步。
 *
 * 注意：mammoth 只支持 .docx（Office Open XML）。旧版 .doc 是不兼容的二进制
 * OLE 格式，本解析器不处理——由 parser.factory 负责给出明确错误提示。
 */
export async function parseDocxFile(filePath: string): Promise<string> {
  const buffer = await readFile(filePath);

  // mammoth 只接受 { buffer }（或 { path }）形式的输入，不能直接传 Buffer。
  const result = await mammoth.extractRawText({ buffer });

  return result.value;
}
