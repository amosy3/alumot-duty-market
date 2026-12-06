import type { Env } from './env';
import type { Envelope, SendResult } from './smtp';

/** Sends a batch of messages over one connection; one result per message, in order. */
export interface Mailer {
  send(mails: Envelope[]): Promise<SendResult[]>;
  /** Logs in and out without sending, to check the account. */
  login?(): Promise<{ ok: true } | { ok: false; error: string }>;
}

export interface MailSettings {
  host: string;
  port: number;
  secure: boolean;
  user: string;
  password: string;
  fromName: string;
  siteUrl: string;
}

/**
 * Email is on once SMTP_USER and SMTP_PASSWORD exist (Worker secrets).
 * Defaults fit a Gmail account with an app password: smtp.gmail.com, port 465, TLS.
 */
export function mailSettings(env: Env): MailSettings | null {
  const user = env.SMTP_USER?.trim();
  const password = env.SMTP_PASSWORD?.replace(/\s+/g, ''); // Google shows app passwords in groups of four
  if (!user || !password) return null;
  return {
    host: env.SMTP_HOST?.trim() || 'smtp.gmail.com',
    port: Number(env.SMTP_PORT) || 465,
    secure: env.SMTP_SECURE !== 'off',
    user,
    password,
    fromName: env.MAIL_FROM_NAME?.trim() || 'בורסת התורנויות',
    siteUrl: (env.SITE_URL ?? '').replace(/\/+$/, ''),
  };
}
