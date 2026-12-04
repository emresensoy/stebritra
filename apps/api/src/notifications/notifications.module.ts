import { Module } from '@nestjs/common';
import { ENV, type Env } from '../config.js';
import { createSmtpTransport, MAIL_TRANSPORT, type MailTransport, smtpConfigured } from './mail-transport.js';
import { OutboxSender } from './outbox-sender.js';
import { OutboxService } from './outbox.service.js';

/** API side: enqueue only. */
@Module({ providers: [OutboxService], exports: [OutboxService] })
export class NotificationsModule {}

/** Worker side: delivers the outbox over SMTP. Start it with `OutboxSender.start()`. */
@Module({
  providers: [
    {
      provide: MAIL_TRANSPORT,
      inject: [ENV],
      // Without SMTP settings the worker still starts (other jobs) but does not run the sender; see worker.ts.
      useFactory: (env: Env): MailTransport =>
        smtpConfigured(env)
          ? createSmtpTransport(env)
          : {
              send: () => Promise.reject(new Error('SMTP is not configured')),
            },
    },
    OutboxSender,
  ],
  exports: [OutboxSender],
})
export class NotificationsWorkerModule {}
