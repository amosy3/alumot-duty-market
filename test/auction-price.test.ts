// Each auction keeps its own opening price: the duty type's by default, or one staff set when opening it.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getPlatformProxy } from 'wrangler';
import { handleApi } from '../src/worker/api';
import { seededRng } from '../src/worker/engine';
import type { Env } from '../src/worker/env';
import { closeDueAuctions } from '../src/worker/services';
import type { AdminAuction, Dashboard, Lists, Me } from '../src/shared/types';

let env: Env;
let dispose: () => Promise<void>;
let clock = Date.parse('2026-12-01T08:00:00.000Z');
const rng = seededRng(5);
const iso = (ms: number) => new Date(ms).toISOString();

beforeAll(async () => {
  const proxy = await getPlatformProxy<Env>({ configPath: 'wrangler.jsonc', persist: false });
  env = { ...proxy.env, DEV_AUTH: '1', ADMIN_EMAILS: 'admin@test.com' } as Env;
  dispose = proxy.dispose;
});
afterAll(async () => dispose?.());

async function call<T = unknown>(who: string, method: string, path: string, body?: unknown) {
  const res = await handleApi(
    new Request(`http://localhost${path}`, {
      method,
      headers: { 'content-type': 'application/json', 'x-dev-email': who },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    env,
    { now: iso(clock), rng },
  );
  return { status: res.status, data: (await res.json()) as T };
}

const ADMIN = 'admin@test.com';
const USERS = ['a@test.com', 'b@test.com'];
const ids: Record<string, number> = {};
let lists: Lists;

const create = (dutyTypeId: number, openingPrice?: number | null) =>
  call<{ id: string }>(ADMIN, 'POST', '/api/admin/auctions', {
    dutyTypeId,
    title: 'בדיקה',
    description: '',
    dutyStart: null,
    dutyEnd: null,
    deadline: iso(clock + 3600_000),
    ...(openingPrice === undefined ? {} : { openingPrice }),
    poolUserIds: USERS.map((u) => ids[u]),
  });

describe('opening price per auction', () => {
  it('sets up', async () => {
    lists = (await call<Lists>(ADMIN, 'GET', '/api/lists')).data;
    for (const email of [ADMIN, ...USERS]) {
      await call(email, 'POST', '/api/register', {
        fullName: email.split('@')[0],
        branch: lists.branches[0].value,
        rank: lists.ranks[0].value,
        serviceStatus: lists.statuses[0].value,
        exemptionNote: '',
      });
      ids[email] = (await call<{ me: Me }>(email, 'GET', '/api/me')).data.me.id;
      if (email !== ADMIN) await call(ADMIN, 'POST', `/api/admin/users/${ids[email]}/approve`, { exemptionDutyTypeIds: [] });
    }
    await call(ADMIN, 'PATCH', `/api/admin/duty-types/${lists.dutyTypes[0].id}`, { openingPrice: 10 });
  });

  it('defaults to the duty type and accepts another price for one auction', async () => {
    const plain = await create(lists.dutyTypes[0].id);
    const custom = await create(lists.dutyTypes[0].id, 30);
    expect(plain.status).toBe(200);
    expect(custom.status).toBe(200);
    const auctions = (await call<AdminAuction[]>(ADMIN, 'GET', '/api/admin/auctions')).data;
    expect(auctions.find((a) => a.id === plain.data.id)?.openingPrice).toBe(10);
    expect(auctions.find((a) => a.id === custom.data.id)?.openingPrice).toBe(30);
    const open = (await call<Dashboard>(USERS[0], 'GET', '/api/dashboard')).data.open;
    expect(open.find((a) => a.id === custom.data.id)?.openingPrice).toBe(30);

    // Changing the type's default later does not touch auctions already open.
    await call(ADMIN, 'PATCH', `/api/admin/duty-types/${lists.dutyTypes[0].id}`, { openingPrice: 12 });
    const after = (await call<AdminAuction[]>(ADMIN, 'GET', '/api/admin/auctions')).data;
    expect(after.find((a) => a.id === plain.data.id)?.openingPrice).toBe(10);
  });

  it('a lottery with no price history uses the auction’s own opening price', async () => {
    clock += 2 * 3600_000;
    expect(await closeDueAuctions(env.DB, iso(clock), rng)).toBe(2);
    const auctions = (await call<AdminAuction[]>(ADMIN, 'GET', '/api/admin/auctions')).data;
    const prices = auctions.filter((a) => a.method === 'lottery').map((a) => a.price).sort();
    expect(prices).toEqual([10, 30]);
  });

  it('needs a price when the type has none', async () => {
    const noDefault = lists.dutyTypes[1].id;
    const r = await create(noDefault);
    expect(r.status).toBe(400);
    expect((r.data as { error: string }).error).toContain('מחיר פתיחה');
    expect((await create(noDefault, 8)).status).toBe(200);
    expect((await create(noDefault, -1)).status).toBe(400);
    expect((await create(noDefault, 2.5)).status).toBe(400);
  });
});
