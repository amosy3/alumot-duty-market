import type { AutoBid, CreateAuctionInput, RegisterInput } from '../shared/types';
import { devAuthEnabled, identify, type Identity } from './auth';
import type { UserRow } from './db';
import { cryptoRng, type Rng } from './engine';
import { HttpError, type Env } from './env';
import { type Mailer, mailSettings } from './mailer';
import { deliverOutbox, mailStatus, sendTestMail } from './notify';
import { ensureSchema } from './schema';
import * as handovers from './handovers';
import * as svc from './services';
import { confirmVerification, pendingVerifications, sendVerification, verifiedBySite, verifyManually } from './verify';
import { lastHealth, liveDeps, PUBLIC_MAX_AGE_MS, runHealth } from './health';
import { addReport, publicReports, staffReports } from './reports';
import { assertManagesAuction, assertManagesUser } from './scope';

type Level = 'public' | 'unverified' | 'identity' | 'active' | 'staff' | 'admin';

interface Ctx {
  req: Request;
  env: Env;
  db: D1Database;
  params: string[];
  ident: Identity | null;
  user: UserRow;
  now: string;
  rng: Rng;
  mailer: Mailer | null;
  body: <T = Record<string, unknown>>() => Promise<T>;
}

export interface ApiOptions {
  now?: string;
  rng?: Rng;
  /** Sends email; null when email is not set up. */
  mailer?: Mailer | null;
  /** Keeps work going after the response (the Worker's ctx.waitUntil). Without it, that work is awaited. */
  waitUntil?: (p: Promise<unknown>) => void;
}

interface Route {
  method: string;
  pattern: RegExp;
  level: Level;
  handler: (c: Ctx) => Promise<unknown>;
  /** The route may queue email notices: send them once it succeeds. */
  notifies: boolean;
}

const routes: Route[] = [];
const route = (method: string, path: string, level: Level, handler: Route['handler'], notifies = false) =>
  routes.push({ method, pattern: new RegExp(`^${path.replace(/:[a-z]+/g, '([^/]+)')}$`), level, handler, notifies });

const intParam = (c: Ctx, i = 0) => {
  const n = Number(c.params[i]);
  if (!Number.isInteger(n) || n <= 0) throw new HttpError(400, 'מזהה לא תקין');
  return n;
};
const ok = { ok: true };

// ---- public
route('GET', '/api/config', 'public', async (c) => ({
  firebase: { apiKey: c.env.FIREBASE_API_KEY, authDomain: c.env.FIREBASE_AUTH_DOMAIN, projectId: c.env.FIREBASE_PROJECT_ID },
  devAuth: devAuthEnabled(c.req, c.env),
  /** The address notices come from, so people can add it to their contacts. */
  mailFrom: mailSettings(c.env)?.user ?? null,
  /** For the connection check: how far the computer's clock is off. */
  serverTime: c.now,
}));

// What browsers report (errors, the connection check). Sent before or after signing in; read in full by staff, and
// without who sent it by anyone.
route('POST', '/api/report', 'public', async (c) => addReport(c.db, c.env, c.req, await c.body<Record<string, unknown>>(), c.now));
route('GET', '/api/reports/recent', 'public', async (c) => publicReports(c.db));

// The site's check of its own settings: public, so it can be read from anywhere, and run again at most every 10 minutes.
route('GET', '/api/health', 'public', async (c) => {
  const last = await lastHealth(c.db);
  if (last && Date.parse(c.now) - Date.parse(last.checkedAt) < PUBLIC_MAX_AGE_MS) return last;
  return runHealth(c.db, c.env, liveDeps(c.env, c.mailer), c.now);
});

// ---- signed in
route('GET', '/api/me', 'unverified', async (c) =>
  c.ident && !c.ident.emailVerified ? { emailVerified: false, me: null } : { emailVerified: true, me: await svc.toMe(c.db, c.user) },
);
route('POST', '/api/verify-email/send', 'unverified', async (c) => {
  const { auto } = await c.body<{ auto?: unknown }>();
  return sendVerification(c.db, c.env, c.mailer, c.ident!, { auto: auto === true, origin: new URL(c.req.url).origin }, c.now);
});
route('POST', '/api/verify-email/confirm', 'public', async (c) => confirmVerification(c.db, (await c.body<{ token?: unknown }>()).token, c.now));
route('GET', '/api/lists', 'identity', async (c) => svc.getLists(c.db));
route('POST', '/api/register', 'identity', async (c) => {
  await svc.register(c.db, c.user, await c.body<RegisterInput>(), c.now);
  return ok;
});

// ---- active users
route('GET', '/api/dashboard', 'active', async (c) => svc.dashboard(c.db, c.user, c.now));
route('POST', '/api/auctions/:id/bid', 'active', async (c) => {
  const { amount } = await c.body<{ amount: unknown }>();
  await svc.placeBid(c.db, c.user, c.params[0], amount, c.now);
  return svc.dashboard(c.db, c.user, c.now);
});
route('GET', '/api/history', 'active', async (c) => svc.history(c.db, c.user.id));
route('GET', '/api/auto-bids', 'active', async (c) => svc.getAutoBids(c.db, c.user.id));
route('GET', '/api/auctions/:id/prices', 'active', async (c) => svc.priceHistory(c.db, c.user, c.params[0]));
route('PUT', '/api/me/notifications', 'active', async (c) => {
  const { email } = await c.body<{ email: unknown }>();
  await svc.setNotifyEmail(c.db, c.user.id, email);
  return ok;
});
route('PUT', '/api/auto-bids', 'active', async (c) => {
  await svc.saveAutoBids(c.db, c.user.id, await c.body<AutoBid[]>());
  return svc.getAutoBids(c.db, c.user.id);
});

// ---- handovers: passing a duty on after the auction
route('GET', '/api/duties/:id/candidates', 'active', async (c) => handovers.candidates(c.db, c.user, c.params[0]));
route('POST', '/api/handovers', 'active', async (c) => handovers.offerHandover(c.db, c.user, await c.body(), c.now), true);
route(
  'POST',
  '/api/handovers/:id/accept',
  'active',
  async (c) => {
    await handovers.acceptHandover(c.db, c.user, intParam(c), c.now);
    return ok;
  },
  true,
);
route(
  'POST',
  '/api/handovers/:id/decline',
  'active',
  async (c) => {
    await handovers.declineHandover(c.db, c.user, intParam(c), c.now);
    return ok;
  },
  true,
);
route('POST', '/api/handovers/:id/cancel', 'active', async (c) => {
  await handovers.cancelHandover(c.db, c.user, intParam(c), c.now);
  return ok;
});

// ---- duty officers and admins
// An admin manages the whole organization. A duty officer manages the people and auctions of their own branch: every
// route on a person or an auction checks that first (see scope.ts). Shared settings and the site's tools are admin only.

/** The person in the path, once the caller may act on them. */
const managedUser = async (c: Ctx) => {
  const id = intParam(c);
  await assertManagesUser(c.db, c.user, id);
  return id;
};
/** The auction in the path, once the caller may manage it. */
const managedAuction = async (c: Ctx) => {
  await assertManagesAuction(c.db, c.user, c.params[0]);
  return c.params[0];
};

route('GET', '/api/admin/users', 'staff', async (c) => svc.adminUsers(c.db, c.user));
route('POST', '/api/admin/users/:id/approve', 'staff', async (c) => {
  await svc.approveUser(c.db, c.user, await managedUser(c), await c.body<svc.UserDetailsInput>(), c.now);
  return ok;
});
route('POST', '/api/admin/users/:id/reject', 'staff', async (c) => {
  await svc.rejectUser(c.db, await managedUser(c));
  return ok;
});
route('PATCH', '/api/admin/users/:id', 'staff', async (c) => {
  await svc.updateUser(c.db, c.user, await managedUser(c), await c.body());
  return ok;
});
route('POST', '/api/admin/users/:id/leave', 'staff', async (c) => {
  await svc.leaveUser(c.db, c.user, await managedUser(c), c.now);
  return ok;
});
route('POST', '/api/admin/users/:id/adjust', 'staff', async (c) => {
  const id = await managedUser(c);
  const { amount, note } = await c.body<{ amount: unknown; note: unknown }>();
  await svc.adjustBalance(c.db, c.user, id, amount, note, c.now);
  return ok;
});
route('POST', '/api/admin/users/:id/role', 'admin', async (c) => {
  const { role } = await c.body<{ role: unknown }>();
  await svc.setRole(c.db, intParam(c), role);
  return ok;
});

// Lists, duty types and opening prices are shared by every branch: an admin sets them.
route('POST', '/api/admin/lists', 'admin', async (c) => {
  const { kind, value } = await c.body<{ kind: unknown; value: unknown }>();
  await svc.addListValue(c.db, kind, value);
  return svc.getLists(c.db);
});
route('DELETE', '/api/admin/lists/:id', 'admin', async (c) => {
  await svc.deleteListValue(c.db, intParam(c));
  return svc.getLists(c.db);
});
route('POST', '/api/admin/duty-types', 'admin', async (c) => {
  await svc.addDutyType(c.db, await c.body());
  return svc.getLists(c.db);
});
route('PATCH', '/api/admin/duty-types/:id', 'admin', async (c) => {
  await svc.updateDutyType(c.db, intParam(c), await c.body());
  return svc.getLists(c.db);
});

// Pool lists a duty manager keeps for themselves: { name, dutyTypeId, userIds }.
route('GET', '/api/admin/pool-lists', 'staff', async (c) => svc.myPoolLists(c.db, c.user));
route('POST', '/api/admin/pool-lists', 'staff', async (c) => svc.createPoolList(c.db, c.user, await c.body(), c.now));
route('PUT', '/api/admin/pool-lists/:id', 'staff', async (c) => svc.updatePoolList(c.db, c.user, intParam(c), await c.body(), c.now));
route('DELETE', '/api/admin/pool-lists/:id', 'staff', async (c) => {
  await svc.deletePoolList(c.db, c.user, intParam(c));
  return ok;
});

route('GET', '/api/admin/auctions', 'staff', async (c) => svc.adminAuctions(c.db, c.user));
route('PUT', '/api/admin/auctions/:id/bids/:user', 'staff', async (c) => {
  const id = await managedAuction(c);
  await svc.staffSetBid(c.db, c.user, id, intParam(c, 1), await c.body<{ amount?: unknown; reason?: unknown }>(), c.now);
  return ok;
});
// Mark someone in an open auction's pool as unable to win it, or clear the mark: { noWin, note }.
route('PUT', '/api/admin/auctions/:id/pool/:user', 'staff', async (c) => {
  const id = await managedAuction(c);
  await svc.setNoWin(c.db, c.user, id, intParam(c, 1), await c.body<{ noWin?: unknown; note?: unknown }>(), c.now);
  return ok;
});
// { ...the auction, branch }: an officer's auctions are in their branch; an admin picks one, or the whole organization.
route('POST', '/api/admin/auctions', 'staff', async (c) => svc.createAuction(c.db, c.user, await c.body<CreateAuctionInput>(), c.now, c.rng), true);
route(
  'POST',
  '/api/admin/auctions/:id/pool',
  'staff',
  async (c) => {
    const id = await managedAuction(c);
    const { add, remove, allowExempt } = await c.body<{ add: unknown; remove: unknown; allowExempt?: unknown }>();
    await svc.editPool(c.db, c.user, id, add, remove, c.now, allowExempt === true);
    return ok;
  },
  true,
);
route(
  'POST',
  '/api/admin/auctions/:id/close',
  'staff',
  async (c) => {
    await svc.closeAuction(c.db, await managedAuction(c), c.now, c.rng, { early: true, actorId: c.user.id });
    return ok;
  },
  true,
);
route(
  'POST',
  '/api/admin/auctions/:id/cancel',
  'staff',
  async (c) => {
    await svc.cancelAuction(c.db, await managedAuction(c), c.now);
    return ok;
  },
  true,
);
route(
  'POST',
  '/api/admin/auctions/:id/void',
  'staff',
  async (c) => {
    const id = await managedAuction(c);
    const { note } = await c.body<{ note: unknown }>();
    await svc.voidAuction(c.db, c.user, id, note, c.now);
    return ok;
  },
  true,
);

route(
  'POST',
  '/api/admin/auctions/:id/reassign',
  'staff',
  async (c) => {
    const id = await managedAuction(c);
    // seat: which place to move, when the auction had several winners (left out = 1).
    const { userId, seat } = await c.body<{ userId: unknown; seat?: unknown }>();
    await handovers.reassignDuty(c.db, c.user, id, seat, userId, c.now);
    return ok;
  },
  true,
);
// The handover's auction is checked inside: only whoever manages it can undo it.
route(
  'POST',
  '/api/admin/handovers/:id/undo',
  'staff',
  async (c) => {
    await handovers.undoHandover(c.db, c.user, intParam(c), c.now);
    return ok;
  },
  true,
);

// The site's own tools: email, its check of the settings, and what browsers reported.
route('GET', '/api/admin/mail', 'admin', async (c) => mailStatus(c.db, c.env, c.now));
route('GET', '/api/admin/health', 'admin', async (c) => lastHealth(c.db));
route('GET', '/api/admin/reports', 'admin', async (c) => staffReports(c.db));
route('POST', '/api/admin/health', 'admin', async (c) => runHealth(c.db, c.env, liveDeps(c.env, c.mailer), c.now, { probe: true }));
// Sign-ups not verified yet belong to no branch: any duty officer may confirm an address for someone they know.
route('GET', '/api/admin/verifications', 'staff', async (c) => pendingVerifications(c.db, c.now));
route('POST', '/api/admin/verifications/:uid/verify', 'staff', async (c) => {
  await verifyManually(c.db, c.user.id, c.params[0], c.now);
  return ok;
});
route('POST', '/api/admin/mail/test', 'admin', async (c) => {
  await sendTestMail(c.env, c.mailer, { email: c.user.email, name: c.user.full_name ?? '' }, c.now);
  return ok;
});

route('GET', '/api/admin/analytics', 'staff', async (c) => svc.analytics(c.db, c.user));
route('GET', '/api/admin/ledger', 'staff', async (c) => svc.allLedger(c.db, c.user));
route('GET', '/api/admin/export/ledger.csv', 'staff', async (c) => csvResponse(await svc.ledgerCsv(c.db, c.user), 'ledger.csv'));
route('GET', '/api/admin/export/users.csv', 'staff', async (c) => csvResponse(await svc.usersCsv(c.db, c.user), 'users.csv'));

function csvResponse(body: string, name: string): Response {
  return new Response(body, {
    headers: { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="${name}"` },
  });
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

export async function handleApi(req: Request, env: Env, opts: ApiOptions = {}): Promise<Response> {
  const url = new URL(req.url);
  const match = routes
    .map((r) => ({ r, m: req.method === r.method ? url.pathname.match(r.pattern) : null }))
    .find((x) => x.m);
  if (!match || !match.m) return json({ error: 'לא נמצא' }, 404);
  const { r, m } = match;

  try {
    await ensureSchema(env.DB);
    const now = opts.now ?? new Date().toISOString();
    const ctx: Ctx = {
      req,
      env,
      db: env.DB,
      params: m.slice(1).map(decodeURIComponent),
      ident: null,
      user: null as unknown as UserRow,
      now,
      rng: opts.rng ?? cryptoRng,
      mailer: opts.mailer ?? null,
      body: async <T>() => {
        try {
          return (await req.json()) as T;
        } catch {
          throw new HttpError(400, 'גוף הבקשה לא תקין');
        }
      },
    };

    if (r.level !== 'public') {
      let ident = await identify(req, env);
      if (!ident) throw new HttpError(401, 'צריך להתחבר');
      // An address confirmed through the site's own link counts as verified, like one Firebase verified.
      if (!ident.emailVerified && (await verifiedBySite(env.DB, ident))) ident = { ...ident, emailVerified: true };
      ctx.ident = ident;
      if (!ident.emailVerified) {
        if (r.level !== 'unverified') throw new HttpError(403, 'צריך לאמת את כתובת המייל');
      } else {
        ctx.user = await svc.loadOrCreateUser(env, ident, now);
        const u = ctx.user;
        const active = u.status === 'active';
        if (r.level === 'active' && !active) throw new HttpError(403, 'החשבון עדיין לא אושר');
        if (r.level === 'staff' && !(active && (u.role === 'officer' || u.role === 'admin'))) throw new HttpError(403, 'אין הרשאה');
        if (r.level === 'admin' && !(active && u.role === 'admin')) throw new HttpError(403, 'רק מנהל יכול לעשות את זה');
      }
    }

    const result = await r.handler(ctx);
    if (r.notifies) {
      const delivery = deliverOutbox(env.DB, env, ctx.mailer, now).catch((err) => console.error('email delivery failed', err));
      if (opts.waitUntil) opts.waitUntil(delivery);
      else await delivery;
    }
    return result instanceof Response ? result : json(result);
  } catch (err) {
    if (err instanceof HttpError) return json({ error: err.message }, err.status);
    console.error(err);
    return json({ error: 'שגיאה בשרת' }, 500);
  }
}
