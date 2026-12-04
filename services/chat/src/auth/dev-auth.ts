/**
 * 开发期免登录（Dev Auth Bypass）的配置读取。
 *
 * 为什么单独抽成一个零依赖的小模块？
 * 「开关是否生效」这个判断同时被两处使用：
 *   - JwtAuthGuard：决定缺 Token 时要不要放行；
 *   - UserService：启动时打印醒目告警。
 * 安全相关的判断只应该有一处实现——如果两边各写一份，
 * 将来改条件时很容易只改一处，导致「以为已经关掉了，其实守卫还在放行」。
 */

/**
 * 是否启用开发期免登录。
 *
 * 双重条件、缺一不可：
 *   1. NODE_ENV !== 'production'：生产环境**永远**不生效，
 *      即使有人误把 AUTH_DEV_BYPASS 提交进了部署配置；
 *   2. AUTH_DEV_BYPASS === 'true'：必须显式打开发开关，
 *      不给「默认就是开的」留任何余地。
 *
 * 注意 nest start / bun run dev 都不会设置 NODE_ENV，因此开发时它是 undefined，
 * 条件 1 自然满足；而容器里 NODE_ENV=production，条件 1 直接否决。
 */
export function isDevAuthBypassEnabled(): boolean {
  return (
    process.env.NODE_ENV !== 'production' &&
    process.env.AUTH_DEV_BYPASS === 'true'
  );
}

/** 未配置 ADMIN_USERNAME 时的默认管理员登录名。 */
export const DEFAULT_ADMIN_USERNAME = 'admin';

/** 未配置 ADMIN_PASSWORD 时的默认管理员密码（仅用于本地调试）。 */
export const DEFAULT_ADMIN_PASSWORD = 'admin123';

/** 读取管理员登录名。用函数而不是常量，是为了在启动时才读 .env。 */
export function getAdminUsername(): string {
  return process.env.ADMIN_USERNAME?.trim() || DEFAULT_ADMIN_USERNAME;
}

/** 读取管理员密码。 */
export function getAdminPassword(): string {
  return process.env.ADMIN_PASSWORD || DEFAULT_ADMIN_PASSWORD;
}
