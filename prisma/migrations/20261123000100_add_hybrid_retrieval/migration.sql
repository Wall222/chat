-- 混合检索所需的词法字段与索引。
-- 说明：to_tsvector 表达式索引无法用 Prisma Schema 表达，因此放在 SQL 迁移里维护。

-- AlterTable
ALTER TABLE "document_chunks"
  ADD COLUMN "lexicalText" TEXT,
  ADD COLUMN "lexicalVersion" TEXT,
  ADD COLUMN "exactTokens" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];

-- 全文索引：使用 simple 配置，词法文本已在应用层完成中文 bigram 切分。
CREATE INDEX "document_chunks_lexical_fts_idx"
  ON "document_chunks"
  USING GIN (to_tsvector('simple', COALESCE("lexicalText", '')));

-- 编号精确召回：数组重叠查询（&&）走 GIN。
CREATE INDEX "document_chunks_exactTokens_idx"
  ON "document_chunks"
  USING GIN ("exactTokens");

-- 所有召回路线共同的过滤条件：userId + status。
CREATE INDEX "documents_userId_status_idx"
  ON "documents" ("userId", "status");
