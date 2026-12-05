// Email notices end to end: the API queues them with each auction change and sends them through a fake mailer.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { getPlatformProxy } from 'wrangler';
import { handleApi } from '../src/worker/api';
import { seededRng } from '../src/worker/engine';
import type { Env } from '../src/worker/env';
import type { Mailer } from '../src/worker/mailer';
import { deliverOutbox } from '../src/worker/notify';
import { closeDueAuctions } from '../src/worker/services';
import type { Envelope } from '../src/worker/smtp';
import type { Lists, MailStatus, Me } from '../src/shared/types';
import { parseMail } from './mail-helpers';

let env: Env;
let dispose: () => Promise<void>;
let clock = Date.parse('2026-12-01T08:00:00.000Z');
const rng = seededRng(11);
const iso = (ms: number) => new Date(ms).toISOString();

/** Records what would have been sent; can be told to fail. */
const outbox: Envelope[] = [];
let failWith: string | null = null;
const mailer: Mailer = {
  async send(mails) {
    if (failWith) return mails.map(() => ({ ok: false as const, error: failWith! }));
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
    SITE_URL: 'https://duty.example/',
    SMTP_USER: 'bot@test.com',
    SMTP_PASSWORD: 'abcd efgh ijkl mnop',
  } as Env;
  dispose = proxy.dispose;
});
afterAll(async () => dispose?.());
beforeEach(() => {
  outbox.length = 0;
  failWith = null;
});

async function call<T = unknown>(who: string, method: string, path: string, body?: unknown, e: Env = env) {
  const res = await handleApi(
    new Request(`http://localhost${path}`, {
      method,
      headers: { 'content-type': 'application/json', 'x-dev-email': who },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    e,
    { now: iso(clock), rng, mailer },
  );
  return { status: res.status, data: (await res.json()) as T };
}

const ADMIN = 'admin@test.com';
const [DANA, YOSSI, NOA] = ['dana@test.com', 'yossi@test.com', 'noa@test.com'];
const ids: Record<string, number> = {};
let lists: Lists;
const typeId = () => lists.dutyTypes[2].id;

const sent = () => outbox.map((m) => ({ to: [...m.to].sort(), ...parseMail(m.data) }));

async function openAuction(title: string, pool: string[], hours = 24) {
  const r = await call<{ id: string; forced: boolean }>(ADMIN, 'POST', '/api/admin/auctions', {
    dutyTypeId: typeId(),
    title,
    description: 'ניקוי המטבח',
    dutyStart: iso(clock + 48 * 3600_000),
    dutyEnd: null,
    deadline: iso(clock + hours * 3600_000),
    poolUserIds: pool.map((e) => ids[e]),
  });
  expect(r.status).toBe(200);
  return r.data;
}

describe('email notices', () => {
  it('sets up users', async () => {
    lists = (await call<Lists>(ADMIN, 'GET', '/api/lists')).data;
    for (const [email, name] of [
      [ADMIN, 'מנהלת'],
      [DANA, 'דנה כהן'],
      [YOSSI, 'יוסי לוי'],
      [NOA, 'נועה ברק'],
    ]) {
      await call(email, 'POST', '/api/register', {
        fullName: name,
        branch: lists.branches[0].value,
        rank: lists.ranks[2].value,
        serviceStatus: lists.statuses[0].value,
        exemptionNote: '',
      });
      ids[email] = (await call<{ me: Me }>(email, 'GET', '/api/me')).data.me.id;
      if (email !== ADMIN) await call(ADMIN, 'POST', `/api/admin/users/${ids[email]}/approve`, { exemptionDutyTypeIds: [] });
    }
    await call(ADMIN, 'PATCH', `/api/admin/duty-types/${typeId()}`, { openingPrice: 10 });
    expect((await call<{ me: Me }>(DANA, 'GET', '/api/me')).data.me.notifyEmail).toBe(true);
  });

  it('a user can turn email off', async () => {
    expect((await call(NOA, 'PUT', '/api/me/notifications', { email: false })).status).toBe(200);
    expect((await call<{ me: Me }>(NOA, 'GET', '/api/me')).data.me.notifyEmail).toBe(false);
    expect((await call(NOA, 'PUT', '/api/me/notifications', { email: 'no' })).status).toBe(400);
  });

  let first: string;
  it('opening an auction emails its pool, except whoever turned email off', async () => {
    first = (await openAuction('ניקיון המטבח', [ADMIN, DANA, YOSSI, NOA])).id;
    const [m, ...rest] = sent();
    expect(rest).toHaveLength(0);
    expect(m.to).toEqual([ADMIN, DANA, YOSSI].sort());
    expect(m.subject).toBe('מכרז חדש: ניקיון המטבח');
    expect(m.headers.to).toContain('<bot@test.com>'); // recipients stay hidden from each other
    expect(m.text).toContain('ניקיון המטבח\r\nסוג תורנות: תורנות גנרית');
    expect(m.text).toContain('מועד אחרון להצעות: יום רביעי, 2 בדצמבר בשעה 10:00');
    expect(m.text).toContain('מחיר פתיחה: 10 שיבולים');
    expect(m.text).toContain('להגשת הצעה: https://duty.example/');
    expect(m.html).toContain('dir="rtl"');
  });

  it('closing emails the winner and the price', async () => {
    for (const [who, amount] of [
      [ADMIN, 9],
      [DANA, 4],
      [YOSSI, 7],
      [NOA, 8],
    ] as const)
      await call(who, 'POST', `/api/auctions/${first}/bid`, { amount });
    expect((await call(ADMIN, 'POST', `/api/admin/auctions/${first}/close`)).status).toBe(200);
    const [m] = sent();
    expect(m.subject).toBe('המכרז נסגר: ניקיון המטבח');
    expect(m.text).toContain('הזוכה: דנה כהן, עם ההצעה הנמוכה ביותר: 4 שיבולים.');
    expect(m.text).toContain('שאר 3 האנשים בפוטנציאל משלמים אותו בחלקים שווים: כ-1.33 שיבולים לאחד.');
  });

  it('voiding a result emails the pool', async () => {
    expect((await call(ADMIN, 'POST', `/api/admin/auctions/${first}/void`, { note: 'נרשם בטעות' })).status).toBe(200);
    const [m] = sent();
    expect(m.subject).toBe('תוצאת המכרז בוטלה: ניקיון המטבח');
    expect(m.text).toContain('סיבה: נרשם בטעות');
  });

  it('people added to an open pool get their own notice, and cancelling reaches everyone', async () => {
    const { id } = await openAuction('סידור המחסן', [ADMIN, DANA]);
    outbox.length = 0;
    expect((await call(ADMIN, 'POST', `/api/admin/auctions/${id}/pool`, { add: [ids[YOSSI]], remove: [] })).status).toBe(200);
    let [m, ...rest] = sent();
    expect(rest).toHaveLength(0);
    expect(m.to).toEqual([YOSSI]);
    expect(m.subject).toBe('נוספת למכרז: סידור המחסן');

    outbox.length = 0;
    expect((await call(ADMIN, 'POST', `/api/admin/auctions/${id}/cancel`)).status).toBe(200);
    [m] = sent();
    expect(m.to).toEqual([ADMIN, DANA, YOSSI].sort());
    expect(m.subject).toBe('המכרז בוטל: סידור המחסן');
    expect((await call(ADMIN, 'POST', `/api/admin/auctions/${id}/cancel`)).status).toBe(409);
  });

  it('the cron closes an auction nobody bid on and emails the lottery result', async () => {
    const { id } = await openAuction('הכנת חדר', [DANA, YOSSI], 1);
    outbox.length = 0;
    clock += 2 * 3600_000;
    expect(await closeDueAuctions(env.DB, iso(clock), rng)).toBe(1);
    expect(await deliverOutbox(env.DB, env, mailer, iso(clock))).toBe(1);
    const [m] = sent();
    expect(m.subject).toBe('המכרז נסגר: הכנת חדר');
    expect(m.text).toMatch(/התורנות הוגרלה במחיר הייחוס, 10 שיבולים\. הזוכה בהגרלה: (דנה כהן|יוסי לוי)\./);
    expect(id).toBeTruthy();
  });

  it('a bankrupt member in the pool means a forced allocation notice', async () => {
    await call(ADMIN, 'POST', `/api/admin/users/${ids[YOSSI]}/adjust`, { amount: -300, note: 'בדיקה' });
    const r = await openAuction('שמירה', [DANA, YOSSI]);
    expect(r.forced).toBe(true);
    const [m] = sent();
    expect(m.subject).toBe('שיבוץ כפוי: שמירה');
    expect(m.text).toContain('התורנות שובצה ליוסי לוי במחיר הייחוס');
    await call(ADMIN, 'POST', `/api/admin/users/${ids[YOSSI]}/adjust`, { amount: 300, note: 'החזרה' });
  });

  it('a failed send waits and retries, and staff can see why', async () => {
    failWith = '421 4.7.0 Try again later';
    await openAuction('תורנות ראיונות', [ADMIN, DANA]);
    expect(outbox).toHaveLength(0);
    let status = (await call<MailStatus>(ADMIN, 'GET', '/api/admin/mail')).data;
    expect(status).toMatchObject({ configured: true, from: 'bot@test.com', pending: 1, lastError: '421 4.7.0 Try again later' });

    failWith = null;
    expect(await deliverOutbox(env.DB, env, mailer, iso(clock + 60_000))).toBe(0); // not yet: waits 5 minutes
    expect(await deliverOutbox(env.DB, env, mailer, iso(clock + 6 * 60_000))).toBe(1);
    expect(sent()[0].subject).toBe('מכרז חדש: תורנות ראיונות');
    status = (await call<MailStatus>(ADMIN, 'GET', '/api/admin/mail')).data;
    expect(status).toMatchObject({ pending: 0, lastError: null });
    expect(status.lastSentAt).not.toBeNull();
  });

  it('without SMTP settings nothing is sent and nothing piles up', async () => {
    const off = { ...env, SMTP_USER: undefined, SMTP_PASSWORD: undefined } as Env;
    const r = await call<{ id: string }>(
      ADMIN,
      'POST',
      '/api/admin/auctions',
      {
        dutyTypeId: typeId(),
        title: 'בלי מייל',
        description: '',
        dutyStart: null,
        dutyEnd: null,
        deadline: iso(clock + 24 * 3600_000),
        poolUserIds: [ids[ADMIN], ids[DANA]],
      },
      off,
    );
    expect(r.status).toBe(200);
    expect(outbox).toHaveLength(0);
    expect((await call<MailStatus>(ADMIN, 'GET', '/api/admin/mail', undefined, off)).data).toMatchObject({ configured: false, pending: 0 });
    expect(await deliverOutbox(env.DB, env, mailer, iso(clock + 3600_000))).toBe(0); // turning email on later sends no old notices
  });

  it('staff can send themselves a test email', async () => {
    expect((await call(ADMIN, 'POST', '/api/admin/mail/test')).status).toBe(200);
    const [m] = sent();
    expect(m.to).toEqual([ADMIN]);
    expect(m.subject).toBe('בדיקת מייל מבורסת התורנויות');
    failWith = '535 5.7.8 Username and Password not accepted';
    const r = await call<{ error: string }>(ADMIN, 'POST', '/api/admin/mail/test');
    expect(r.status).toBe(502);
    expect(r.data.error).toContain('535');
    expect((await call(DANA, 'POST', '/api/admin/mail/test')).status).toBe(403);
  });

  it('expires notices that could not be sent for two days', async () => {
    failWith = 'connection refused';
    await openAuction('ישנה', [ADMIN, DANA], 100);
    failWith = null;
    clock += 49 * 3600_000;
    expect(await deliverOutbox(env.DB, env, mailer, iso(clock))).toBe(0);
    expect(outbox).toHaveLength(0);
    expect((await call<MailStatus>(ADMIN, 'GET', '/api/admin/mail')).data).toMatchObject({ pending: 0, failed: 1 });
  });
});
