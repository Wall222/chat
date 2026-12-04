import 'dotenv/config';
import { defineConfig, env } from 'prisma/config';

/**
 * Prisma 7 的项目级配置文件（替代了旧版本里写在 schema.prisma 中的 datasource.url）。
 *
 * 为什么要有这个文件：
 * - Prisma 7 移除了 Rust 查询引擎，CLI 不再从 schema.prisma 里读取连接串，
 *   而是统一读取这里的 `datasource.url` 来执行 migrate / db pull / studio 等命令。
 * - 因此 schema.prisma 的 datasource 块里只剩 `provider`，不再写 `url`。
 *
 * `env('DATABASE_URL')` 等价于 `process.env['DATABASE_URL']`，
 * 但它是 Prisma 官方提供的辅助函数：变量缺失时会抛出明确的错误，
 * 而不是把一个 undefined 悄悄传给数据库驱动（避免出现难排查的连接失败）。
 * 顶部显式 `import 'dotenv/config'` 是为了让 Prisma CLI 进程也能读到 .env。
 */
export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: {
    // 迁移文件产物目录：每次 `prisma migrate dev` 生成的 SQL 都落在这里，需要纳入版本管理。
    path: 'prisma/migrations',
  },
  datasource: {
    url: env('DATABASE_URL'),
  },
});
