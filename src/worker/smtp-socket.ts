// The real mailer: SMTP over a Cloudflare TCP socket. Kept apart so tests never load 'cloudflare:sockets'.
import { connect } from 'cloudflare:sockets';
import type { Mailer, MailSettings } from './mailer';
import { smtpLogin, smtpSend } from './smtp';

const TIMEOUT_MS = 25_000;

export function socketMailer(s: MailSettings): Mailer {
  const helo = s.siteUrl ? new URL(s.siteUrl).hostname : 'localhost';
  const auth = { user: s.user, password: s.password };
  /** One connection; a hung server must not hold the Worker, so closing the socket ends every pending read. */
  const session = async <T>(work: (socket: ReturnType<typeof connect>) => Promise<T>, onError: (error: string) => T): Promise<T> => {
    const socket = connect({ hostname: s.host, port: s.port }, { secureTransport: s.secure ? 'on' : 'off', allowHalfOpen: false });
    const timer = setTimeout(() => void socket.close().catch(() => {}), TIMEOUT_MS);
    try {
      return await work(socket);
    } catch (err) {
      return onError(err instanceof Error ? err.message : String(err));
    } finally {
      clearTimeout(timer);
      await socket.close().catch(() => {});
    }
  };
  return {
    async send(mails) {
      if (mails.length === 0) return [];
      return session(
        (socket) => smtpSend(socket, auth, mails, helo),
        (error) => mails.map(() => ({ ok: false as const, error })),
      );
    },
    login: () => session((socket) => smtpLogin(socket, auth, helo), (error) => ({ ok: false as const, error })),
  };
}
