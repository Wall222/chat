/**
 * 把 embedding 数组转成 pgvector 的文本字面量，形如 "[0.1,0.2,...]"。
 *
 * 为什么需要它？
 * document_chunks.embedding 是 pgvector 的 vector 类型，Prisma 只能通过原生 SQL 写入。
 * 原生 SQL 里最稳妥的写法是「把向量当作字符串参数传入，再显式 `::vector` 转换」，
 * 于是需要先把 number[] 序列化成 `[a,b,c]` 这种 pgvector 能识别的字面量。
 *
 * 之所以抽成独立工具（而不是各自写在 chunk / search 里）：
 * 「写库」和「检索」两侧必须使用完全一致的向量格式，共用一份实现可避免格式漂移。
 */
export function toVectorLiteral(vector: number[] | undefined): string {
  if (!vector || vector.length === 0) {
    throw new Error('嵌入模型未返回向量');
  }

  return `[${vector.join(',')}]`;
}
