// The real mailer: SMTP over a Cloudflare TCP socket. Kept apart so tests never load 'cloudflare:sockets'.
import { connect } from 'cloudflare:sockets';
import type { Mailer, MailSettings } from './mailer';
import { smtpSend } from './smtp';

const TIMEOUT_MS = 25_000;

export function socketMailer(s: MailSettings): Mailer {
  const helo = s.siteUrl ? new URL(s.siteUrl).hostname : 'localhost';
  return {
    async send(mails) {
      if (mails.length === 0) return [];
      const socket = connect({ hostname: s.host, port: s.port }, { secureTransport: s.secure ? 'on' : 'off', allowHalfOpen: false });
      // A hung server must not hold the Worker: closing the socket ends every pending read.
      const timer = setTimeout(() => void socket.close().catch(() => {}), TIMEOUT_MS);
      try {
        return await smtpSend(socket, { user: s.user, password: s.password }, mails, helo);
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err);
        return mails.map(() => ({ ok: false as const, error }));
      } finally {
        clearTimeout(timer);
        await socket.close().catch(() => {});
      }
    },
  };
}
