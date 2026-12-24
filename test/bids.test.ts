// Bids, as staff see and correct them: duty managers see every amount, like admins; staff may change or remove a bid
// in an open auction, raising included, with a reason that is kept and that the bidder sees.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getPlatformProxy } from 'wrangler';
import { handleApi } from '../src/worker/api';
import { seededRng } from '../src/worker/engine';
import type { Env } from '../src/worker/env';
import type { AdminAuction, Dashboard, Lists, Me, PriceHistory } from '../src/shared/types';
import { closeDueAuctions } from '../src/worker/services';

let env: Env;
let dispose: () => Promise<void>;
let clock = Date.parse('2026-12-22T08:00:00.000Z');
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
    { now: iso(clock), rng: seededRng(3) },
  );
  return { status: res.status, data: (await res.json()) as T };
}

const ADMIN = 'admin@test.com';
const OFFICER = 'officer@test.com';
const [DANA, YOSSI, NOA] = ['dana@test.com', 'yossi@test.com', 'noa@test.com'];
const ids: Record<string, number> = {};
let auctionId = '';

const auction = async (who: string) => (await call<AdminAuction[]>(who, 'GET', '/api/admin/auctions')).data.find((a) => a.id === auctionId)!;
const card = async (who: string) => (await call<Dashboard>(who, 'GET', '/api/dashboard')).data.open.find((a) => a.id === auctionId)!;
const setBid = (who: string, user: string, body: unknown) => call<{ error?: string }>(who, 'PUT', `/api/admin/auctions/${auctionId}/bids/${ids[user]}`, body);

describe('bids, for staff', () => {
  it('sets up: an admin, a duty manager, three people, and an open auction capped at 20', async () => {
    const lists = (await call<Lists>(ADMIN, 'GET', '/api/lists')).data;
    for (const [email, name] of [[ADMIN, 'מנהל'], [OFFICER, 'אחראית'], [DANA, 'דנה'], [YOSSI, 'יוסי'], [NOA, 'נועה']]) {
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
    const type = lists.dutyTypes.find((d) => d.name === 'תורנות גנרית')!;
    const r = await call<{ id: string }>(OFFICER, 'POST', '/api/admin/auctions', {
      dutyTypeId: type.id,
      title: 'תורנות',
      deadline: iso(clock + 2 * 24 * 3600_000),
      openingPrice: 20,
      poolUserIds: [ids[DANA], ids[YOSSI], ids[NOA], ids[OFFICER]],
    });
    expect(r.status).toBe(200);
    auctionId = r.data.id;
    expect((await call(DANA, 'POST', `/api/auctions/${auctionId}/bid`, { amount: 1 })).status).toBe(200);
    expect((await call(YOSSI, 'POST', `/api/auctions/${auctionId}/bid`, { amount: 12 })).status).toBe(200);
  });

  it('duty managers see every amount, like admins', async () => {
    for (const who of [OFFICER, ADMIN]) {
      const bids = Object.fromEntries((await auction(who)).pool.map((p) => [p.name, p.bid]));
      expect(bids).toEqual({ דנה: 1, יוסי: 12, נועה: null, אחראית: null });
    }
  });

  it('a bidder cannot raise their own bid', async () => {
    expect((await call(DANA, 'POST', `/api/auctions/${auctionId}/bid`, { amount: 15 })).status).toBe(409);
  });

  it('staff remove a mistaken bid, with a reason the bidder sees; the bidder may then bid any amount up to the cap', async () => {
    expect((await setBid(OFFICER, DANA, { amount: null })).status).toBe(400); // no reason
    expect((await setBid(OFFICER, NOA, { amount: null, reason: 'x' })).status).toBe(409); // no bid to remove
    expect((await setBid(DANA, YOSSI, { amount: null, reason: 'x' })).status).toBe(403); // not staff

    expect((await setBid(OFFICER, DANA, { amount: null, reason: 'הציעה 1 בטעות וביקשה להסיר' })).status).toBe(200);
    const a = await auction(ADMIN);
    expect(a.lowest).toBe(12);
    expect(a.pool.find((p) => p.name === 'דנה')).toMatchObject({ hasBid: false, bid: null });
    expect(a.bidChanges).toEqual([
      expect.objectContaining({ userName: 'דנה', oldAmount: 1, oldSource: 'manual', newAmount: null, reason: 'הציעה 1 בטעות וביקשה להסיר', byName: 'אחראית' }),
    ]);

    const c = await card(DANA);
    expect(c).toMatchObject({ myBid: null, lowest: 12, staffChange: { byName: 'אחראית', newAmount: null, reason: 'הציעה 1 בטעות וביקשה להסיר' } });
    expect((await card(YOSSI)).staffChange).toBeNull();

    clock += 60_000;
    expect((await call(DANA, 'POST', `/api/auctions/${auctionId}/bid`, { amount: 18 })).status).toBe(200);
    expect(await card(DANA)).toMatchObject({ myBid: 18, staffChange: null });
  });

  it('staff change an amount, raising included, but not above the opening price', async () => {
    expect((await setBid(ADMIN, YOSSI, { amount: 25, reason: 'x' })).status).toBe(400);
    expect((await setBid(ADMIN, YOSSI, { amount: 12, reason: 'x' })).status).toBe(400); // the same amount
    expect((await setBid(ADMIN, YOSSI, { amount: 15, reason: 'התכוון ל-15' })).status).toBe(200);
    expect((await auction(OFFICER)).pool.find((p) => p.name === 'יוסי')?.bid).toBe(15);
    expect((await card(YOSSI)).staffChange).toMatchObject({ byName: 'מנהל', newAmount: 15 });
    // From the new amount, the bidder may only go down, as with any bid.
    expect((await call(YOSSI, 'POST', `/api/auctions/${auctionId}/bid`, { amount: 16 })).status).toBe(409);
    expect((await auction(ADMIN)).bidChanges).toHaveLength(2);
  });

  it('no changes once the deadline has passed', async () => {
    clock += 3 * 24 * 3600_000;
    expect((await setBid(ADMIN, YOSSI, { amount: 3, reason: 'מאוחר' })).status).toBe(409);
  });
});

describe('the price over time', () => {
  let typeId = 0;
  let t0 = 0;
  const prices = (who: string, id: string) => call<PriceHistory>(who, 'GET', `/api/auctions/${id}/prices`);
  const at = (h: number) => iso(t0 + h * 3600_000);

  it('keeps every bid event, and draws the lowest bid as steps; the final price closes it', async () => {
    const lists = (await call<Lists>(ADMIN, 'GET', '/api/lists')).data;
    typeId = lists.dutyTypes.find((d) => d.name === 'תורנות גנרית')!.id;
    // Noa has an automatic bid of 9: it goes in when the auction opens.
    await call(NOA, 'PUT', '/api/auto-bids', [{ dutyTypeId: typeId, amount: 9, enabled: true }]);
    t0 = clock;
    const r = await call<{ id: string }>(OFFICER, 'POST', '/api/admin/auctions', {
      dutyTypeId: typeId,
      title: 'גרף',
      deadline: at(10),
      openingPrice: 20,
      poolUserIds: [ids[DANA], ids[YOSSI], ids[NOA], ids[OFFICER]],
    });
    const id = r.data.id;
    auctionId = id;
    clock = t0 + 3600_000;
    await call(DANA, 'POST', `/api/auctions/${id}/bid`, { amount: 7 });
    clock = t0 + 2 * 3600_000;
    await call(YOSSI, 'POST', `/api/auctions/${id}/bid`, { amount: 8 });
    clock = t0 + 3 * 3600_000;
    await call(DANA, 'POST', `/api/auctions/${id}/bid`, { amount: 2 });
    clock = t0 + 3.5 * 3600_000;
    expect((await call(DANA, 'POST', `/api/auctions/${id}/bid`, { amount: 5 })).status).toBe(409); // a raise: no event
    clock = t0 + 4 * 3600_000;
    expect((await setBid(OFFICER, DANA, { amount: null, reason: 'טעות' })).status).toBe(200);
    clock = t0 + 5 * 3600_000;
    expect((await call(OFFICER, 'POST', `/api/admin/auctions/${id}/pool`, { add: [], remove: [ids[YOSSI]] })).status).toBe(200);

    const events = await env.DB.prepare(`SELECT user_id, amount, source FROM bid_events WHERE auction_id = ? ORDER BY id`).bind(id).all();
    expect(events.results.map((e) => [e.user_id, e.amount, e.source])).toEqual([
      [ids[NOA], 9, 'auto'],
      [ids[DANA], 7, 'manual'],
      [ids[YOSSI], 8, 'manual'],
      [ids[DANA], 2, 'manual'],
      [ids[DANA], null, 'staff'],
      [ids[YOSSI], null, 'removed'],
    ]);

    // While it runs: staff only.
    expect((await prices(DANA, id)).status).toBe(403);
    const live = (await prices(OFFICER, id)).data;
    expect(live).toMatchObject({ closedAt: null, finalPrices: [], partial: false });

    clock = t0 + 10 * 3600_000 + 60_000;
    await closeDueAuctions(env.DB, iso(clock), seededRng(1));
    const h = await prices(DANA, id);
    expect(h.status).toBe(200);
    expect(h.data.points).toEqual([
      { at: at(0), lowest: 9 },
      { at: at(1), lowest: 7 },
      { at: at(3), lowest: 2 },
      { at: at(4), lowest: 8 },
      { at: at(5), lowest: 9 },
    ]);
    expect(h.data).toMatchObject({ title: 'גרף', openingPrice: 20, finalPrices: [9], method: 'auction', partial: false });
  });

  it('marks as partial an auction whose bids came from before every bid was kept', async () => {
    await env.DB.prepare(`UPDATE bid_events SET partial = 1 WHERE auction_id = ? AND amount = 9`).bind(auctionId).run();
    expect((await prices(DANA, auctionId)).data.partial).toBe(true);
  });

  it('someone leaving takes their bids out of open auctions, and that is kept too', async () => {
    const r = await call<{ id: string }>(ADMIN, 'POST', '/api/admin/auctions', {
      dutyTypeId: typeId,
      title: 'עזיבה',
      deadline: iso(clock + 3600_000),
      openingPrice: 20,
      poolUserIds: [ids[DANA], ids[YOSSI], ids[OFFICER]],
    });
    clock += 60_000;
    await call(YOSSI, 'POST', `/api/auctions/${r.data.id}/bid`, { amount: 3 });
    clock += 60_000;
    expect((await call(ADMIN, 'POST', `/api/admin/users/${ids[YOSSI]}/leave`)).status).toBe(200);
    const h = (await prices(ADMIN, r.data.id)).data;
    expect(h.points.map((p) => p.lowest)).toEqual([null, 3, null]);
  });
});
