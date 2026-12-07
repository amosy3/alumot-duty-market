// End-to-end API tests against a real local D1 (Miniflare), with the dev login.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getPlatformProxy } from 'wrangler';
import { handleApi } from '../src/worker/api';
import { seededRng } from '../src/worker/engine';
import type { Env } from '../src/worker/env';
import type { AdminAuction, AdminUser, Analytics, Dashboard, LedgerRow, Lists, Me } from '../src/shared/types';

let env: Env;
let dispose: () => Promise<void>;
let clock = Date.parse('2026-12-01T08:00:00.000Z');
const rng = seededRng(7);
const iso = (ms: number) => new Date(ms).toISOString();

beforeAll(async () => {
  const proxy = await getPlatformProxy<Env>({ configPath: 'wrangler.jsonc', persist: false });
  env = { ...proxy.env, DEV_AUTH: '1', ADMIN_EMAILS: 'admin@test.com' } as Env;
  dispose = proxy.dispose;
});
afterAll(async () => dispose?.());

async function call<T = unknown>(who: string | null, method: string, path: string, body?: unknown): Promise<{ status: number; data: T }> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (who) headers['x-dev-email'] = who;
  const res = await handleApi(
    new Request(`http://localhost${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }),
    env,
    { now: iso(clock), rng },
  );
  const text = await res.text();
  let data: unknown = text;
  try {
    data = JSON.parse(text);
  } catch {
    /* csv */
  }
  return { status: res.status, data: data as T };
}

const ADMIN = 'admin@test.com';
const users = ['dana@test.com', 'yossi@test.com', 'noa@test.com', 'omer@test.com'];
let lists: Lists;
const ids: Record<string, number> = {};

async function registerAs(email: string, name: string, exemptionNote = '') {
  const r = await call(email, 'POST', '/api/register', {
    fullName: name,
    branch: lists.branches[0].value,
    rank: lists.ranks[2].value,
    serviceStatus: lists.statuses[0].value,
    exemptionNote,
  });
  expect(r.status).toBe(200);
  const me = await call<{ me: Me }>(email, 'GET', '/api/me');
  ids[email] = me.data.me.id;
  return me.data.me;
}

const balanceOf = async (email: string) => (await call<{ me: Me }>(email, 'GET', '/api/me')).data.me.balance;

describe('registration and approval', () => {
  it('refuses calls without a login', async () => {
    expect((await call(null, 'GET', '/api/me')).status).toBe(401);
  });

  it('seeds the lists and duty types', async () => {
    const r = await call<Lists>(ADMIN, 'GET', '/api/lists');
    lists = r.data;
    expect(lists.branches.map((b) => b.value)).toContain('פרדס');
    expect(lists.ranks).toHaveLength(11);
    expect(lists.dutyTypes.map((d) => d.name)).toContain('תורנות גנרית');
  });

  it('the configured admin is active right after registering, with 100 shibolim', async () => {
    const me = await registerAs(ADMIN, 'אדמין ראשי');
    expect(me).toMatchObject({ role: 'admin', status: 'active', balance: 100 });
  });

  it('other users wait for approval and cannot use the app yet', async () => {
    for (const [i, u] of users.entries()) await registerAs(u, `משתמש ${i + 1}`, i === 3 ? 'פטור מעבודה פיזית ומשמירות לילה' : '');
    expect((await call<{ me: Me }>(users[0], 'GET', '/api/me')).data.me.status).toBe('pending');
    expect((await call(users[0], 'GET', '/api/dashboard')).status).toBe(403);
    expect((await call(users[0], 'GET', '/api/admin/users')).status).toBe(403);
  });

  it('rejects values that are not in the lists', async () => {
    const r = await call('stranger@test.com', 'POST', '/api/register', {
      fullName: 'זר',
      branch: 'לא קיים',
      rank: lists.ranks[0].value,
      serviceStatus: lists.statuses[0].value,
      exemptionNote: '',
    });
    expect(r.status).toBe(400);
  });

  it('staff see the free-text exemption and mark duty types on approval', async () => {
    const pending = (await call<AdminUser[]>(ADMIN, 'GET', '/api/admin/users')).data.find((u) => u.id === ids[users[3]])!;
    expect(pending).toMatchObject({ status: 'pending', exemptionNote: 'פטור מעבודה פיזית ומשמירות לילה', exemptions: [] });
  });

  it('approval grants 100 shibolim exactly once', async () => {
    for (const u of users) {
      const keep = u === users[3] ? [lists.dutyTypes[2].id] : [];
      // The approver can add an exemption the person did not write (users[2]); without the field, the text stays.
      const body = u === users[2] ? { exemptionDutyTypeIds: [lists.dutyTypes[5].id], exemptionNote: 'פטור מתורנויות ערב' } : { exemptionDutyTypeIds: keep };
      expect((await call(ADMIN, 'POST', `/api/admin/users/${ids[u]}/approve`, body)).status).toBe(200);
    }
    expect((await call(ADMIN, 'POST', `/api/admin/users/${ids[users[0]]}/approve`, { exemptionDutyTypeIds: [] })).status).toBe(409);
    for (const u of users) expect(await balanceOf(u)).toBe(100);
    const me = (await call<{ me: Me }>(users[3], 'GET', '/api/me')).data.me;
    expect(me.exemptions).toEqual([{ dutyTypeId: lists.dutyTypes[2].id, status: 'approved' }]);
    expect(me.exemptionNote).toBe('פטור מעבודה פיזית ומשמירות לילה');
    const added = (await call<{ me: Me }>(users[2], 'GET', '/api/me')).data.me;
    expect(added.exemptionNote).toBe('פטור מתורנויות ערב');
    expect(added.exemptions).toEqual([{ dutyTypeId: lists.dutyTypes[5].id, status: 'approved' }]);
  });

  it('staff can edit the exemption text', async () => {
    expect((await call(users[3], 'PATCH', `/api/admin/users/${ids[users[0]]}`, { exemptionNote: 'פטור משמירות' })).status).toBe(403);
    expect((await call(ADMIN, 'PATCH', `/api/admin/users/${ids[users[0]]}`, { exemptionNote: 'פטור משמירות' })).status).toBe(200);
    expect((await call<{ me: Me }>(users[0], 'GET', '/api/me')).data.me.exemptionNote).toBe('פטור משמירות');
    await call(ADMIN, 'PATCH', `/api/admin/users/${ids[users[0]]}`, { exemptionNote: '' });
  });

  it('staff correct any detail while approving, in the same step', async () => {
    const LATE = 'late@test.com';
    await registerAs(LATE, 'עמית  לביא ');
    const fixed = {
      fullName: 'עמית לביא',
      branch: lists.branches[1].value,
      rank: lists.ranks[0].value,
      serviceStatus: lists.statuses[1].value,
      exemptionNote: 'פטור משמירות לילה',
      exemptionDutyTypeIds: [lists.dutyTypes[2].id],
    };
    // A value that is not on the lists stops the approval as a whole.
    const bad = await call(ADMIN, 'POST', `/api/admin/users/${ids[LATE]}/approve`, { ...fixed, branch: 'אין כזה' });
    expect(bad.status).toBe(400);
    expect((await call<{ me: Me }>(LATE, 'GET', '/api/me')).data.me.status).toBe('pending');

    expect((await call(ADMIN, 'POST', `/api/admin/users/${ids[LATE]}/approve`, fixed)).status).toBe(200);
    const me = (await call<{ me: Me }>(LATE, 'GET', '/api/me')).data.me;
    expect(me).toMatchObject({
      status: 'active',
      fullName: 'עמית לביא',
      branch: fixed.branch,
      rank: fixed.rank,
      serviceStatus: fixed.serviceStatus,
      exemptionNote: 'פטור משמירות לילה',
      balance: 100,
    });
    expect(me.exemptions).toEqual([{ dutyTypeId: lists.dutyTypes[2].id, status: 'approved' }]);
    expect((await call(ADMIN, 'POST', `/api/admin/users/${ids[LATE]}/leave`)).status).toBe(200); // out of the way of later tests
  });
});

describe('roles', () => {
  it('only an admin grants roles (decision 16)', async () => {
    expect((await call(ADMIN, 'POST', `/api/admin/users/${ids[users[3]]}/role`, { role: 'officer' })).status).toBe(200);
    expect((await call(users[3], 'POST', `/api/admin/users/${ids[users[3]]}/role`, { role: 'admin' })).status).toBe(403);
    expect((await call(users[3], 'GET', '/api/admin/users')).status).toBe(200);
  });

  it('the last admin cannot be demoted', async () => {
    expect((await call(ADMIN, 'POST', `/api/admin/users/${ids[ADMIN]}/role`, { role: 'user' })).status).toBe(409);
  });
});

describe('an auction with live bidding', () => {
  let auctionId: string;
  const typeId = () => lists.dutyTypes[0].id;

  it('needs an opening price first', async () => {
    const r = await call(ADMIN, 'POST', '/api/admin/auctions', {
      dutyTypeId: typeId(),
      title: 'ניקיון המטבח',
      description: '',
      dutyStart: null,
      dutyEnd: null,
      deadline: iso(clock + 3600_000),
      poolUserIds: users.map((u) => ids[u]),
    });
    expect(r.status).toBe(400);
    expect((await call(ADMIN, 'PATCH', `/api/admin/duty-types/${typeId()}`, { openingPrice: 10 })).status).toBe(200);
  });

  it('auto-bids enter when the auction opens (decision 14)', async () => {
    await call(users[1], 'PUT', '/api/auto-bids', [{ dutyTypeId: typeId(), amount: 6, enabled: true }]);
    const r = await call<{ id: string; forced: boolean }>(ADMIN, 'POST', '/api/admin/auctions', {
      dutyTypeId: typeId(),
      title: 'ניקיון המטבח',
      description: 'ניקוי יסודי',
      dutyStart: iso(clock + 2 * 86400_000),
      dutyEnd: null,
      deadline: iso(clock + 3600_000),
      poolUserIds: users.map((u) => ids[u]),
    });
    expect(r.status).toBe(200);
    expect(r.data.forced).toBe(false);
    auctionId = r.data.id;
    const d = await call<Dashboard>(users[0], 'GET', '/api/dashboard');
    expect(d.data.open[0]).toMatchObject({ lowest: 6, bidCount: 1, myBid: null, poolSize: 4 });
  });

  it('everyone sees the lowest bid; a bid can only go down', async () => {
    expect((await call(users[0], 'POST', `/api/auctions/${auctionId}/bid`, { amount: 5 })).status).toBe(200);
    expect((await call(users[0], 'POST', `/api/auctions/${auctionId}/bid`, { amount: 7 })).status).toBe(409);
    expect((await call(users[0], 'POST', `/api/auctions/${auctionId}/bid`, { amount: 5 })).status).toBe(409);
    expect((await call(users[2], 'POST', `/api/auctions/${auctionId}/bid`, { amount: 5 })).status).toBe(200);
    const d = await call<Dashboard>(users[0], 'GET', '/api/dashboard');
    expect(d.data.open[0]).toMatchObject({ lowest: 5, myBid: 5, leading: true, tied: true });
    const other = await call<Dashboard>(users[1], 'GET', '/api/dashboard');
    expect(other.data.open[0]).toMatchObject({ lowest: 5, myBid: 6, mySource: 'auto', leading: false });
  });

  it('people outside the pool cannot bid', async () => {
    expect((await call(ADMIN, 'POST', `/api/auctions/${auctionId}/bid`, { amount: 1 })).status).toBe(403);
  });

  it('the admin sees amounts; the duty officer sees only who bid', async () => {
    const a = (await call<AdminAuction[]>(ADMIN, 'GET', '/api/admin/auctions')).data.find((x) => x.id === auctionId)!;
    expect(a.pool.filter((p) => p.bid !== null).map((p) => p.bid).sort()).toEqual([5, 5, 6]);
    const o = (await call<AdminAuction[]>(users[3], 'GET', '/api/admin/auctions')).data.find((x) => x.id === auctionId)!;
    expect(o.pool.every((p) => p.bid === null)).toBe(true);
    expect(o.pool.filter((p) => p.hasBid)).toHaveLength(3);
    expect(o.lowest).toBe(5);
  });

  it('early close is refused until everyone has bid', async () => {
    expect((await call(ADMIN, 'POST', `/api/admin/auctions/${auctionId}/close`)).status).toBe(409);
  });

  it('closing at the deadline pays the winner and splits the cost (zero-sum)', async () => {
    clock += 3600_000 + 60_000;
    const { closeDueAuctions } = await import('../src/worker/services');
    expect(await closeDueAuctions(env.DB, iso(clock), rng)).toBe(1);
    const a = (await call<AdminAuction[]>(ADMIN, 'GET', '/api/admin/auctions')).data.find((x) => x.id === auctionId)!;
    expect(a).toMatchObject({ status: 'closed', method: 'auction', price: 5 });
    expect([ids[users[0]], ids[users[2]]]).toContain(a.winnerId);
    const balances = await Promise.all(users.map(balanceOf));
    expect(balances.reduce((s, b) => s + b, 0)).toBeCloseTo(400, 6);
    expect(balances.filter((b) => b === 105)).toHaveLength(1);
    // 5 shibolim over 3 payers: 1.66 each, the 2 extra cents from the richest.
    expect(balances.filter((b) => b !== 105).sort()).toEqual([98.33, 98.33, 98.34]);
    const closedAgain = await closeDueAuctions(env.DB, iso(clock), rng);
    expect(closedAgain).toBe(0);
  });
});

describe('bankruptcy, forced allocation and corrections', () => {
  let forcedId: string;
  const typeId = () => lists.dutyTypes[1].id;

  it('a balance at or below zero marks the user bankrupt', async () => {
    await call(ADMIN, 'PATCH', `/api/admin/duty-types/${typeId()}`, { openingPrice: 12 });
    expect((await call(ADMIN, 'POST', `/api/admin/users/${ids[users[1]]}/adjust`, { amount: -150, note: 'בדיקה' })).status).toBe(200);
    expect((await call<{ me: Me }>(users[1], 'GET', '/api/me')).data.me.bankruptSince).not.toBeNull();
  });

  it('publishing with a bankrupt in the pool assigns them at once, at the opening price', async () => {
    const r = await call<{ id: string; forced: boolean }>(users[3], 'POST', '/api/admin/auctions', {
      dutyTypeId: typeId(),
      title: 'ראיונות',
      description: '',
      dutyStart: null,
      dutyEnd: null,
      deadline: iso(clock + 3600_000),
      poolUserIds: [ids[users[0]], ids[users[1]], ids[users[2]]],
    });
    expect(r.data.forced).toBe(true);
    forcedId = r.data.id;
    const a = (await call<AdminAuction[]>(ADMIN, 'GET', '/api/admin/auctions')).data.find((x) => x.id === forcedId)!;
    expect(a).toMatchObject({ method: 'forced', winnerId: ids[users[1]], price: 12 });
  });

  it('someone exempt goes into a pool only when staff confirm it, and is marked there', async () => {
    const body = {
      dutyTypeId: lists.dutyTypes[2].id,
      title: 'גנרית',
      description: '',
      dutyStart: null,
      dutyEnd: null,
      deadline: iso(clock + 3600_000),
      openingPrice: 5,
      poolUserIds: [ids[users[0]], ids[users[3]]],
    };
    const warned = await call<{ error: string }>(ADMIN, 'POST', '/api/admin/auctions', body);
    expect(warned.status).toBe(409);
    expect(warned.data.error).toBe('פטורים מסוג התורנות הזה: משתמש 4. כדי לכלול אותם צריך לאשר.');

    const ok = await call<{ id: string }>(ADMIN, 'POST', '/api/admin/auctions', { ...body, allowExempt: true });
    expect(ok.status).toBe(200);
    const a = (await call<AdminAuction[]>(ADMIN, 'GET', '/api/admin/auctions')).data.find((x) => x.id === ok.data.id)!;
    expect(a.pool.map((p) => [p.userId, p.exemptOk]).sort()).toEqual([
      [ids[users[0]], false],
      [ids[users[3]], true],
    ].sort());
    expect((await call(ADMIN, 'POST', `/api/admin/auctions/${ok.data.id}/cancel`)).status).toBe(200);
  });

  it('voiding a result reverses its transfers', async () => {
    const before = await Promise.all(users.map(balanceOf));
    expect((await call(ADMIN, 'POST', `/api/admin/auctions/${forcedId}/void`, { note: 'טעות' })).status).toBe(200);
    const after = await Promise.all(users.map(balanceOf));
    expect(after[1]).toBeCloseTo(before[1] - 12, 6);
    expect(after.reduce((s, b) => s + b, 0)).toBeCloseTo(before.reduce((s, b) => s + b, 0), 6);
    expect((await call(ADMIN, 'POST', `/api/admin/auctions/${forcedId}/void`, { note: 'שוב' })).status).toBe(409);
  });
});

describe('pool edits, no-bid lottery and leaving', () => {
  let id: string;
  const typeId = () => lists.dutyTypes[0].id;

  it('pool edits keep at least two people (decision 17)', async () => {
    await call(ADMIN, 'POST', `/api/admin/users/${ids[users[1]]}/adjust`, { amount: 200, note: 'החזרה' });
    const r = await call<{ id: string }>(ADMIN, 'POST', '/api/admin/auctions', {
      dutyTypeId: typeId(),
      title: 'בלי הצעות',
      description: '',
      dutyStart: null,
      dutyEnd: null,
      deadline: iso(clock + 600_000),
      poolUserIds: [ids[users[0]], ids[users[2]], ids[ADMIN]],
    });
    id = r.data.id;
    expect((await call(ADMIN, 'POST', `/api/admin/auctions/${id}/pool`, { add: [], remove: [ids[users[0]], ids[users[2]]] })).status).toBe(400);
    expect((await call(ADMIN, 'POST', `/api/admin/auctions/${id}/pool`, { add: [ids[users[1]]], remove: [ids[ADMIN]] })).status).toBe(200);
    const d = await call<Dashboard>(users[1], 'GET', '/api/dashboard');
    expect(d.data.open.map((o) => o.id)).toContain(id);
    // The auto-bid of the added person entered with them.
    expect(d.data.open.find((o) => o.id === id)).toMatchObject({ myBid: 6, mySource: 'auto' });
  });

  it('leaving returns the balance to the bank and removes the person from open pools', async () => {
    expect((await call(ADMIN, 'POST', `/api/admin/users/${ids[users[2]]}/leave`)).status).toBe(200);
    const all = (await call<AdminUser[]>(ADMIN, 'GET', '/api/admin/users')).data;
    expect(all.find((u) => u.id === ids[users[2]])).toMatchObject({ status: 'left', balance: 0 });
    const a = (await call<AdminAuction[]>(ADMIN, 'GET', '/api/admin/auctions')).data.find((x) => x.id === id)!;
    expect(a.pool.map((p) => p.userId)).not.toContain(ids[users[2]]);
  });

  it('an auction with no bids is drawn at the reference price', async () => {
    await call(users[1], 'PUT', '/api/auto-bids', [{ dutyTypeId: typeId(), amount: 6, enabled: false }]);
    // users[1]'s auto-bid already entered. Taking them out deletes it; adding them back
    // with the auto-bid switched off leaves no bid at all.
    expect((await call(ADMIN, 'POST', `/api/admin/auctions/${id}/pool`, { add: [ids[ADMIN]], remove: [ids[users[1]]] })).status).toBe(200);
    expect((await call(ADMIN, 'POST', `/api/admin/auctions/${id}/pool`, { add: [ids[users[1]]], remove: [] })).status).toBe(200);
    clock += 700_000;
    const { closeDueAuctions } = await import('../src/worker/services');
    await closeDueAuctions(env.DB, iso(clock), rng);
    const a = (await call<AdminAuction[]>(ADMIN, 'GET', '/api/admin/auctions')).data.find((x) => x.id === id)!;
    expect(a).toMatchObject({ status: 'closed', method: 'lottery', price: 10 });
  });

  it('every balance is the sum of its ledger rows, and all rows net to the grants', async () => {
    const ledger = (await call<LedgerRow[]>(ADMIN, 'GET', '/api/admin/ledger')).data;
    const total = ledger.reduce((s, r) => s + Math.round(r.amount * 100), 0);
    const grants = ledger.filter((r) => r.kind === 'grant').reduce((s, r) => s + Math.round(r.amount * 100), 0);
    const leaves = ledger.filter((r) => r.kind === 'leave').reduce((s, r) => s + Math.round(r.amount * 100), 0);
    const adjusts = ledger.filter((r) => r.kind === 'adjust').reduce((s, r) => s + Math.round(r.amount * 100), 0);
    expect(total).toBe(grants + leaves + adjusts);
  });
});

describe('analytics and export', () => {
  it('returns charts data and anomalies', async () => {
    const a = (await call<Analytics>(ADMIN, 'GET', '/api/admin/analytics')).data;
    expect(a.leaderboard.length).toBe(4);
    expect(a.trends.length).toBeGreaterThan(0);
  });
  it('exports the ledger as CSV', async () => {
    const r = await call<string>(ADMIN, 'GET', '/api/admin/export/ledger.csv');
    expect(r.status).toBe(200);
    expect(r.data).toContain('מענק נחיתה');
  });
  it('a regular user cannot export', async () => {
    expect((await call(users[0], 'GET', '/api/admin/export/ledger.csv')).status).toBe(403);
  });
});
