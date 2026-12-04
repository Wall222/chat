import 'dotenv/config';
import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { AppModule, ObserveInstrument } from './app.module.js';
import { AllExceptionsFilter } from './common/all-exceptions.filter.js';
import { requestContextMiddleware } from './common/request-context.js';

async function bootstrap() {
  // 只有配置了 Observe 凭证才挂 instrument：
  // 保留占位符时不启动遥测，避免每个请求做无意义的上报尝试。
  const observeEnabled = Boolean(
    process.env.OBSERVE_APP_KEY?.trim() && process.env.OBSERVE_APP_SECRET?.trim(),
  );

  const app = await NestFactory.create(AppModule, {
    instrument: observeEnabled ? ObserveInstrument : undefined,
  });

  // 请求上下文必须最早挂载：后续的日志、异常过滤器、SSE 错误帧都依赖 requestId。
  app.use(requestContextMiddleware);
  // 全局异常出口：HttpException 保留状态码，未知异常统一 500 + requestId。
  app.useGlobalFilters(new AllExceptionsFilter());

  app.enableCors({
    origin: process.env.CORS_ORIGIN || 'http://localhost:3002',
  });
  const port = process.env.PORT ?? 4001;
  await app.listen(port);
  console.log(`Chat service running on http://localhost:${port}`);
}
void bootstrap();
