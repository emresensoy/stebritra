import { createTransport } from 'nodemailer';
import type { Env } from '../config.js';

export interface OutgoingMail {
  from: string;
  to: string;
  subject: string;
  text: string;
}

/** What the outbox sender needs from a mail transport. Tests use a stub; production uses SMTP. */
export interface MailTransport {
  send(mail: OutgoingMail): Promise<void>;
}

export const MAIL_TRANSPORT = Symbol('MAIL_TRANSPORT');

/** True when SMTP host and credentials are configured (values are never printed). */
export function smtpConfigured(env: Env): boolean {
  return Boolean(env.SMTP_HOST && env.SMTP_USER && env.SMTP_PASS);
}

/**
 * SMTP via nodemailer. Port 465 uses implicit TLS (SMTP_SECURE=true); otherwise STARTTLS is
 * required (`requireTLS`), so credentials never go over plaintext. Certificates are verified.
 */
export function createSmtpTransport(env: Env): MailTransport {
  if (!smtpConfigured(env)) throw new Error('SMTP is not configured (SMTP_HOST, SMTP_USER, SMTP_PASS)');
  const transporter = createTransport({
    host: env.SMTP_HOST,
    port: env.SMTP_PORT,
    secure: env.SMTP_SECURE,
    requireTLS: !env.SMTP_SECURE,
    auth: { user: env.SMTP_USER, pass: env.SMTP_PASS },
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
    socketTimeout: 30_000,
    logger: false,
    debug: false,
  });
  return {
    async send(mail) {
      await transporter.sendMail(mail);
    },
  };
}
