import { Module } from '@nestjs/common';
import { UserService } from './user.service.js';

/**
 * 用户模块：只导出 UserService（用户数据的读写 + 密码校验）。
 *
 * 为什么注册/登录接口不放在这里？
 * 「用户」是数据视角，「认证」是流程视角。发 token 这件事依赖 JwtService，
 * 而那属于 AuthModule 的职责。因此本模块只提供能力（UserService），
 * 由 AuthModule 去组装成 HTTP 接口——避免 UserModule 反向依赖 AuthModule
 * 形成循环依赖。
 */
@Module({
  providers: [UserService],
  exports: [UserService],
})
export class UserModule {}
