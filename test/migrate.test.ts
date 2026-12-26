// Upgrading a live database: rows written under older schemas must survive every step to the latest one.
import { afterAll, beforeAll, expect, it } from 'vitest';
import { getPlatformProxy } from 'wrangler';
import { ensureSchema, MIGRATIONS } from '../src/worker/schema';
import type { Env } from '../src/worker/env';

let db: D1Database;
let dispose: () => Promise<void>;

beforeAll(async () => {
  const proxy = await getPlatformProxy<Env>({ configPath: 'wrangler.jsonc', persist: false });
  db = proxy.env.DB;
  dispose = proxy.dispose;
});
afterAll(async () => dispose?.());

it('upgrades a v1 database in place', async () => {
  await db.batch([
    ...MIGRATIONS[0].map((s) => db.prepare(s)),
    db.prepare(`INSERT INTO meta (key, value) VALUES ('schema_version', '1')`),
  ]);
  await db
    .prepare(`INSERT INTO users (auth_uid, email, full_name, role, status, created_at) VALUES ('u1', 'a@b.c', 'ותיק', 'user', 'active', '2026-11-01T00:00:00.000Z')`)
    .run();

  await db.batch([
    db.prepare(`INSERT INTO duty_types (name) VALUES ('מטבח')`),
    db.prepare(
      `INSERT INTO auctions (id, duty_type_id, title, deadline, status, winner_id, price_cents, created_at)
       VALUES ('a1', 1, 'מטבח', '2026-11-02T00:00:00.000Z', 'closed', 1, 1500, '2026-11-01T00:00:00.000Z')`,
    ),
    db.prepare(`INSERT INTO ledger (id, user_id, amount_cents, kind, auction_id, created_at) VALUES (7, 1, 1500, 'win', 'a1', '2026-11-02T00:00:00.000Z')`),
  ]);
  // Production is at v5 by now; add what v2–v5 brought, and an email still waiting, before the last step.
  for (const v of [1, 2, 3, 4]) await db.batch(MIGRATIONS[v].map((s) => db.prepare(s)));
  await db.batch([
    db.prepare(
      `INSERT INTO auctions (id, duty_type_id, title, deadline, status, created_at, opening_price_cents)
       VALUES ('a2', 1, 'פתוח', '2026-12-30T00:00:00.000Z', 'open', '2026-12-01T00:00:00.000Z', 2000)`,
    ),
    db.prepare(`INSERT INTO auction_pool (auction_id, user_id) VALUES ('a2', 1)`),
    // For v17: two auctions with people from branches, one all from one branch and one mixed.
    db.prepare(
      `INSERT INTO users (auth_uid, email, full_name, branch, role, status, created_at) VALUES
         ('u2', 'b@b.c', 'פרדס 1', 'פרדס', 'user', 'active', '2026-11-01T00:00:00.000Z'),
         ('u3', 'c@b.c', 'פרדס 2', 'פרדס', 'user', 'active', '2026-11-01T00:00:00.000Z'),
         ('u4', 'd@b.c', 'לשכה 1', 'לשכה', 'user', 'active', '2026-11-01T00:00:00.000Z')`,
    ),
    db.prepare(
      `INSERT INTO auctions (id, duty_type_id, title, deadline, status, created_at) VALUES
         ('a3', 1, 'ענפי', '2026-12-30T00:00:00.000Z', 'open', '2026-12-01T00:00:00.000Z'),
         ('a4', 1, 'מעורב', '2026-12-30T00:00:00.000Z', 'open', '2026-12-01T00:00:00.000Z')`,
    ),
    db.prepare(`INSERT INTO auction_pool (auction_id, user_id) VALUES ('a3', 2), ('a3', 3), ('a4', 2), ('a4', 4)`),
    db.prepare(`INSERT INTO bids (auction_id, user_id, amount, source, updated_at) VALUES ('a2', 1, 75, 'manual', '2026-12-01T00:00:00.000Z')`),
    db.prepare(`UPDATE meta SET value = '5' WHERE key = 'schema_version'`),
    db.prepare(
      `INSERT INTO outbox (id, dedupe, kind, auction_id, created_at, next_at, done_to)
       VALUES (3, 'closed:a1', 'closed', 'a1', '2026-11-02T00:00:00.000Z', '2026-11-02T00:00:00.000Z', '[1]')`,
    ),
  ]);

  await ensureSchema(db);

  const row = await db.prepare(`SELECT full_name, exemption_note FROM users WHERE email = 'a@b.c'`).first();
  expect(row).toEqual({ full_name: 'ותיק', exemption_note: '' });
  const version = await db.prepare(`SELECT value FROM meta WHERE key = 'schema_version'`).first<{ value: string }>();
  expect(version?.value).toBe(String(MIGRATIONS.length));

  // v6 rebuilt the ledger and the outbox: every row keeps its id, and ids keep counting up.
  expect(await db.prepare(`SELECT id, user_id, amount_cents, kind, auction_id, handover_id FROM ledger`).all().then((r) => r.results)).toEqual([
    { id: 7, user_id: 1, amount_cents: 1500, kind: 'win', auction_id: 'a1', handover_id: null },
  ]);
  expect(await db.prepare(`SELECT id, dedupe, status, done_to, handover_id FROM outbox`).first()).toEqual({
    id: 3,
    dedupe: 'closed:a1',
    status: 'pending',
    done_to: '[1]',
    handover_id: null,
  });
  const next = await db
    .prepare(`INSERT INTO ledger (user_id, amount_cents, kind, auction_id, created_at) VALUES (1, -500, 'handover', 'a1', '2026-12-01T00:00:00.000Z') RETURNING id`)
    .first<{ id: number }>();
  expect(next?.id).toBe(8);
  expect(await db.prepare(`SELECT assignee_id FROM auctions WHERE id = 'a1'`).first()).toEqual({ assignee_id: null });
  // v9: the opening price is the cap, also for a bid placed before it was.
  expect(await db.prepare(`SELECT amount FROM bids WHERE auction_id = 'a2'`).first()).toEqual({ amount: 20 });
  expect(await db.prepare(`SELECT exempt_ok FROM auction_pool WHERE auction_id = 'a2'`).first()).toEqual({ exempt_ok: 0 });
  const indexes = await db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('ledger_user', 'ledger_auction', 'outbox_pending', 'handovers_one_open') ORDER BY name`)
    .all<{ name: string }>();
  expect(indexes.results.map((r) => r.name)).toEqual(['handovers_one_open', 'ledger_auction', 'ledger_user', 'outbox_pending']);
  // v15: results moved to places. The old auction's winner and price became its place 1; open auctions have one winner.
  expect(await db.prepare(`SELECT auction_id, seat, method, winner_id, assignee_id, price_cents FROM auction_seats`).all().then((r) => r.results)).toEqual([
    { auction_id: 'a1', seat: 1, method: 'auction', winner_id: 1, assignee_id: null, price_cents: 1500 },
  ]);
  expect(await db.prepare(`SELECT seats FROM auctions WHERE id = 'a2'`).first()).toEqual({ seats: 1 });
  expect(await db.prepare(`SELECT sql FROM sqlite_master WHERE name = 'handovers_one_open'`).first<{ sql: string }>().then((r) => r?.sql)).toContain(
    '(auction_id, seat)',
  );
  // v17: an auction whose pool is all from one branch belongs to it; mixed, without a branch, or empty: the whole organization.
  expect(await db.prepare(`SELECT id, branch FROM auctions ORDER BY id`).all().then((r) => r.results)).toEqual([
    { id: 'a1', branch: null },
    { id: 'a2', branch: null },
    { id: 'a3', branch: 'פרדס' },
    { id: 'a4', branch: null },
  ]);
});
