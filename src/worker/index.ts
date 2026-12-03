import { handleApi } from './api';
import { cryptoRng } from './engine';
import type { Env } from './env';
import { ensureSchema } from './schema';
import { closeDueAuctions } from './services';

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname.startsWith('/api/')) return handleApi(req, env);
    // Everything else is the web app, served from ./dist by the assets setting in wrangler.jsonc.
    return new Response('Not found', { status: 404 });
  },

  async scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(
      (async () => {
        await ensureSchema(env.DB);
        const closed = await closeDueAuctions(env.DB, new Date().toISOString(), cryptoRng);
        if (closed) console.log(`closed ${closed} auction(s)`);
      })(),
    );
  },
} satisfies ExportedHandler<Env>;
