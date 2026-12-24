// People in a pool whom staff mark unable to win (a personal constraint, a deadline at work): they stay in the pool and
// pay their share, but cannot bid, are never drawn or forced, and cannot take the duty over. Staff mark them when
// publishing or while the auction runs, and may clear the mark.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getPlatformProxy } from 'wrangler';
import { handleApi } from '../src/worker/api';
import { seededRng } from '../src/worker/engine';
import type { Env } from '../src/worker/env';
import type { AdminAuction, Dashboard, LedgerRow, Lists, Me } from '../src/shared/types';
import { closeDueAuctions, NO_WIN_REASON } from '../src/worker/services';
import { noticeContent } from '../src/worker/notify';

let env: Env;
let dispose: () => Promise<void>;
let clock = Date.parse('2026-12-24T08:00:00.000Z');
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
    { now: iso(clock), rng: seededRng(5) },
  );
  return { status: res.status, data: (await res.json()) as T };
}

const ADMIN = 'admin@test.com';
const OFFICER = 'officer@test.com';
const [DANA, YOSSI, NOA, GAL] = ['dana@test.com', 'yossi@test.com', 'noa@test.com', 'gal@test.com'];
const ids: Record<string, number> = {};
let typeId = 0;
let auctionId = '';

const auction = async (id = auctionId) => (await call<AdminAuction[]>(ADMIN, 'GET', '/api/admin/auctions')).data.find((a) => a.id === id)!;
const card = async (who: string, id = auctionId) => (await call<Dashboard>(who, 'GET', '/api/dashboard')).data.open.find((a) => a.id === id)!;
const mark = (who: string, user: string, body: unknown, id = auctionId) =>
  call<{ error?: string }>(who, 'PUT', `/api/admin/auctions/${id}/pool/${ids[user]}`, body);
const bid = (who: string, amount: number, id = auctionId) => call<{ error?: string }>(who, 'POST', `/api/auctions/${id}/bid`, { amount });
const publish = (body: Record<string, unknown>) =>
  call<{ id: string; forced: boolean; error?: string }>(OFFICER, 'POST', '/api/admin/auctions', {
    dutyTypeId: typeId,
    title: 'שמירה',
    deadline: iso(clock + 2 * 24 * 3600_000),
    openingPrice: 20,
    ...body,
  });

describe('marked unable to win', () => {
  it('sets up: an admin, a duty manager, four people, and Noa with an automatic bid', async () => {
    const lists = (await call<Lists>(ADMIN, 'GET', '/api/lists')).data;
    for (const [email, name] of [[ADMIN, 'מנהל'], [OFFICER, 'אחראית'], [DANA, 'דנה'], [YOSSI, 'יוסי'], [NOA, 'נועה'], [GAL, 'גל']]) {
      await call(email, 'POST', '/api/register', {
        fullName: name,
        branch: lists.branches[0].value,
        rank: lists.ranks[0].value,
        serviceStatus: lists.statuses[0].value,
        exemptionNote: '',
      });
      ids[email] = (await call<{ me: Me }>(email, 'GET', '/api/me')).data.me.id;
      if (email !== ADMIN) expect((await call(ADMIN, 'POST', `/api/admin/users/${ids[email]}/approve`, {})).status).toBe(200);
    }
    expect((await call(ADMIN, 'POST', `/api/admin/users/${ids[OFFICER]}/role`, { role: 'officer' })).status).toBe(200);
    typeId = lists.dutyTypes.find((d) => d.name === 'תורנות גנרית')!.id;
    expect((await call(NOA, 'PUT', '/api/auto-bids', [{ dutyTypeId: typeId, amount: 9, enabled: true }])).status).toBe(200);
  });

  it('publishing needs at least one person who may win', async () => {
    const r = await publish({ poolUserIds: [ids[DANA], ids[YOSSI]], noWinUserIds: [ids[DANA], ids[YOSSI]] });
    expect(r.status).toBe(400);
  });

  it('marked when publishing: no automatic bid, no bidding, and they see why', async () => {
    const r = await publish({ poolUserIds: [ids[DANA], ids[YOSSI], ids[NOA], ids[GAL]], noWinUserIds: [ids[NOA], ids[ADMIN]] });
    expect(r.status).toBe(200);
    auctionId = r.data.id;
    const a = await auction();
    expect(a.pool.find((p) => p.name === 'נועה')).toMatchObject({ noWin: true, hasBid: false, noWinByName: 'אחראית', noWinNote: null });
    expect(a.pool.filter((p) => p.noWin)).toHaveLength(1); // someone outside the pool is not marked into it
    expect(await card(NOA)).toMatchObject({ canWin: false, myBid: null, poolSize: 4 });
    expect(await card(GAL)).toMatchObject({ canWin: true });
    const refused = await bid(NOA, 5);
    expect(refused.status).toBe(403);
    expect(refused.data.error).toContain('לא יכול לזכות');
  });

  it('marked while it runs: their bid goes, kept in the staff changes, and they cannot bid again', async () => {
    expect((await bid(YOSSI, 5)).status).toBe(200);
    expect((await bid(DANA, 7)).status).toBe(200);
    expect((await mark(DANA, YOSSI, { noWin: true })).status).toBe(403); // not staff
    expect((await mark(OFFICER, ADMIN, { noWin: true })).status).toBe(400); // not in the pool
    expect((await mark(OFFICER, YOSSI, {})).status).toBe(400); // mark or clear?

    clock += 60_000;
    expect((await mark(OFFICER, YOSSI, { noWin: true, note: 'דד-ליין בעבודה' })).status).toBe(200);
    expect((await mark(OFFICER, YOSSI, { noWin: true })).status).toBe(409); // already
    const a = await auction();
    expect(a.lowest).toBe(7);
    expect(a.pool.find((p) => p.name === 'יוסי')).toMatchObject({ noWin: true, hasBid: false, noWinNote: 'דד-ליין בעבודה', noWinByName: 'אחראית' });
    expect(a.bidChanges).toEqual([expect.objectContaining({ userName: 'יוסי', oldAmount: 5, newAmount: null, reason: NO_WIN_REASON, byName: 'אחראית' })]);
    expect(await card(YOSSI)).toMatchObject({ canWin: false, myBid: null, lowest: 7 });
    expect((await bid(YOSSI, 4)).status).toBe(403);
  });

  it('someone who may win always stays', async () => {
    expect((await mark(ADMIN, GAL, { noWin: true })).status).toBe(200);
    const last = await mark(ADMIN, DANA, { noWin: true });
    expect(last.status).toBe(400);
    // Nor can a pool edit take out the last one who may win.
    expect((await call(OFFICER, 'POST', `/api/admin/auctions/${auctionId}/pool`, { add: [], remove: [ids[DANA]] })).status).toBe(400);
  });

  it('cleared: they may bid again, and their automatic bid goes in', async () => {
    clock += 60_000;
    expect((await mark(OFFICER, NOA, { noWin: false })).status).toBe(200);
    expect((await mark(OFFICER, NOA, { noWin: false })).status).toBe(409); // not marked
    expect(await card(NOA)).toMatchObject({ canWin: true, myBid: 9, mySource: 'auto' });
    expect((await auction()).pool.find((p) => p.name === 'נועה')).toMatchObject({ noWin: false, noWinNote: null, noWinByName: null });
  });

  it('closing early waits only for those who may win; the marked pay their share', async () => {
    // Dana (7) and Noa (9) may win, and both bid; Yossi and Gal are marked.
    expect((await call(OFFICER, 'POST', `/api/admin/auctions/${auctionId}/close`)).status).toBe(200);
    const a = await auction();
    expect(a).toMatchObject({ status: 'closed', method: 'auction', seats: [{ winnerName: 'דנה', price: 7 }] });
    for (const who of [YOSSI, GAL, NOA]) {
      const rows = (await call<LedgerRow[]>(who, 'GET', '/api/history')).data.filter((r) => r.kind === 'share');
      expect(rows).toHaveLength(1);
      expect(rows[0].amount).toBeLessThan(0);
    }
  });

  it('cannot take the duty over', async () => {
    const people = (await call<{ id: number; name: string }[]>(DANA, 'GET', `/api/duties/${auctionId}/candidates`)).data;
    expect(people.map((p) => p.name)).toEqual(['נועה']);
  });

  it('with no bids, only someone who may win is drawn', async () => {
    const r = await publish({ poolUserIds: [ids[DANA], ids[YOSSI], ids[NOA]], noWinUserIds: [ids[DANA], ids[NOA]] });
    expect(r.status).toBe(200);
    expect(await card(NOA, r.data.id)).toMatchObject({ myBid: null, canWin: false }); // her automatic bid stays out
    clock += 3 * 24 * 3600_000;
    expect(await closeDueAuctions(env.DB, iso(clock), seededRng(9))).toBe(1);
    expect(await auction(r.data.id)).toMatchObject({ status: 'closed', method: 'lottery', seats: [{ winnerName: 'יוסי' }] });
  });

  it('the opening email tells them there is nothing to bid', () => {
    const facts = {
      title: 'שמירה',
      description: '',
      type_name: 'תורנות גנרית',
      duty_start: null,
      duty_end: null,
      deadline: iso(clock),
      status: 'open',
      method: null,
      price_cents: null,
      opening_price_cents: 2000,
      note: null,
      winner_id: null,
      winner_name: null,
      pool_size: 4,
      no_win_ids: JSON.stringify([ids[NOA]]),
    };
    const text = (id: number) => noticeContent('open', facts, 'https://x.test', { id, email: 'x@test.com', name: 'נועה לוי' }).paragraphs.flat().join(' ');
    expect(text(ids[NOA])).toContain('אין צורך להגיש הצעה');
    expect(text(ids[DANA])).toContain('ההצעה הנמוכה ביותר זוכה');
  });
});
