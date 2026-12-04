import { NestFactory } from '@nestjs/core';
import { Logger } from 'nestjs-pino';
import { PgBoss } from 'pg-boss';
import { loadEnv } from './config.js';
import { WorkerModule } from './worker.module.js';

async function bootstrap() {
  const env = loadEnv();
  const app = await NestFactory.createApplicationContext(WorkerModule, { bufferLogs: true });
  const log = app.get(Logger);
  app.useLogger(log);
  app.enableShutdownHooks();

  const boss = new PgBoss({ connectionString: env.DATABASE_URL, schema: 'pgboss' });
  boss.on('error', (err) => log.error(err, 'pg-boss error'));
  await boss.start();
  log.log('worker started');

  const stop = async () => {
    await boss.stop({ graceful: true });
    await app.close();
    process.exit(0);
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
}
await bootstrap();
