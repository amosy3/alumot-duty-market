// Email notices end to end: the API queues them with each auction change and sends them through a fake mailer,
// one personal message per recipient.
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
import { decodeHeader, parseMail } from './mail-helpers';

let env: Env;
let dispose: () => Promise<void>;
let clock = Date.parse('2026-12-01T08:00:00.000Z');
const rng = seededRng(11);
const iso = (ms: number) => new Date(ms).toISOString();

/** Records what would have been sent; can fail everything, or chosen addresses. */
const outbox: Envelope[] = [];
let failWith: string | null = null;
const failFor = new Map<string, { error: string; permanent: boolean }>();
const mailer: Mailer = {
  async send(mails) {
    return mails.map((m) => {
      if (failWith) return { ok: false as const, error: failWith };
      const f = failFor.get(m.to[0]);
      if (f) return { ok: false as const, ...f };
      outbox.push(m);
      return { ok: true as const, rejected: [] };
    });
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
  failFor.clear();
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

/** Sent messages, keyed by recipient. */
const sent = () => {
  const by: Record<string, ReturnType<typeof parseMail> & { to: string[] }> = {};
  for (const m of outbox) {
    expect(m.to).toHaveLength(1);
    by[m.to[0]] = { to: m.to, ...parseMail(m.data) };
  }
  return by;
};
const recipients = () => outbox.map((m) => m.to[0]).sort();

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
    expect((await call<{ mailFrom: string }>(DANA, 'GET', '/api/config')).data.mailFrom).toBe('bot@test.com');
  });

  it('a user can turn email off', async () => {
    expect((await call(NOA, 'PUT', '/api/me/notifications', { email: false })).status).toBe(200);
    expect((await call<{ me: Me }>(NOA, 'GET', '/api/me')).data.me.notifyEmail).toBe(false);
    expect((await call(NOA, 'PUT', '/api/me/notifications', { email: 'no' })).status).toBe(400);
  });

  let first: string;
  it('opening an auction sends each member of the pool a personal email, except whoever turned email off', async () => {
    first = (await openAuction('ניקיון המטבח', [ADMIN, DANA, YOSSI, NOA])).id;
    expect(recipients()).toEqual([ADMIN, DANA, YOSSI].sort());
    const m = sent()[DANA];
    expect(m.subject).toBe('מכרז חדש: ניקיון המטבח');
    expect(decodeHeader(m.headers.to)).toBe('דנה כהן <dana@test.com>');
    expect(m.headers['message-id']).toMatch(/@duty\.example>$/);
    expect(m.text.startsWith('שלום דנה,')).toBe(true);
    expect(m.text).toContain('ניקיון המטבח\r\nסוג תורנות: תורנות גנרית');
    expect(m.text).toContain('מועד אחרון להצעות: יום רביעי, 2 בדצמבר בשעה 10:00');
    expect(m.text).toContain('מחיר פתיחה, והמקסימום להצעה: 10 שיבולים');
    expect(m.text).toContain('להגשת הצעה: https://duty.example/');
    expect(m.text).toContain('כדאי להוסיף את הכתובת bot@test.com לאנשי הקשר');
    expect(m.html).toContain('dir="rtl"');
  });

  it('closing tells the winner they won, and everyone else who won and what they pay', async () => {
    for (const [who, amount] of [
      [ADMIN, 9],
      [DANA, 4],
      [YOSSI, 7],
      [NOA, 8],
    ] as const)
      await call(who, 'POST', `/api/auctions/${first}/bid`, { amount });
    expect((await call(ADMIN, 'POST', `/api/admin/auctions/${first}/close`)).status).toBe(200);
    const by = sent();
    expect(Object.keys(by).sort()).toEqual([ADMIN, DANA, YOSSI].sort());
    expect(by[DANA].subject).toBe('זכית: ניקיון המטבח');
    expect(by[DANA].text).toContain('זכית בתורנות, עם ההצעה הנמוכה ביותר: 4 שיבולים.');
    expect(by[DANA].text).toContain('הסכום נכנס ליתרה שלך: 3 האנשים האחרים בפוטנציאל משלמים אותו בחלקים שווים.');
    expect(by[YOSSI].subject).toBe('המכרז נסגר: ניקיון המטבח');
    expect(by[YOSSI].text).toContain('הזוכה: דנה כהן, עם ההצעה הנמוכה ביותר: 4 שיבולים.');
    expect(by[YOSSI].text).toContain('שאר 3 האנשים בפוטנציאל משלמים אותו בחלקים שווים: כ-1.33 שיבולים לאחד.');

    // The price over the auction, as a picture: the same one for everyone.
    for (const who of [ADMIN, DANA, YOSSI]) {
      const m = by[who];
      expect(m.headers['content-type']).toMatch(/^multipart\/related;/);
      expect(m.images).toHaveLength(1);
      const [img] = m.images;
      expect(img).toMatchObject({ cid: `price-${first}@alumot`, contentType: 'image/png', filename: 'price.png' });
      expect([...img.bytes.subarray(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
      expect(img.bytes.readUInt32BE(16)).toBe(600); // width, from IHDR
      expect(m.html).toContain(`src="cid:price-${first}@alumot"`);
      expect(m.html).toContain('הקו המקווקו הכתום הוא מחיר הפתיחה');
      expect(m.text).toContain('ההצעה הנמוכה לאורך המכרז.');
    }
    expect(by[ADMIN].images[0].bytes.equals(by[YOSSI].images[0].bytes)).toBe(true);
  });

  it('voiding a result emails the pool', async () => {
    expect((await call(ADMIN, 'POST', `/api/admin/auctions/${first}/void`, { note: 'נרשם בטעות' })).status).toBe(200);
    expect(recipients()).toEqual([ADMIN, DANA, YOSSI].sort());
    expect(sent()[YOSSI].subject).toBe('תוצאת המכרז בוטלה: ניקיון המטבח');
    expect(sent()[YOSSI].text).toContain('סיבה: נרשם בטעות');
  });

  it('people added to an open pool get their own notice, and cancelling reaches everyone', async () => {
    const { id } = await openAuction('סידור המחסן', [ADMIN, DANA]);
    outbox.length = 0;
    expect((await call(ADMIN, 'POST', `/api/admin/auctions/${id}/pool`, { add: [ids[YOSSI]], remove: [] })).status).toBe(200);
    expect(recipients()).toEqual([YOSSI]);
    expect(sent()[YOSSI].subject).toBe('נוספת למכרז: סידור המחסן');

    outbox.length = 0;
    expect((await call(ADMIN, 'POST', `/api/admin/auctions/${id}/cancel`)).status).toBe(200);
    expect(recipients()).toEqual([ADMIN, DANA, YOSSI].sort());
    expect(sent()[ADMIN].subject).toBe('המכרז בוטל: סידור המחסן');
    expect((await call(ADMIN, 'POST', `/api/admin/auctions/${id}/cancel`)).status).toBe(409);
  });

  it('the cron closes an auction nobody bid on and emails the lottery result', async () => {
    await openAuction('הכנת חדר', [DANA, YOSSI], 1);
    outbox.length = 0;
    clock += 2 * 3600_000;
    expect(await closeDueAuctions(env.DB, iso(clock), rng)).toBe(1);
    expect(await deliverOutbox(env.DB, env, mailer, iso(clock))).toBe(1);
    const by = sent();
    const [winner, other] = by[DANA].subject.startsWith('זכית') ? [DANA, YOSSI] : [YOSSI, DANA];
    expect(by[winner].subject).toBe('זכית: הכנת חדר');
    expect(by[winner].text).toContain('לא הוגשו הצעות, והתורנות הוגרלה. עלית בהגרלה, במחיר הייחוס: 10 שיבולים.');
    expect(by[other].subject).toBe('המכרז נסגר: הכנת חדר');
    expect(by[other].text).toMatch(/התורנות הוגרלה במחיר הייחוס, 10 שיבולים\. הזוכה בהגרלה: (דנה כהן|יוסי לוי)\./);
    // No bids, no graph.
    expect(by[winner].images).toHaveLength(0);
    expect(by[winner].headers['content-type']).toMatch(/^multipart\/alternative;/);
  });

  it('a bankrupt member in the pool means a forced allocation notice', async () => {
    await call(ADMIN, 'POST', `/api/admin/users/${ids[YOSSI]}/adjust`, { amount: -300, note: 'בדיקה' });
    const r = await openAuction('שמירה', [DANA, YOSSI]);
    expect(r.forced).toBe(true);
    expect(sent()[YOSSI].subject).toBe('שובצת: שמירה');
    expect(sent()[YOSSI].text).toContain('התורנות שובצה לך בלי מכרז, כי היית בפשיטת רגל.');
    expect(sent()[DANA].subject).toBe('שיבוץ כפוי: שמירה');
    expect(sent()[DANA].text).toContain('התורנות שובצה ליוסי לוי במחיר הייחוס');
    expect(sent()[DANA].images).toHaveLength(0);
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
    expect(recipients()).toEqual([ADMIN, DANA].sort());
    status = (await call<MailStatus>(ADMIN, 'GET', '/api/admin/mail')).data;
    expect(status).toMatchObject({ pending: 0, lastError: null });
    expect(status.lastSentAt).not.toBeNull();
  });

  it('a retry sends only to whoever did not get it', async () => {
    failFor.set(DANA, { error: '421 4.7.0 Try again later', permanent: false });
    await openAuction('ניקיון חצר', [ADMIN, DANA, YOSSI]);
    expect(recipients()).toEqual([ADMIN, YOSSI].sort());
    outbox.length = 0;
    failFor.clear();
    expect(await deliverOutbox(env.DB, env, mailer, iso(clock + 6 * 60_000))).toBe(1);
    expect(recipients()).toEqual([DANA]);
  });

  it('a refused address is not retried', async () => {
    failFor.set(YOSSI, { error: '550 5.1.1 No such user', permanent: true });
    await openAuction('חלוקת דואר', [DANA, YOSSI]);
    expect(recipients()).toEqual([DANA]);
    expect((await call<MailStatus>(ADMIN, 'GET', '/api/admin/mail')).data.pending).toBe(0);
  });

  it('a big pool goes out over several runs, without repeats', async () => {
    failWith = 'connection refused';
    await openAuction('סדר בארכיון', [ADMIN, DANA, YOSSI]);
    failWith = null;
    const later = iso(clock + 6 * 60_000);
    expect(await deliverOutbox(env.DB, env, mailer, later, 2)).toBe(0);
    expect(outbox).toHaveLength(2);
    expect(await deliverOutbox(env.DB, env, mailer, later, 2)).toBe(1);
    expect(recipients()).toEqual([ADMIN, DANA, YOSSI].sort());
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
    expect(recipients()).toEqual([ADMIN]);
    expect(sent()[ADMIN].subject).toBe('בדיקת מייל מבורסת התורנויות');
    expect(sent()[ADMIN].text.startsWith('שלום מנהלת,')).toBe(true);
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
