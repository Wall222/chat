import 'dotenv/config';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../../generated/prisma/client.js';
import { analyzeLexical, LEXICAL_VERSION } from '../lexical-tokenizer.js';

/**
 * 词法字段回填脚本（可续跑、有界批次）。
 *
 * 用途：为已有分片补齐 lexicalText / lexicalVersion / exactTokens，
 * 让存量文档也能参与混合检索。它**不调用 embedding、不重建 chunkId**，
 * 只根据正文重新计算词法字段，因此可以安全地多次运行。
 *
 * 运行：
 *   bun run db:backfill-lexical
 *
 * 续跑语义：
 *   - 只处理 lexicalVersion 为空或与当前 LEXICAL_VERSION 不一致的分片；
 *   - 按 id 游标分页，进程中断后重新执行会跳过已完成的批次；
 *   - UPDATE 时额外校验 content 未变化，避免覆盖并发重建的分片。
 */
const BATCH_SIZE = readPositiveInteger(process.env.BACKFILL_BATCH_SIZE, 200);

async function main(): Promise<void> {
  const connectionString = process.env.DATABASE_URL;

  if (!connectionString) {
    throw new Error('DATABASE_URL is required');
  }

  const prisma = new PrismaClient({
    adapter: new PrismaPg({ connectionString }),
  });

  let cursor: string | undefined;
  let processed = 0;
  let skipped = 0;

  try {
    for (;;) {
      const rows = await prisma.documentChunk.findMany({
        where: {
          OR: [
            { lexicalVersion: null },
            { lexicalVersion: { not: LEXICAL_VERSION } },
          ],
        },
        orderBy: { id: 'asc' },
        take: BATCH_SIZE,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
        select: { id: true, content: true },
      });

      if (rows.length === 0) {
        break;
      }

      for (const row of rows) {
        const lexical = analyzeLexical(row.content);

        // 带上 content 条件：若回填期间该分片被重新摄取（正文已变），本次更新不生效，
        // 避免用旧正文算出的词法字段覆盖新分片。
        const affected = await prisma.$executeRaw`
          UPDATE "document_chunks"
          SET "lexicalText" = ${lexical.lexicalText},
              "lexicalVersion" = ${lexical.version},
              "exactTokens" = ${lexical.exactTokens}::text[]
          WHERE "id" = ${row.id}
            AND "content" = ${row.content}
        `;

        if (affected === 0) {
          skipped += 1;
        }
      }

      processed += rows.length;
      cursor = rows.at(-1)?.id;
      console.log(
        `回填进度：已扫描 ${processed} 条（跳过 ${skipped} 条并发变更）`,
      );
    }

    console.log(`回填完成：共扫描 ${processed} 条，跳过 ${skipped} 条`);
  } finally {
    await prisma.$disconnect();
  }
}

void main().catch((error: unknown) => {
  console.error('词法回填失败：', error);
  process.exitCode = 1;
});

function readPositiveInteger(value: string | undefined, fallback: number): number {
  const parsed = Number(value);

  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}
