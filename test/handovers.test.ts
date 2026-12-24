// Passing a duty on after the auction: offers (personal or on the board), taking, declining, staff undo and
// reassign, void, expiry. The duty moves with its price, plus any bonus, and every step is guarded against races.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { getPlatformProxy } from 'wrangler';
import { handleApi } from '../src/worker/api';
import { seededRng } from '../src/worker/engine';
import type { Env } from '../src/worker/env';
import { expireHandovers } from '../src/worker/handovers';
import type { Mailer } from '../src/worker/mailer';
import { deliverOutbox } from '../src/worker/notify';
import { closeDueAuctions } from '../src/worker/services';
import type { Envelope } from '../src/worker/smtp';
import type { AdminAuction, AdminUser, Dashboard, Lists, Me } from '../src/shared/types';
import { parseMail } from './mail-helpers';

let env: Env;
let dispose: () => Promise<void>;
let clock = Date.parse('2026-12-01T08:00:00.000Z');
const rng = seededRng(21);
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
  return { status: res.status, data: (await res.json()) as T };
}

const ADMIN = 'admin@test.com';
const [DANA, YOSSI, NOA, RON, SHIR] = ['dana@test.com', 'yossi@test.com', 'noa@test.com', 'ron@test.com', 'shir@test.com'];
const ids: Record<string, number> = {};
let lists: Lists;
const typeId = () => lists.dutyTypes[3].id;

const balance = async (who: string) => (await call<{ me: Me }>(who, 'GET', '/api/me')).data.me.balance;
const balances = async (...who: string[]) => Promise.all(who.map(balance));
const dash = async (who: string) => (await call<Dashboard>(who, 'GET', '/api/dashboard')).data;
const auction = async (id: string) => (await call<AdminAuction[]>(ADMIN, 'GET', '/api/admin/auctions')).data.find((a) => a.id === id)!;
const offer = (who: string, body: Record<string, unknown>) => call<{ id: number; error?: string }>(who, 'POST', '/api/handovers', body);
const sentTo = () => Object.fromEntries(outbox.map((m) => [m.to[0], parseMail(m.data)]));
const recipients = () => outbox.map((m) => m.to[0]).sort();

/** Opens an auction, places bids, and closes it at its deadline. Returns its id. */
async function closedAuction(title: string, pool: string[], bids: [string, number][], dutyStartHours: number) {
  const r = await call<{ id: string }>(ADMIN, 'POST', '/api/admin/auctions', {
    dutyTypeId: typeId(),
    title,
    description: '',
    dutyStart: iso(clock + dutyStartHours * HOUR),
    dutyEnd: iso(clock + (dutyStartHours + 10) * HOUR),
    deadline: iso(clock + HOUR),
    poolUserIds: pool.map((e) => ids[e]),
  });
  expect(r.status).toBe(200);
  for (const [who, amount] of bids) expect((await call(who, 'POST', `/api/auctions/${r.data.id}/bid`, { amount })).status).toBe(200);
  clock += 2 * HOUR;
  expect(await closeDueAuctions(env.DB, iso(clock), rng)).toBe(1);
  await deliverOutbox(env.DB, env, mailer, iso(clock));
  outbox.length = 0;
  return r.data.id;
}

describe('duty handovers', () => {
  let x: string;

  it('sets up: Dana wins the auction at 21, the three others pay 7 each', async () => {
    lists = (await call<Lists>(ADMIN, 'GET', '/api/lists')).data;
    for (const [email, name] of [
      [ADMIN, 'מנהלת'],
      [DANA, 'דנה כהן'],
      [YOSSI, 'יוסי לוי'],
      [NOA, 'נועה ברק'],
      [RON, 'רון אבן'],
      [SHIR, 'שיר טל'],
    ]) {
      await call(email, 'POST', '/api/register', {
        fullName: name,
        branch: lists.branches[0].value,
        rank: lists.ranks[0].value,
        serviceStatus: lists.statuses[0].value,
        exemptionNote: '',
      });
      ids[email] = (await call<{ me: Me }>(email, 'GET', '/api/me')).data.me.id;
      if (email !== ADMIN) await call(ADMIN, 'POST', `/api/admin/users/${ids[email]}/approve`, { exemptionDutyTypeIds: [] });
    }
    await call(ADMIN, 'PATCH', `/api/admin/duty-types/${typeId()}`, { openingPrice: 40 }); // the most anyone can bid
    x = await closedAuction('שמירת שבת', [DANA, YOSSI, NOA, SHIR], [[DANA, 21], [YOSSI, 30]], 72);
    // Shir became exempt from this duty type after the auction: she can no longer take it.
    expect((await call(ADMIN, 'PATCH', `/api/admin/users/${ids[SHIR]}`, { exemptionDutyTypeIds: [typeId()] })).status).toBe(200);
    expect(await balances(DANA, YOSSI, NOA, SHIR, RON)).toEqual([121, 93, 93, 93, 100]);
  });

  it('only the holder offers the duty, and a bonus is capped by what is left after returning the price', async () => {
    expect((await offer(YOSSI, { auctionId: x })).status).toBe(403);
    const tooMuch = await offer(DANA, { auctionId: x, bonus: 101 });
    expect(tooMuch.status).toBe(400);
    expect(tooMuch.data.error).toContain('100');
    expect((await offer(DANA, { auctionId: x, bonus: 2.5 })).status).toBe(400);
    expect((await offer(DANA, { auctionId: x, targetUserId: ids[RON] })).status).toBe(400); // not in the pool
    expect((await offer(DANA, { auctionId: x, targetUserId: ids[SHIR] })).status).toBe(400); // exempt
    expect((await offer(DANA, { auctionId: x, targetUserId: ids[DANA] })).status).toBe(400);
    expect(outbox).toHaveLength(0);

    const r = await offer(DANA, { auctionId: x, bonus: 4, note: 'אני בקורס באותו שבוע' });
    expect(r.status).toBe(200);
    expect((await offer(DANA, { auctionId: x })).status).toBe(409); // one open offer per duty

    // The board offer goes to everyone in the pool who can take it.
    expect(recipients()).toEqual([NOA, YOSSI].sort());
    const m = sentTo()[YOSSI];
    expect(m.subject).toBe('מחפשים מחליף: שמירת שבת');
    expect(m.text).toContain('מחפשים מחליף בתורנות שמירת שבת, במקום דנה כהן.');
    expect(m.text).toContain('מי שלוקח אותה מקבל 25 שיבולים: מחיר התורנות, 21 שיבולים, ועוד בונוס של 4 שיבולים.');
    expect(m.text).toContain('הערה: אני בקורס באותו שבוע');
    expect(m.text).toContain('הראשון שמאשר באתר מקבל את התורנות.');
  });

  it('the board shows the offer only to people who can take it', async () => {
    const d = await dash(DANA);
    expect(d.handovers.mine).toHaveLength(1);
    expect(d.handovers.mine[0]).toMatchObject({ auctionId: x, price: 21, bonus: 4, targetId: null, status: 'open', note: 'אני בקורס באותו שבוע' });
    expect(d.handovers.forMe).toHaveLength(0);
    expect((await dash(YOSSI)).handovers.forMe.map((h) => h.auctionId)).toEqual([x]);
    expect((await dash(SHIR)).handovers.forMe).toHaveLength(0);
    expect((await dash(RON)).handovers.forMe).toHaveLength(0);

    const id = d.handovers.mine[0].id;
    expect((await call(RON, 'POST', `/api/handovers/${id}/accept`)).status).toBe(403);
    expect((await call(SHIR, 'POST', `/api/handovers/${id}/accept`)).status).toBe(403);
    expect((await call(DANA, 'POST', `/api/handovers/${id}/accept`)).status).toBe(400);
    expect((await call(YOSSI, 'POST', `/api/handovers/${id}/decline`)).status).toBe(403); // only a personal request can be declined
  });

  let taker: string;
  let other: string;

  it('two people accept at once: one gets the duty, and the price and bonus move once', async () => {
    const id = (await dash(DANA)).handovers.mine[0].id;
    const [y, n] = await Promise.all([call(YOSSI, 'POST', `/api/handovers/${id}/accept`), call(NOA, 'POST', `/api/handovers/${id}/accept`)]);
    expect([y.status, n.status].sort()).toEqual([200, 409]);
    [taker, other] = y.status === 200 ? [YOSSI, NOA] : [NOA, YOSSI];

    expect(await balances(DANA, taker, other)).toEqual([96, 118, 93]);
    const a = await auction(x);
    expect(a.seats).toMatchObject([{ seat: 1, winnerId: ids[DANA], holderId: ids[taker] }]);
    expect(a.handovers).toHaveLength(1);
    expect(a.handovers[0]).toMatchObject({ status: 'done', fromId: ids[DANA], toId: ids[taker], price: 21, bonus: 4 });
    expect((await dash(taker)).myDuties.map((m) => m.id)).toEqual([x]);
    expect((await dash(DANA)).myDuties).toHaveLength(0);
    const users = (await call<AdminUser[]>(ADMIN, 'GET', '/api/admin/users')).data;
    expect(users.find((u) => u.id === ids[taker])?.duties).toBe(1);
    expect(users.find((u) => u.id === ids[DANA])?.duties).toBe(0);

    // Both sides and the staff hear about it.
    expect(recipients()).toEqual([ADMIN, DANA, taker].sort());
    const mail = sentTo();
    expect(mail[taker].subject).toBe('התורנות עברה אליך: שמירת שבת');
    expect(mail[taker].text).toContain('נכנסו ליתרה שלך 25 שיבולים');
    expect(mail[DANA].subject).toBe('התורנות הועברה: שמירת שבת');
    expect(mail[DANA].text).toContain('ירדו מהיתרה שלך 25 שיבולים');
    expect(mail[ADMIN].subject).toBe('העברת תורנות: שמירת שבת');
    expect(mail[ADMIN].text).toContain('אפשר לבטל את ההעברה במסך ניהול המכרזים.');
  });

  it('a personal request goes to one person, who can decline it or take it', async () => {
    const asked = await offer(taker, { auctionId: x, targetUserId: ids[other] });
    expect(asked.status).toBe(200);
    expect(recipients()).toEqual([other]);
    expect(sentTo()[other].subject).toBe('בקשת החלפה: שמירת שבת');
    expect((await dash(other)).handovers.forMe[0]).toMatchObject({ id: asked.data.id, targetId: ids[other] });
    expect((await dash(DANA)).handovers.forMe).toHaveLength(0);
    expect((await call(DANA, 'POST', `/api/handovers/${asked.data.id}/accept`)).status).toBe(403);

    outbox.length = 0;
    expect((await call(other, 'POST', `/api/handovers/${asked.data.id}/decline`)).status).toBe(200);
    expect(recipients()).toEqual([taker]);
    expect(sentTo()[taker].subject).toBe('בקשת ההחלפה נדחתה: שמירת שבת');
    expect(sentTo()[taker].text).toContain(`הבקשה שלך מ${other === YOSSI ? 'יוסי לוי' : 'נועה ברק'} לקחת את התורנות שמירת שבת נדחתה.`);
    expect((await call(other, 'POST', `/api/handovers/${asked.data.id}/decline`)).status).toBe(409);
    expect((await call(other, 'POST', `/api/handovers/${asked.data.id}/accept`)).status).toBe(409);

    const again = await offer(taker, { auctionId: x, targetUserId: ids[other] });
    expect((await call(other, 'POST', `/api/handovers/${again.data.id}/accept`)).status).toBe(200);
    expect(await balances(DANA, taker, other)).toEqual([96, 97, 114]);
    expect((await auction(x)).seats[0].holderId).toBe(ids[other]);
  });

  it('staff can undo the latest handover, one at a time back to the winner', async () => {
    const hs = (await auction(x)).handovers;
    expect(hs.map((h) => h.status)).toEqual(['done', 'declined', 'done']);
    const [latest, , first] = hs;
    expect((await call(ADMIN, 'POST', `/api/admin/handovers/${first.id}/undo`)).status).toBe(409);
    expect((await call(DANA, 'POST', `/api/admin/handovers/${latest.id}/undo`)).status).toBe(403);

    expect((await call(ADMIN, 'POST', `/api/admin/handovers/${latest.id}/undo`)).status).toBe(200);
    expect((await auction(x)).seats[0].holderId).toBe(ids[taker]);
    expect(await balances(taker, other)).toEqual([118, 93]);
    expect(recipients()).toEqual([other, taker].sort());
    expect(sentTo()[other].subject).toBe('העברת התורנות בוטלה: שמירת שבת');
    expect((await call(ADMIN, 'POST', `/api/admin/handovers/${latest.id}/undo`)).status).toBe(409);

    expect((await call(ADMIN, 'POST', `/api/admin/handovers/${first.id}/undo`)).status).toBe(200);
    expect((await auction(x)).seats[0].holderId).toBe(ids[DANA]);
    expect(await balances(DANA, YOSSI, NOA)).toEqual([121, 93, 93]);
    const net = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM (SELECT user_id FROM ledger WHERE kind IN ('handover', 'bonus') GROUP BY user_id HAVING SUM(amount_cents) != 0)`,
    ).first<{ n: number }>();
    expect(net?.n).toBe(0);
  });

  it('staff can give the duty to anyone active; an open offer for it is cancelled', async () => {
    expect((await offer(DANA, { auctionId: x })).status).toBe(200);
    outbox.length = 0;
    expect((await call(DANA, 'POST', `/api/admin/auctions/${x}/reassign`, { userId: ids[RON] })).status).toBe(403);
    expect((await call(ADMIN, 'POST', `/api/admin/auctions/${x}/reassign`, { userId: ids[DANA] })).status).toBe(400);
    expect((await call(ADMIN, 'POST', `/api/admin/auctions/${x}/reassign`, { userId: 9999 })).status).toBe(400);
    expect((await call(ADMIN, 'POST', `/api/admin/auctions/${x}/reassign`, { userId: ids[RON] })).status).toBe(200);

    expect((await auction(x)).seats[0].holderId).toBe(ids[RON]);
    expect(await balances(DANA, RON)).toEqual([100, 121]);
    expect((await dash(DANA)).handovers.mine).toHaveLength(0);
    expect((await dash(YOSSI)).handovers.forMe).toHaveLength(0);
    expect(recipients()).toEqual([ADMIN, DANA, RON].sort());
    expect(sentTo()[RON].text).toContain('אחראי התורנויות העביר אליך את התורנות שמירת שבת, במקום דנה כהן.');
  });

  it('voiding the auction reverses every handover and cancels open offers', async () => {
    expect((await offer(RON, { auctionId: x })).status).toBe(200);
    outbox.length = 0;
    expect((await call(ADMIN, 'POST', `/api/admin/auctions/${x}/void`, { note: 'השמירה בוטלה' })).status).toBe(200);
    expect(await balances(DANA, YOSSI, NOA, SHIR, RON)).toEqual([100, 100, 100, 100, 100]);
    expect((await dash(RON)).handovers.mine).toHaveLength(0);
    // Ron was never in the pool, but his balance changed, so he is told too.
    expect(recipients()).toContain(RON);
    expect(sentTo()[RON].subject).toBe('תוצאת המכרז בוטלה: שמירת שבת');
    expect((await offer(DANA, { auctionId: x })).status).toBe(409);
  });

  it('offers expire when the duty starts, and a started duty cannot be offered', async () => {
    const y = await closedAuction('מטבח', [DANA, YOSSI], [[DANA, 10]], 3);
    const r = await offer(DANA, { auctionId: y });
    expect(r.status).toBe(200);
    clock += 2 * HOUR;
    expect(await expireHandovers(env.DB, iso(clock))).toBe(1);
    expect((await dash(YOSSI)).handovers.forMe).toHaveLength(0);
    expect((await call(YOSSI, 'POST', `/api/handovers/${r.data.id}/accept`)).status).toBe(409);
    expect((await offer(DANA, { auctionId: y })).status).toBe(409);
  });

  it('a bonus is checked again when the duty is taken', async () => {
    const z = await closedAuction('ניקיון חצר', [NOA, YOSSI], [[NOA, 10]], 120);
    expect(await balances(NOA, YOSSI)).toEqual([110, 80]);
    const r = await offer(NOA, { auctionId: z, bonus: 100 });
    expect(r.status).toBe(200);
    expect((await call(ADMIN, 'POST', `/api/admin/users/${ids[NOA]}/adjust`, { amount: -50, note: 'תיקון' })).status).toBe(200);
    expect((await call(YOSSI, 'POST', `/api/handovers/${r.data.id}/accept`)).status).toBe(409);
    expect((await auction(z)).seats[0].holderId).toBe(ids[NOA]);

    expect((await call(NOA, 'POST', `/api/handovers/${r.data.id}/cancel`)).status).toBe(200);
    const fair = await offer(NOA, { auctionId: z, bonus: 50 });
    expect(fair.status).toBe(200);
    expect((await call(YOSSI, 'POST', `/api/handovers/${fair.data.id}/accept`)).status).toBe(200);
    expect(await balances(NOA, YOSSI)).toEqual([0, 140]);
    expect((await call<{ me: Me }>(NOA, 'GET', '/api/me')).data.me.bankruptSince).not.toBeNull();
  });

  it('leaving cancels the open offers of the person who left, and requests made to them', async () => {
    const z = (await dash(YOSSI)).myDuties[0].id;
    expect((await offer(YOSSI, { auctionId: z, targetUserId: ids[NOA] })).status).toBe(200);
    expect((await call(ADMIN, 'POST', `/api/admin/users/${ids[NOA]}/leave`)).status).toBe(200);
    expect((await dash(YOSSI)).handovers.mine).toHaveLength(0);
    expect((await offer(YOSSI, { auctionId: z })).status).toBe(200);
  });

  it('someone exempt whom staff put in the pool on purpose can take the duty (unlike someone who became exempt later)', async () => {
    // Shir is exempt from this type; staff include her anyway.
    const r = await call<{ id: string }>(ADMIN, 'POST', '/api/admin/auctions', {
      dutyTypeId: typeId(),
      title: 'שמירה עם פטורה',
      description: '',
      dutyStart: iso(clock + 100 * HOUR),
      dutyEnd: null,
      deadline: iso(clock + HOUR),
      poolUserIds: [ids[DANA], ids[SHIR], ids[RON]],
      allowExempt: true,
    });
    expect(r.status).toBe(200);
    await call(DANA, 'POST', `/api/auctions/${r.data.id}/bid`, { amount: 12 });
    clock += 2 * HOUR;
    await closeDueAuctions(env.DB, iso(clock), rng);
    await deliverOutbox(env.DB, env, mailer, iso(clock));
    outbox.length = 0;
    const o = await offer(DANA, { auctionId: r.data.id });
    expect(o.status).toBe(200);
    expect(recipients()).toEqual([RON, SHIR].sort()); // Shir hears of it too
    expect((await dash(SHIR)).handovers.forMe.map((h) => h.id)).toEqual([o.data.id]);
    expect((await call(SHIR, 'POST', `/api/handovers/${o.data.id}/accept`)).status).toBe(200);
  });
});
