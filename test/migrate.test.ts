// Upgrading a live database: a v1 database (what production has) must move to the latest schema without losing rows.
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

  await ensureSchema(db);

  const row = await db.prepare(`SELECT full_name, exemption_note FROM users WHERE email = 'a@b.c'`).first();
  expect(row).toEqual({ full_name: 'ותיק', exemption_note: '' });
  const version = await db.prepare(`SELECT value FROM meta WHERE key = 'schema_version'`).first<{ value: string }>();
  expect(version?.value).toBe(String(MIGRATIONS.length));
});
