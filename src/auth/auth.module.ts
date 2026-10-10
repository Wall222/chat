import { Module } from '@nestjs/common';
import {
  JwtModule,
  type JwtModuleOptions,
  type JwtSignOptions,
} from '@nestjs/jwt';
import { JwtAuthGuard } from './jwt-auth.guard.js';
import { AuthController } from './auth.controller.js';
import { UserModule } from '../user/user.module.js';

/**
 * 认证模块：把「JWT 校验能力」收拢成一个可复用的模块。
 *
 * 为什么用 registerAsync 而不是 register({ secret: process.env.JWT_SECRET })？
 * 这是本项目一个容易踩的坑：ESM 的 import 会先于模块体执行，而 main.ts 里
 * `import 'dotenv/config'` 排在 `import { AppModule }` 之后 —— 也就是说
 * app.module.ts 及其依赖图被求值时，.env 还没加载完。若在 register() 里直接读
 * process.env，拿到的是 undefined，服务会以空密钥启动（或直接报错）。
 * registerAsync 的 useFactory 延迟到 Nest 实例化 provider 时才执行，
 * 此时 dotenv 早已加载完毕，因此能安全读到环境变量。
 *
 * 顺带的好处：密钥缺失时可以在工厂里 fail fast，把配置问题拦在启动阶段。
 */
@Module({
  imports: [
    JwtModule.registerAsync({
      useFactory: (): JwtModuleOptions => {
        const secret = process.env.JWT_SECRET;

        if (!secret) {
          throw new Error('JWT_SECRET is required');
        }

        return {
          secret,
          signOptions: {
            // expiresIn 的静态类型是 `ms` 库的模板字面量联合（如 '7d' | '1h'），
            // 而 process.env 读出来一定是宽泛的 string，静态上无法收敛，
            // 因此这里显式断言——格式非法时由 ms 在运行时报错，不影响正确性。
            expiresIn: (process.env.JWT_EXPIRES_IN ??
              '7d') as JwtSignOptions['expiresIn'],
          },
        };
      },
    }),
    // 注册/登录需要读写 users 表，因此复用 UserModule 导出的 UserService。
    // 依赖方向是单向的（Auth → User），不会形成循环依赖。
    UserModule,
  ],
  controllers: [AuthController],
  providers: [JwtAuthGuard],
  // 三个都要导出，缺一不可：
  //   - JwtAuthGuard：@UseGuards(JwtAuthGuard) 传入的是类引用，Nest 会在
  //     「声明该 Controller 的模块」上下文里实例化它，所以使用方模块必须能看到这个 provider；
  //   - JwtModule（进而 JwtService）：守卫实例化时要注入 JwtService，
  //     而依赖解析发生在使用方模块的注入器里 —— 只导出 Guard 而不导出 JwtService，
  //     启动时会报 "Nest can't resolve dependencies of the JwtAuthGuard (?)"；
  //   - UserModule（进而 UserService）：同理，守卫为了拿到 admin 的 id 还需要 UserService，
  //     它是 @UseGuards 场景下的第二个隐藏依赖。
  exports: [JwtAuthGuard, JwtModule, UserModule],
})
export class AuthModule {}
