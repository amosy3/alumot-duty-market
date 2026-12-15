import { handleApi } from './api';
import { cryptoRng } from './engine';
import type { Env } from './env';
import { type Mailer, mailSettings } from './mailer';
import { deliverOutbox } from './notify';
import { ensureSchema } from './schema';
import { expireHandovers } from './handovers';
import { DAILY_CRON, liveDeps, markCron, runHealth } from './health';
import { pruneReports } from './reports';
import { closeDueAuctions } from './services';
import { socketMailer } from './smtp-socket';

const mailerFor = (env: Env): Mailer | null => {
  const s = mailSettings(env);
  return s ? socketMailer(s) : null;
};

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname.startsWith('/api/')) return handleApi(req, env, { mailer: mailerFor(env), waitUntil: (p) => ctx.waitUntil(p) });
    // Everything else is the web app, served from ./dist by the assets setting in wrangler.jsonc.
    return new Response('Not found', { status: 404 });
  },

  async scheduled(event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(
      (async () => {
        await ensureSchema(env.DB);
        const now = new Date().toISOString();
        if (event.cron === DAILY_CRON) {
          await pruneReports(env.DB, now);
          const report = await runHealth(env.DB, env, liveDeps(env, mailerFor(env)), now, { daily: true });
          console.log(`health: ${report.ok ? 'ok' : report.checks.filter((c) => c.status === 'fail').map((c) => c.id).join(', ')}`);
          return;
        }
        await markCron(env.DB, now);
        const closed = await closeDueAuctions(env.DB, now, cryptoRng);
        if (closed) console.log(`closed ${closed} auction(s)`);
        const expired = await expireHandovers(env.DB, now);
        if (expired) console.log(`expired ${expired} handover offer(s)`);
        const sent = await deliverOutbox(env.DB, env, mailerFor(env), now);
        if (sent) console.log(`sent ${sent} email notice(s)`);
      })(),
    );
  },
} satisfies ExportedHandler<Env>;
