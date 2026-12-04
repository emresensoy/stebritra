import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Logger } from 'nestjs-pino';
import { AppModule } from './app.module.js';
import { loadEnv } from './config.js';

async function bootstrap() {
  const env = loadEnv();
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { bufferLogs: true });
  app.useLogger(app.get(Logger));
  app.enableShutdownHooks();
  // nginx on loopback sets X-Forwarded-For; trust only it, so req.ip is the client IP for rate limits.
  app.set('trust proxy', 'loopback');
  app.disable('x-powered-by');
  // Loopback only; nginx terminates TLS in front (D-011).
  await app.listen(env.PORT, '127.0.0.1');
}
await bootstrap();
