// Branches: each duty officer manages the people and auctions of their own branch; admins manage the whole organization.
// An officer reads an auction of another branch, or of the whole organization, only when people of theirs are in it, and
// then sees only their own people in it. Shared settings and the site's tools are for admins. Results of closed auctions,
// and prices, stay everyone's.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { getPlatformProxy } from 'wrangler';
import { handleApi } from '../src/worker/api';
import { seededRng } from '../src/worker/engine';
import type { Env } from '../src/worker/env';
import type { Mailer } from '../src/worker/mailer';
import type { Envelope } from '../src/worker/smtp';
import type { AdminAuction, AdminUser, Analytics, Dashboard, LedgerRow, Lists, Me, PoolList } from '../src/shared/types';

let env: Env;
let dispose: () => Promise<void>;
const clock = Date.parse('2026-12-27T08:00:00.000Z');
const rng = seededRng(5);
const iso = (ms: number) => new Date(ms).toISOString();
const HOUR = 3600_000;

const outbox: Envelope[] = [];
const mailer: Mailer = {
  async send(mails) {
    outbox.push(...mails);
    return mails.map(() => ({ ok: true as const, rejected: [] }));
  },
};

beforeAll(async () => {
  const proxy = await getPlatformProxy<Env>({ configPath: 'wrangler.jsonc', persist: false });
  env = {
    ...proxy.env,
    DEV_AUTH: '1',
    ADMIN_EMAILS: 'admin@test.com',
    SITE_URL: 'https://duty.example',
    SMTP_USER: 'bot@test.com',
    SMTP_PASSWORD: 'abcd efgh ijkl mnop',
  } as Env;
  dispose = proxy.dispose;
});
afterAll(async () => dispose?.());
beforeEach(() => {
  outbox.length = 0;
});

async function call<T = unknown>(who: string, method: string, path: string, body?: unknown) {
  const res = await handleApi(
    new Request(`http://localhost${path}`, {
      method,
      headers: { 'content-type': 'application/json', 'x-dev-email': who },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    env,
    { now: iso(clock), rng, mailer },
  );
  const text = await res.text();
  let data: unknown = text;
  try {
    data = JSON.parse(text);
  } catch {
    /* csv */
  }
  return { status: res.status, data: data as T & { error?: string } };
}

const ADMIN = 'admin@test.com';
const [OFF_A, OFF_B] = ['officer-a@test.com', 'officer-b@test.com'];
const [A1, A2, A3, B1, B2] = ['a1@test.com', 'a2@test.com', 'a3@test.com', 'b1@test.com', 'b2@test.com'];
const [PA, PB, PA2] = ['pending-a@test.com', 'pending-b@test.com', 'pending-a2@test.com'];
const NAMES: Record<string, string> = {
  [ADMIN]: 'מנהלת',
  [OFF_A]: 'אחראית א',
  [OFF_B]: 'אחראי ב',
  [A1]: 'אורי',
  [A2]: 'אביב',
  [A3]: 'אלה',
  [B1]: 'בני',
  [B2]: 'בתיה',
  [PA]: 'פזית',
  [PB]: 'פלג',
  [PA2]: 'פנינה',
};
const ids: Record<string, number> = {};
let lists: Lists;
let A = '';
let B = '';
const typeId = () => lists.dutyTypes[0].id;

const auctionsOf = async (who: string) => (await call<AdminAuction[]>(who, 'GET', '/api/admin/auctions')).data;
const usersOf = async (who: string) => (await call<AdminUser[]>(who, 'GET', '/api/admin/users')).data;
const recipients = () => outbox.map((m) => m.to[0]).sort();

function newAuction(who: string, title: string, pool: string[], extra: Record<string, unknown> = {}) {
  return call<{ id: string }>(who, 'POST', '/api/admin/auctions', {
    dutyTypeId: typeId(),
    title,
    description: '',
    dutyStart: iso(clock + 72 * HOUR),
    dutyEnd: null,
    deadline: iso(clock + 24 * HOUR),
    poolUserIds: pool.map((e) => ids[e]),
    ...extra,
  });
}

describe('branches', () => {
  let aA = ''; // branch A, opened by A's duty officer
  let aB = ''; // branch B, opened by an admin
  let org = ''; // the whole organization: people of A and B

  it('sets up: an admin, a duty officer for each of two branches, their people, and one sign-up waiting in each', async () => {
    lists = (await call<Lists>(ADMIN, 'GET', '/api/lists')).data;
    [A, B] = [lists.branches[0].value, lists.branches[1].value];
    const branchOf: Record<string, string> = { [ADMIN]: lists.branches[2].value, [OFF_A]: A, [A1]: A, [A2]: A, [A3]: A, [PA]: A, [PA2]: A, [OFF_B]: B, [B1]: B, [B2]: B, [PB]: B };
    for (const email of Object.keys(NAMES)) {
      expect(
        (
          await call(email, 'POST', '/api/register', {
            fullName: NAMES[email],
            branch: branchOf[email],
            rank: lists.ranks[0].value,
            serviceStatus: lists.statuses[0].value,
            exemptionNote: '',
          })
        ).status,
      ).toBe(200);
      ids[email] = (await call<{ me: Me }>(email, 'GET', '/api/me')).data.me.id;
      if (email !== ADMIN && ![PA, PB, PA2].includes(email)) expect((await call(ADMIN, 'POST', `/api/admin/users/${ids[email]}/approve`, {})).status).toBe(200);
    }
    for (const o of [OFF_A, OFF_B]) expect((await call(ADMIN, 'POST', `/api/admin/users/${ids[o]}/role`, { role: 'officer' })).status).toBe(200);
    expect((await call(ADMIN, 'PATCH', `/api/admin/duty-types/${typeId()}`, { openingPrice: 20 })).status).toBe(200);
  });

  it('a duty officer sees only the people of their branch, sign-ups waiting for approval included', async () => {
    const names = (us: AdminUser[]) => us.map((u) => u.fullName).sort();
    expect(names(await usersOf(OFF_A))).toEqual([NAMES[OFF_A], NAMES[A1], NAMES[A2], NAMES[A3], NAMES[PA], NAMES[PA2]].sort());
    expect(names(await usersOf(OFF_B))).toEqual([NAMES[OFF_B], NAMES[B1], NAMES[B2], NAMES[PB]].sort());
    expect(await usersOf(ADMIN)).toHaveLength(Object.keys(NAMES).length);
  });

  it('approving, rejecting and editing: only people of the branch, and only an admin moves someone to another branch', async () => {
    expect((await call(OFF_A, 'POST', `/api/admin/users/${ids[PB]}/approve`, {})).status).toBe(403);
    expect((await call(OFF_A, 'POST', `/api/admin/users/${ids[PB]}/reject`, {})).status).toBe(403);
    const moved = await call(OFF_A, 'POST', `/api/admin/users/${ids[PA]}/approve`, { branch: B });
    expect(moved.status).toBe(403);
    expect(moved.data.error).toBe('רק מנהל יכול להעביר אדם לענף אחר');
    expect((await call<{ me: Me }>(PA, 'GET', '/api/me')).data.me.status).toBe('pending');
    // The form sends every field back, the branch unchanged among them.
    expect((await call(OFF_A, 'POST', `/api/admin/users/${ids[PA]}/approve`, { fullName: 'פזית כהן', branch: A })).status).toBe(200);
    expect((await call(OFF_A, 'POST', `/api/admin/users/${ids[PA2]}/reject`, {})).status).toBe(200);

    expect((await call(OFF_A, 'PATCH', `/api/admin/users/${ids[B1]}`, { rank: lists.ranks[1].value })).status).toBe(403);
    expect((await call(OFF_A, 'PATCH', `/api/admin/users/${ids[A1]}`, { branch: B })).status).toBe(403);
    expect((await call(OFF_A, 'PATCH', `/api/admin/users/${ids[A1]}`, { rank: lists.ranks[1].value, branch: A })).status).toBe(200);
    expect((await call(OFF_A, 'POST', `/api/admin/users/${ids[B1]}/adjust`, { amount: 5, note: 'בדיקה' })).status).toBe(403);
    expect((await call(OFF_A, 'POST', `/api/admin/users/${ids[B1]}/leave`)).status).toBe(403);
    expect((await call(OFF_A, 'POST', `/api/admin/users/${ids[A1]}/role`, { role: 'officer' })).status).toBe(403);
    expect((await call<{ me: Me }>(B1, 'GET', '/api/me')).data.me).toMatchObject({ status: 'active', balance: 100, branch: B });
  });

  it('a duty officer opens auctions in their own branch, for its people only', async () => {
    const mixed = await newAuction(OFF_A, 'מעורב', [A1, B1]);
    expect(mixed.status).toBe(403);
    expect(mixed.data.error).toContain(NAMES[B1]);
    expect((await newAuction(OFF_A, 'ארגוני', [A1, A2], { branch: null })).status).toBe(403);
    expect((await newAuction(OFF_A, 'של ב', [A1, A2], { branch: B })).status).toBe(403);

    const r = await newAuction(OFF_A, 'מטבח א', [A1, A2, A3]);
    expect(r.status).toBe(200);
    aA = r.data.id;
    expect((await auctionsOf(ADMIN)).find((a) => a.id === aA)).toMatchObject({ branch: A, canManage: true });
  });

  it('an admin opens an auction of a branch for its people, or of the whole organization for people of several', async () => {
    const wrong = await newAuction(ADMIN, 'של ב', [B1, A1], { branch: B });
    expect(wrong.status).toBe(400);
    expect(wrong.data.error).toContain(NAMES[A1]);
    expect((await newAuction(ADMIN, 'אין כזה', [B1, B2], { branch: 'ענף שלא קיים' })).status).toBe(400);
    const b = await newAuction(ADMIN, 'מטבח ב', [B1, B2], { branch: B });
    expect(b.status).toBe(200);
    aB = b.data.id;
    const o = await newAuction(ADMIN, 'שמירה ארגונית', [A1, B1, B2]);
    expect(o.status).toBe(200);
    org = o.data.id;
    const all = await auctionsOf(ADMIN);
    expect(all.find((a) => a.id === aB)).toMatchObject({ branch: B, canManage: true });
    expect(all.find((a) => a.id === org)).toMatchObject({ branch: null, canManage: true, poolSize: 3 });
  });

  it("each officer manages their branch's auctions, and reads others that have their people, seeing only them", async () => {
    const a = await auctionsOf(OFF_A);
    expect(a.map((x) => x.id).sort()).toEqual([aA, org].sort());
    expect(a.find((x) => x.id === aA)).toMatchObject({ canManage: true, poolSize: 3 });
    expect(a.find((x) => x.id === aA)!.pool).toHaveLength(3);
    const orgForA = a.find((x) => x.id === org)!;
    expect(orgForA).toMatchObject({ canManage: false, branch: null, poolSize: 3 });
    expect(orgForA.pool.map((p) => p.userId)).toEqual([ids[A1]]);

    const b = await auctionsOf(OFF_B);
    expect(b.map((x) => x.id).sort()).toEqual([aB, org].sort());
    expect(b.find((x) => x.id === aB)!.canManage).toBe(true);
    expect(
      b
        .find((x) => x.id === org)!
        .pool.map((p) => p.userId)
        .sort(),
    ).toEqual([ids[B1], ids[B2]].sort());
  });

  it("nothing changes through an officer in an auction they only read, or in another branch's", async () => {
    await call(B1, 'POST', `/api/auctions/${org}/bid`, { amount: 9 });
    const tries = [
      call(OFF_A, 'PUT', `/api/admin/auctions/${org}/bids/${ids[B1]}`, { amount: 3, reason: 'ניסיון' }),
      call(OFF_A, 'PUT', `/api/admin/auctions/${org}/pool/${ids[A1]}`, { noWin: true }),
      call(OFF_A, 'POST', `/api/admin/auctions/${org}/pool`, { add: [], remove: [ids[A1]] }),
      call(OFF_A, 'POST', `/api/admin/auctions/${org}/close`),
      call(OFF_A, 'POST', `/api/admin/auctions/${org}/cancel`),
      call(OFF_A, 'POST', `/api/admin/auctions/${aB}/cancel`),
      call(OFF_B, 'POST', `/api/admin/auctions/${aA}/pool`, { add: [ids[B1]], remove: [] }),
    ];
    const results = await Promise.all(tries);
    expect(results.map((r) => r.status)).toEqual([403, 403, 403, 403, 403, 403, 403]);
    expect(results[0].data.error).toBe('רק מנהל מנהל מכרז של כלל הארגון');
    expect(results[5].data.error).toBe('אפשר לנהל רק מכרזים של הענף שלך');
    expect((await auctionsOf(ADMIN)).find((a) => a.id === org)).toMatchObject({ status: 'open', poolSize: 3 });

    // In their own auction, an officer still adds only people of the branch.
    expect((await call(OFF_A, 'POST', `/api/admin/auctions/${aA}/pool`, { add: [ids[B1]], remove: [] })).status).toBe(403);
  });

  it('shared settings and the site tools are for admins; confirming a sign-up address stays with every duty officer', async () => {
    const statuses = await Promise.all([
      call(OFF_A, 'POST', '/api/admin/lists', { kind: 'branch', value: 'ענף חדש' }),
      call(OFF_A, 'DELETE', `/api/admin/lists/${lists.branches[3].id}`),
      call(OFF_A, 'POST', '/api/admin/duty-types', { name: 'סוג חדש', openingPrice: 5 }),
      call(OFF_A, 'PATCH', `/api/admin/duty-types/${typeId()}`, { openingPrice: 50 }),
      call(OFF_A, 'GET', '/api/admin/mail'),
      call(OFF_A, 'POST', '/api/admin/mail/test'),
      call(OFF_A, 'GET', '/api/admin/health'),
      call(OFF_A, 'POST', '/api/admin/health'),
      call(OFF_A, 'GET', '/api/admin/reports'),
    ]);
    expect(statuses.map((r) => r.status)).toEqual(Array(9).fill(403));
    expect((await call(OFF_A, 'GET', '/api/admin/verifications')).status).toBe(200);
    expect((await call<Lists>(ADMIN, 'GET', '/api/lists')).data.dutyTypes[0].openingPrice).toBe(20);
  });

  it('after closing: an officer reassigns only within the branch, and undoes only in the auctions they manage', async () => {
    for (const [who, amount] of [[A1, 5], [A2, 8], [A3, 9]] as const) expect((await call(who, 'POST', `/api/auctions/${aA}/bid`, { amount })).status).toBe(200);
    expect((await call(OFF_A, 'POST', `/api/admin/auctions/${aA}/close`)).status).toBe(200);

    const toB = await call(OFF_A, 'POST', `/api/admin/auctions/${aA}/reassign`, { userId: ids[B1] });
    expect(toB.status).toBe(403);
    expect(toB.data.error).toBe('אפשר להעביר רק למישהו מהענף שלך');
    expect((await call(OFF_A, 'POST', `/api/admin/auctions/${aA}/reassign`, { userId: ids[A2] })).status).toBe(200);
    const h = (await auctionsOf(OFF_A)).find((a) => a.id === aA)!.handovers[0];
    expect(h).toMatchObject({ status: 'done', toId: ids[A2], byStaff: true });
    expect((await call(OFF_B, 'POST', `/api/admin/handovers/${h.id}/undo`)).status).toBe(403);
    expect((await call(OFF_A, 'POST', `/api/admin/handovers/${h.id}/undo`)).status).toBe(200);
    expect((await auctionsOf(OFF_A)).find((a) => a.id === aA)!.seats[0]).toMatchObject({ winnerId: ids[A1], holderId: ids[A1] });

    for (const [who, amount] of [[A1, 4], [B2, 7]] as const) expect((await call(who, 'POST', `/api/auctions/${org}/bid`, { amount })).status).toBe(200);
    expect((await call(ADMIN, 'POST', `/api/admin/auctions/${org}/close`)).status).toBe(200);
    expect((await call(OFF_A, 'POST', `/api/admin/auctions/${org}/reassign`, { userId: ids[A2] })).status).toBe(403);
    expect((await call(OFF_A, 'POST', `/api/admin/auctions/${org}/void`, { note: 'ניסיון' })).status).toBe(403);
  });

  it('staff hear about a completed handover when they can undo it: admins always, duty officers in their own branch', async () => {
    // The whole organization's auction: offered on the board; a duty officer cannot cancel the offer there.
    const offer = await call<{ id: number }>(A1, 'POST', '/api/handovers', { auctionId: org });
    expect(offer.status).toBe(200);
    expect((await call(OFF_A, 'POST', `/api/handovers/${offer.data.id}/cancel`)).status).toBe(403);
    outbox.length = 0;
    expect((await call(B1, 'POST', `/api/handovers/${offer.data.id}/accept`)).status).toBe(200);
    expect(recipients()).toEqual([ADMIN, A1, B1].sort());

    // Branch A's auction: A's duty officer hears, B's does not.
    const ask = await call<{ id: number }>(A1, 'POST', '/api/handovers', { auctionId: aA, targetUserId: ids[A3] });
    expect(ask.status).toBe(200);
    outbox.length = 0;
    expect((await call(A3, 'POST', `/api/handovers/${ask.data.id}/accept`)).status).toBe(200);
    expect(recipients()).toEqual([ADMIN, OFF_A, A1, A3].sort());
  });

  it("an officer's analytics, ledger and exports cover the people of their branch; prices, the whole organization", async () => {
    const mine = new Set([OFF_A, A1, A2, A3, PA].map((e) => ids[e]));
    const an = (await call<Analytics>(OFF_A, 'GET', '/api/admin/analytics')).data;
    expect(new Set(an.balances.map((b) => b.userId))).toEqual(mine);
    expect(an.leaderboard.every((r) => r.branch === A)).toBe(true);
    // Prices are shared anchors: A's auction closed at 5 and the organization's at 4, for every viewer.
    expect(an.trends.map((t) => t.avgPrice)).toEqual([4.5]);
    expect((await call<Analytics>(ADMIN, 'GET', '/api/admin/analytics')).data.trends.map((t) => t.avgPrice)).toEqual([4.5]);

    const ledger = (await call<LedgerRow[]>(OFF_A, 'GET', '/api/admin/ledger')).data;
    expect(ledger.length).toBeGreaterThan(0);
    expect(ledger.every((r) => mine.has(r.userId))).toBe(true);
    const usersCsv = (await call<string>(OFF_A, 'GET', '/api/admin/export/users.csv')).data;
    expect(usersCsv).toContain(NAMES[A2]);
    expect(usersCsv).not.toContain(NAMES[B1]);
    const ledgerCsv = (await call<string>(OFF_A, 'GET', '/api/admin/export/ledger.csv')).data;
    expect(ledgerCsv).toContain(NAMES[A1]);
    expect(ledgerCsv).not.toContain(NAMES[B2]);
  });

  it("a duty officer's saved lists keep only people of the branch", async () => {
    const r = await call<PoolList>(OFF_A, 'POST', '/api/admin/pool-lists', { name: 'מטבח', dutyTypeId: null, userIds: [ids[A1], ids[B1]] });
    expect(r.status).toBe(200);
    expect(r.data.userIds).toEqual([ids[A1]]);
    expect((await call(OFF_A, 'POST', '/api/admin/pool-lists', { name: 'אחר', dutyTypeId: null, userIds: [ids[B1]] })).status).toBe(400);
  });

  it("everyone sees the results of every branch's auctions; a running auction's graph only staff who see the auction", async () => {
    expect((await call(OFF_B, 'POST', `/api/admin/auctions/${aB}/cancel`)).status).toBe(200);
    const recent = async (who: string) => (await call<Dashboard>(who, 'GET', '/api/dashboard')).data.recent.map((a) => a.id).sort();
    for (const who of [A2, B2, OFF_A, ADMIN]) expect(await recent(who)).toEqual([aA, aB, org].sort());

    const graph = async (who: string, id: string) => (await call(who, 'GET', `/api/auctions/${id}/prices`)).status;
    expect(await graph(B2, aA)).toBe(200);
    expect(await graph(A2, org)).toBe(200);
    expect(await graph(OFF_B, aA)).toBe(200);

    const running = await newAuction(OFF_A, 'ארכיון א', [A1, A2]);
    expect(running.status).toBe(200);
    expect(await graph(A1, running.data.id)).toBe(403); // published when it closes
    expect(await graph(OFF_A, running.data.id)).toBe(200);
    expect(await graph(OFF_B, running.data.id)).toBe(404); // nobody of B in it
    expect(await graph(ADMIN, running.data.id)).toBe(200);
    expect((await call(OFF_A, 'POST', `/api/admin/auctions/${running.data.id}/cancel`)).status).toBe(200);
  });

  it('someone an admin moves to another branch goes with it: off the old list, and their auctions readable by the new officer', async () => {
    expect((await call(ADMIN, 'PATCH', `/api/admin/users/${ids[A3]}`, { branch: B })).status).toBe(200);
    expect((await usersOf(OFF_A)).some((u) => u.id === ids[A3])).toBe(false);
    expect((await call(OFF_A, 'POST', `/api/admin/users/${ids[A3]}/adjust`, { amount: 1, note: 'בדיקה' })).status).toBe(403);
    const old = (await auctionsOf(OFF_B)).find((a) => a.id === aA)!;
    expect(old).toMatchObject({ canManage: false, branch: A });
    expect(old.pool.map((p) => p.userId)).toEqual([ids[A3]]);
    expect((await auctionsOf(OFF_A)).find((a) => a.id === aA)!.canManage).toBe(true);
  });
});
