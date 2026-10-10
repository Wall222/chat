import { parseDocxFile } from './docx.parser.js';
import { parsePdfFile } from './pdf.parser.js';
import { parseTextFile } from './text.parser.js';

/**
 * MIME 常量集中定义。
 *
 * 为什么把 MIME 抽成常量而不是散落各处的字符串字面量？
 * 上传校验（document.service 的白名单）和解析路由（本文件的 switch）必须使用
 * 完全一致的取值——一旦某一处写错，就会出现「允许上传但解析不认识」的错配。
 * 集中定义后，两边 import 同一批常量，从源头消除不一致。
 */
export const TEXT_MIME_TYPES = [
  'text/plain',
  'text/markdown',
  'text/x-markdown',
] as const;
export const PDF_MIME = 'application/pdf';
export const DOCX_MIME =
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
export const DOC_MIME = 'application/msword';

/**
 * 解析工厂：按 MIME 类型把物理文件路由到对应的解析器。
 *
 * 为什么用「工厂 + switch」而不是在调用处写 if/else？
 * 调用方（ChunkService）只应关心「给我路径和 MIME，还我文本」，
 * 不应该知道 PDF 要用 pdf-parse、docx 要用 mammoth。把这些差异收在工厂里，
 * 将来新增格式（如 pptx）只需加一个 parser + 一个 case，调用方零改动。
 *
 * @param filePath 物理文件的绝对路径。
 * @param mimeType 文件的 MIME 类型（来自上传时记录的 documents.mimeType）。
 * @returns 抽取出的纯文本。
 */
export async function extractText(
  filePath: string,
  mimeType: string,
): Promise<string> {
  switch (mimeType) {
    case 'text/plain':
    case 'text/markdown':
    case 'text/x-markdown':
      return parseTextFile(filePath);

    case PDF_MIME:
      return parsePdfFile(filePath);

    case DOCX_MIME:
      return parseDocxFile(filePath);

    case DOC_MIME:
      // 旧版 .doc：上传白名单放行（避免用户被拒绝得莫名其妙），
      // 但解析确实不支持，这里给出可操作的提示。
      throw new Error('暂不支持解析旧版 .doc 文件，请另存为 .docx 后重试');

    default:
      throw new Error(`不支持解析的文件类型：${mimeType}`);
  }
}
