import { NestFactory } from '@nestjs/core';
import { Logger } from 'nestjs-pino';
import { PgBoss } from 'pg-boss';
import { loadEnv } from './config.js';
import { smtpConfigured } from './notifications/mail-transport.js';
import { OutboxSender } from './notifications/outbox-sender.js';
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

  // Email outbox (notifications). Credentials come from /root/secrets/stebritra/smtp.env.
  const outbox = app.get(OutboxSender);
  if (smtpConfigured(env)) {
    outbox.start();
  } else if (env.NODE_ENV === 'production') {
    throw new Error('SMTP is not configured (SMTP_HOST, SMTP_USER, SMTP_PASS)');
  } else {
    log.warn('SMTP is not configured; the email outbox is not processed');
  }
  log.log('worker started');

  const stop = async () => {
    await outbox.stop();
    await boss.stop({ graceful: true });
    await app.close();
    process.exit(0);
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
}
await bootstrap();
