// Auctions with several winners: the lowest bids win one place each, every performer gets the same price (the highest
// winning bid), and each place is paid for by everyone else in the pool, performers too. Places without a bid are
// drawn; bankrupt members take places at publish and the auction is for the rest; each place is handed over on its
// own, and nobody holds two places of one auction.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { getPlatformProxy } from 'wrangler';
import { handleApi } from '../src/worker/api';
import { seededRng } from '../src/worker/engine';
import type { Env } from '../src/worker/env';
import type { Mailer } from '../src/worker/mailer';
import { deliverOutbox, noticeContent } from '../src/worker/notify';
import { closeDueAuctions } from '../src/worker/services';
import type { Envelope } from '../src/worker/smtp';
import type { AdminAuction, AdminUser, Dashboard, Lists, Me, PriceHistory } from '../src/shared/types';
import { parseMail } from './mail-helpers';

let env: Env;
let dispose: () => Promise<void>;
let clock = Date.parse('2026-12-24T08:00:00.000Z');
const rng = seededRng(8);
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
  return { status: res.status, data: (await res.json()) as T & { error?: string } };
}

const ADMIN = 'admin@test.com';
const [DANA, YOSSI, NOA, RON, SHIR, GAL] = ['dana@test.com', 'yossi@test.com', 'noa@test.com', 'ron@test.com', 'shir@test.com', 'gal@test.com'];
const NAMES: Record<string, string> = { [ADMIN]: 'מנהלת', [DANA]: 'דנה', [YOSSI]: 'יוסי', [NOA]: 'נועה', [RON]: 'רון', [SHIR]: 'שיר', [GAL]: 'גל' };
const ids: Record<string, number> = {};
let typeId = 0;

const balance = async (who: string) => (await call<{ me: Me }>(who, 'GET', '/api/me')).data.me.balance;
const balances = async (...who: string[]) => Promise.all(who.map(balance));
const dash = async (who: string) => (await call<Dashboard>(who, 'GET', '/api/dashboard')).data;
const auction = async (id: string) => (await call<AdminAuction[]>(ADMIN, 'GET', '/api/admin/auctions')).data.find((a) => a.id === id)!;
const bid = (who: string, id: string, amount: number) => call(who, 'POST', `/api/auctions/${id}/bid`, { amount });
const publish = (pool: string[], extra: Record<string, unknown> = {}) =>
  call<{ id: string; forced: boolean }>(ADMIN, 'POST', '/api/admin/auctions', {
    dutyTypeId: typeId,
    title: 'שמירה כפולה',
    description: '',
    dutyStart: iso(clock + 72 * HOUR),
    deadline: iso(clock + HOUR),
    openingPrice: 30,
    poolUserIds: pool.map((e) => ids[e]),
    ...extra,
  });
const closeNow = async () => {
  clock += 2 * HOUR;
  return closeDueAuctions(env.DB, iso(clock), rng);
};

describe('several winners', () => {
  let x = '';

  it('sets up: an admin and six people, all at 100', async () => {
    const lists = (await call<Lists>(ADMIN, 'GET', '/api/lists')).data;
    for (const email of [ADMIN, DANA, YOSSI, NOA, RON, SHIR, GAL]) {
      await call(email, 'POST', '/api/register', {
        fullName: NAMES[email],
        branch: lists.branches[0].value,
        rank: lists.ranks[0].value,
        serviceStatus: lists.statuses[0].value,
        exemptionNote: '',
      });
      ids[email] = (await call<{ me: Me }>(email, 'GET', '/api/me')).data.me.id;
      if (email !== ADMIN) await call(ADMIN, 'POST', `/api/admin/users/${ids[email]}/approve`, { exemptionDutyTypeIds: [] });
    }
    typeId = lists.dutyTypes.find((d) => d.name === 'תורנות גנרית')!.id;
  });

  it('needs a whole number of winners, room for someone to pay them, and enough who may win', async () => {
    for (const seats of [0, 11, 1.5, 'שניים']) expect((await publish([DANA, YOSSI, NOA], { seats })).status).toBe(400);
    const small = await publish([DANA, YOSSI], { seats: 2 });
    expect(small.status).toBe(400);
    expect(small.data.error).toContain('לפחות 3 אנשים');
    const marked = await publish([DANA, YOSSI, NOA], { seats: 2, noWinUserIds: [ids[DANA], ids[YOSSI]] });
    expect(marked.status).toBe(400);
    expect(marked.data.error).toContain('לפחות 2 שיכולים לזכות');
  });

  it('while it runs, everyone sees the winning bids, and whether theirs is among them', async () => {
    const r = await publish([DANA, YOSSI, NOA, RON, SHIR], { seats: 2 });
    expect(r.status).toBe(200);
    x = r.data.id;
    // The opening emails go out right after publishing.
    const open = parseMail(outbox.find((m) => m.to[0] === YOSSI)!.data);
    expect(open.text).toContain('מספר זוכים: 2');
    expect(open.text).toContain('2 ההצעות הנמוכות ביותר זוכות');
    expect(open.text).toContain('כל המבצעים מקבלים אותו סכום');

    for (const [who, amount] of [[DANA, 5], [YOSSI, 8], [NOA, 8]] as const) expect((await bid(who, x, amount)).status).toBe(200);
    const card = async (who: string) => (await dash(who)).open.find((a) => a.id === x)!;
    expect(await card(DANA)).toMatchObject({ seats: 2, forcedSeats: 0, preassigned: false, lowest: 5, winning: [5, 8], leading: true, tied: false });
    expect(await card(YOSSI)).toMatchObject({ leading: true, tied: true });
    expect(await card(RON)).toMatchObject({ myBid: null, leading: false });
    // Staff closing early still waits for everyone who may win.
    expect((await call(ADMIN, 'POST', `/api/admin/auctions/${x}/close`)).status).toBe(409);
  });

  it('closing: the two lowest win, both get the higher bid, and each place is paid by the four others', async () => {
    expect(await closeNow()).toBe(1);
    const a = await auction(x);
    expect(a).toMatchObject({ status: 'closed', method: 'auction', seatsWanted: 2 });
    expect(a.seats).toHaveLength(2);
    expect(a.seats[0]).toMatchObject({ seat: 1, winnerId: ids[DANA], holderId: ids[DANA], price: 8, method: 'auction' });
    expect(a.seats[1]).toMatchObject({ seat: 2, price: 8, method: 'auction' });
    expect([ids[YOSSI], ids[NOA]]).toContain(a.seats[1].winnerId);
    const second = a.seats[1].winnerId === ids[YOSSI] ? YOSSI : NOA;
    const loser = second === YOSSI ? NOA : YOSSI;
    // 16 in all. Each performer gets 8 and pays 8/4 for the other place; the other three pay 16/4.
    expect(await balances(DANA, second, loser, RON, SHIR)).toEqual([106, 106, 96, 96, 96]);

    const users = (await call<AdminUser[]>(ADMIN, 'GET', '/api/admin/users')).data;
    expect(users.reduce((sum, u) => sum + Math.round(u.balance * 100), 0)).toBe(7 * 10_000);
    expect(users.find((u) => u.id === ids[DANA])?.duties).toBe(1);
    expect(users.find((u) => u.id === ids[second])?.duties).toBe(1);
    expect(users.find((u) => u.id === ids[loser])?.duties).toBe(0);

    // Dashboards: my place and its price; the results list both performers.
    const mine = (await dash(second)).myDuties.find((m) => m.id === x)!;
    expect(mine).toMatchObject({ mySeat: 2, seatsWanted: 2 });
    expect(mine.seats.map((p) => p.price)).toEqual([8, 8]);
    expect((await dash(RON)).recent.find((m) => m.id === x)?.seats).toHaveLength(2);

    // The price graph shows the one price.
    const ph = (await call<PriceHistory>(RON, 'GET', `/api/auctions/${x}/prices`)).data;
    expect(ph.finalPrices).toEqual([8]);
    // Tabs still running the version before several winners read the old fields: they get place 1 (or their own).
    expect(ph.finalPrice).toBe(8);
    expect(a).toMatchObject({ winnerId: ids[DANA], winnerName: 'דנה', holderId: ids[DANA], holderName: 'דנה', price: 8 });
    expect(mine).toMatchObject({ winnerId: ids[second], winnerName: NAMES[second], price: 8 });

    // The closing emails name both performers, the price, and each one's share.
    await deliverOutbox(env.DB, env, mailer, iso(clock));
    const toWinner = parseMail(outbox.find((m) => m.to[0] === DANA)!.data);
    expect(toWinner.subject).toBe('זכית: שמירה כפולה');
    expect(toWinner.text).toContain('זכית באחד מ-2 המקומות בתורנות.');
    expect(toWinner.text).toContain('כל מבצע מקבל 8 שיבולים: ההצעה הגבוהה מבין הזוכות.');
    expect(toWinner.text).toContain('בתשלום על המקומות של שאר המבצעים: כ-2 שיבולים');
    expect(toWinner.text).toContain(NAMES[second]);
    const toPayer = parseMail(outbox.find((m) => m.to[0] === RON)!.data);
    expect(toPayer.subject).toBe('המכרז נסגר: שמירה כפולה');
    expect(toPayer.text).toContain('החלק שלך: כ-4 שיבולים');
    expect(toPayer.text).toContain('דנה');
  });

  it('each place is handed over on its own; a winner cannot take a second place', async () => {
    const second = (await auction(x)).seats[1].winnerId === ids[YOSSI] ? YOSSI : NOA;
    // The other winner is not offered Dana's place, and cannot take it from the board.
    const people = (await call<{ id: number }[]>(DANA, 'GET', `/api/duties/${x}/candidates`)).data.map((p) => p.id);
    expect(people).not.toContain(ids[second]);
    expect(people).toContain(ids[RON]);
    const o = await call<{ id: number }>(DANA, 'POST', '/api/handovers', { auctionId: x });
    expect(o.status).toBe(200);
    expect((await dash(second)).handovers.forMe.map((h) => h.id)).not.toContain(o.data.id);
    expect((await call(second, 'POST', `/api/handovers/${o.data.id}/accept`)).status).toBe(403);
    // A personal request to the other winner is refused too.
    expect((await call(DANA, 'POST', `/api/handovers/${o.data.id}/cancel`)).status).toBe(200);
    expect((await call(DANA, 'POST', '/api/handovers', { auctionId: x, targetUserId: ids[second] })).status).toBe(400);
    // Ron takes Dana's place: the price of that place, 8, moves.
    const board = await call<{ id: number }>(DANA, 'POST', '/api/handovers', { auctionId: x });
    expect((await dash(RON)).handovers.forMe.find((h) => h.id === board.data.id)).toMatchObject({ seat: 1, price: 8 });
    const before = await balances(DANA, RON);
    expect((await call(RON, 'POST', `/api/handovers/${board.data.id}/accept`)).status).toBe(200);
    expect(await balances(DANA, RON)).toEqual([before[0] - 8, before[1] + 8]);
    expect((await auction(x)).seats.map((p) => p.holderId)).toEqual([ids[RON], ids[second]]);
    // Staff cannot give place 2 to Ron, who does place 1 now; they can give it to Shir.
    const toRon = await call(ADMIN, 'POST', `/api/admin/auctions/${x}/reassign`, { seat: 2, userId: ids[RON] });
    expect(toRon.status).toBe(400);
    expect(toRon.data.error).toContain('כבר מבצע');
    expect((await call(ADMIN, 'POST', `/api/admin/auctions/${x}/reassign`, { seat: 2, userId: ids[SHIR] })).status).toBe(200);
    const a = await auction(x);
    expect(a.seats.map((p) => p.holderId)).toEqual([ids[RON], ids[SHIR]]);
    // Undoing the latest handover of place 2 gives it back to its winner; place 1 stays with Ron.
    const last = a.handovers.find((h) => h.seat === 2 && h.status === 'done')!;
    expect((await call(ADMIN, 'POST', `/api/admin/handovers/${last.id}/undo`)).status).toBe(200);
    expect((await auction(x)).seats.map((p) => p.holderId)).toEqual([ids[RON], ids[second]]);
  });

  it('voiding gives back every transfer of every place', async () => {
    expect((await call(ADMIN, 'POST', `/api/admin/auctions/${x}/void`, { note: 'בדיקה' })).status).toBe(200);
    expect(await balances(DANA, YOSSI, NOA, RON, SHIR)).toEqual([100, 100, 100, 100, 100]);
    const users = (await call<AdminUser[]>(ADMIN, 'GET', '/api/admin/users')).data;
    expect(users.filter((u) => u.duties > 0)).toEqual([]);
  });

  it('places without a bid are drawn; everyone then gets the reference price when it is higher than the bids', async () => {
    const r = await publish([DANA, YOSSI, NOA, RON], { seats: 3, openingPrice: 12 });
    expect((await bid(GAL, r.data.id, 1)).status).toBe(403); // not in the pool
    expect((await bid(YOSSI, r.data.id, 4)).status).toBe(200);
    await closeNow();
    const a = await auction(r.data.id);
    expect(a.method).toBe('auction');
    // No auction of this type closed with bids yet, so the reference price is the opening price, 12.
    expect(a.seats.map((p) => [p.method, p.price])).toEqual([
      ['auction', 12],
      ['lottery', 12],
      ['lottery', 12],
    ]);
    expect(a.seats[0].winnerId).toBe(ids[YOSSI]);
    expect(new Set(a.seats.map((p) => p.winnerId)).size).toBe(3);
    // 36 in all over three others each: performers get 12 and pay 24/3; the one left pays 36/3.
    const payer = [DANA, NOA, RON].find((e) => !a.seats.some((p) => p.winnerId === ids[e]))!;
    expect(await balance(payer)).toBe(88);
    expect(await balance(YOSSI)).toBe(104);
    await call(ADMIN, 'POST', `/api/admin/auctions/${r.data.id}/void`, { note: 'ניקוי' });
  });

  it('when people leave the pool, it fills only the places it can, and says so', async () => {
    const r = await publish([DANA, YOSSI, NOA], { seats: 2 });
    expect((await bid(DANA, r.data.id, 3)).status).toBe(200);
    // The pool may not shrink below three by an edit, nor below two who may win by a mark.
    expect((await call(ADMIN, 'POST', `/api/admin/auctions/${r.data.id}/pool`, { add: [], remove: [ids[NOA]] })).status).toBe(400);
    const mark = (who: string, noWin: boolean) => call(ADMIN, 'PUT', `/api/admin/auctions/${r.data.id}/pool/${ids[who]}`, { noWin });
    expect((await mark(YOSSI, true)).status).toBe(200);
    expect((await mark(DANA, true)).status).toBe(400);
    expect((await mark(YOSSI, false)).status).toBe(200);
    // Leaving is not stopped: Noa leaves, and two remain, so one place is filled.
    expect((await call(ADMIN, 'POST', `/api/admin/users/${ids[NOA]}/leave`, {})).status).toBe(200);
    await closeNow();
    const a = await auction(r.data.id);
    expect(a.seats).toHaveLength(1);
    expect(a.seats[0]).toMatchObject({ winnerId: ids[DANA], price: 3 });
    expect(a.note).toBe('אוישו 1 מתוך 2 מקומות: לא היו בפוטנציאל מספיק אנשים שיכולים לזכות');
    expect(await balances(DANA, YOSSI)).toEqual([103, 97]);
    await call(ADMIN, 'POST', `/api/admin/auctions/${r.data.id}/void`, { note: 'ניקוי' });
  });

  it('someone bankrupt takes a place at publish, and the auction is for the other one', async () => {
    expect((await call(ADMIN, 'POST', `/api/admin/users/${ids[RON]}/adjust`, { amount: -100, note: 'בדיקה' })).status).toBe(200);
    const r = await publish([DANA, YOSSI, RON, SHIR], { seats: 2, openingPrice: 10 });
    expect(r.data.forced).toBe(false);
    const y = r.data.id;
    let a = await auction(y);
    expect(a.status).toBe('open');
    expect(a.pool.find((p) => p.userId === ids[RON])).toMatchObject({ forced: true, noWin: false });
    expect(a.pool.filter((p) => p.forced)).toHaveLength(1);

    // Ron is told the place is his; the others, that the auction is for the remaining place.
    const toRon = parseMail(outbox.find((m) => m.to[0] === RON)!.data);
    expect(toRon.subject).toBe('שובצת מראש: שמירה כפולה');
    expect(toRon.text).toContain('שובצת מראש לאחד המקומות בו');
    expect(toRon.text).toContain('המכרז הוא על המקום הנותר');
    const toDana = parseMail(outbox.find((m) => m.to[0] === DANA)!.data);
    expect(toDana.text).toContain('רון שובץ מראש, כי היה בפשיטת רגל. ההצעה הנמוכה ביותר זוכה במקום הנותר.');

    // Ron has nothing to bid; the others compete for one place.
    const ronCard = (await dash(RON)).open.find((o) => o.id === y)!;
    expect(ronCard).toMatchObject({ preassigned: true, canWin: false, forcedSeats: 1 });
    const refused = await bid(RON, y, 1);
    expect(refused.status).toBe(403);
    expect(refused.data.error).toContain('כבר שובצת');
    expect((await call(ADMIN, 'PUT', `/api/admin/auctions/${y}/bids/${ids[RON]}`, { amount: 3, reason: 'בדיקה' })).status).toBe(409);
    for (const [who, amount] of [[DANA, 7], [YOSSI, 5]] as const) expect((await bid(who, y, amount)).status).toBe(200);
    expect((await dash(DANA)).open.find((o) => o.id === y)).toMatchObject({ winning: [5], leading: false });
    // Closing early waits for Shir, who may still win, and not for Ron.
    expect((await call(ADMIN, 'POST', `/api/admin/auctions/${y}/close`)).status).toBe(409);
    expect((await bid(SHIR, y, 9)).status).toBe(200);
    expect((await call(ADMIN, 'POST', `/api/admin/auctions/${y}/close`)).status).toBe(200);

    a = await auction(y);
    expect(a).toMatchObject({ status: 'closed', method: 'auction' });
    expect(a.seats.map((p) => [p.winnerId, p.method, p.price])).toEqual([
      [ids[RON], 'forced', 5],
      [ids[YOSSI], 'auction', 5],
    ]);
    // Ron is paid like Yossi, by the bid, not the reference price. 10 in all over three others each.
    const [ron, yossi, dana, shir] = await balances(RON, YOSSI, DANA, SHIR);
    expect(Math.round(ron * 100) + Math.round(yossi * 100) + Math.round(dana * 100) + Math.round(shir * 100)).toBe(30_000);
    expect(Math.round(ron * 100)).toBeGreaterThanOrEqual(333);
    expect(Math.round(ron * 100)).toBeLessThanOrEqual(334);
    expect([dana, shir].every((v) => v === 96.66 || v === 96.67)).toBe(true);
    expect([10_333, 10_334]).toContain(Math.round(yossi * 100));
    await deliverOutbox(env.DB, env, mailer, iso(clock));
    const closedToRon = parseMail(outbox.filter((m) => m.to[0] === RON).at(-1)!.data);
    expect(closedToRon.subject).toBe('שובצת: שמירה כפולה');
    expect(closedToRon.text).toContain('שובצת מראש לאחד המקומות, כי היית בפשיטת רגל, ואתה מקבל כמו כל המבצעים.');
    expect(closedToRon.text).toContain('כל מבצע מקבל 5 שיבולים');
    await call(ADMIN, 'POST', `/api/admin/auctions/${y}/void`, { note: 'ניקוי' });
  });

  it('marking a pre-assigned member unable to win gives the place back to the auction', async () => {
    expect(await balance(RON)).toBe(0); // the void gave back what the last auction paid him: bankrupt again
    const r = await publish([DANA, YOSSI, RON, SHIR], { seats: 2, openingPrice: 10 });
    const z = r.data.id;
    expect((await dash(DANA)).open.find((o) => o.id === z)).toMatchObject({ forcedSeats: 1 });
    expect((await call(ADMIN, 'PUT', `/api/admin/auctions/${z}/pool/${ids[RON]}`, { noWin: true, note: 'אילוץ' })).status).toBe(200);
    expect((await auction(z)).pool.find((p) => p.userId === ids[RON])).toMatchObject({ forced: false, noWin: true });
    expect((await dash(DANA)).open.find((o) => o.id === z)).toMatchObject({ forcedSeats: 0, seats: 2 });
    expect((await dash(RON)).open.find((o) => o.id === z)).toMatchObject({ preassigned: false, canWin: false });
    await call(ADMIN, 'POST', `/api/admin/auctions/${z}/cancel`, {});
  });

  it('with every place taken by the bankrupt there is no auction, and they get the reference price', async () => {
    expect((await call(ADMIN, 'POST', `/api/admin/users/${ids[SHIR]}/adjust`, { amount: -100, note: 'בדיקה' })).status).toBe(200);
    const r = await publish([DANA, YOSSI, RON, SHIR], { seats: 2, openingPrice: 10 });
    expect(r.data.forced).toBe(true);
    const a = await auction(r.data.id);
    expect(a).toMatchObject({ status: 'closed', method: 'forced' });
    expect(a.seats.map((p) => [p.method, p.price])).toEqual([
      ['forced', 10],
      ['forced', 10],
    ]);
    expect(new Set(a.seats.map((p) => p.winnerId))).toEqual(new Set([ids[RON], ids[SHIR]]));
    await deliverOutbox(env.DB, env, mailer, iso(clock));
    const mail = parseMail(outbox.find((m) => m.to[0] === DANA)!.data);
    expect(mail.text).toContain('כל מבצע מקבל את מחיר הייחוס: 10 שיבולים');
  });

  it('the closing notice for one winner reads as it always did', () => {
    const facts = {
      title: 'מטבח',
      description: '',
      type_name: 'מטבח',
      duty_start: null,
      duty_end: null,
      deadline: '2026-12-24T10:00:00.000Z',
      status: 'closed',
      method: 'auction' as const,
      opening_price_cents: 2000,
      note: null,
      seats: 1,
      winners_json: JSON.stringify([{ s: 1, u: 7, n: 'דנה', p: 600, m: 'auction' }]),
      pool_size: 4,
    };
    const other = noticeContent('closed', facts, 'https://duty.example', { id: 8, email: 'y@test.com', name: 'יוסי' });
    expect(other.subject).toBe('המכרז נסגר: מטבח');
    expect(other.paragraphs[1]).toContain('הזוכה: דנה, עם ההצעה הנמוכה ביותר: 6 שיבולים.');
    const mine = noticeContent('closed', facts, 'https://duty.example', { id: 7, email: 'd@test.com', name: 'דנה' });
    expect(mine.subject).toBe('זכית: מטבח');
  });
});
