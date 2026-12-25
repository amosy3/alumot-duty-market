// The site's check of its own settings: each check against a fake Firebase and mail server, the stored report,
// and the email to the admins when a check starts failing or recovers.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { getPlatformProxy } from 'wrangler';
import { handleApi } from '../src/worker/api';
import { seededRng } from '../src/worker/engine';
import type { Env } from '../src/worker/env';
import { type HealthDeps, markCron, runHealth } from '../src/worker/health';
import type { Envelope } from '../src/worker/smtp';
import type { HealthReport, Lists, Me } from '../src/shared/types';
import { parseMail } from './mail-helpers';

let env: Env;
let dispose: () => Promise<void>;
let clock = Date.parse('2026-12-06T20:00:00.000Z');
const iso = (ms: number) => new Date(ms).toISOString();

/** A fake Firebase: what each endpoint answers, and what it was asked. */
const firebase = {
  domains: ['localhost', 'alumot-duty-market.firebaseapp.com', 'duty.example'],
  google: 'on' as 'on' | 'off',
  signUp: 'ok' as 'ok' | 'limited',
  calls: [] as string[],
  deleted: [] as string[],
};
const sent: Envelope[] = [];
let smtpLogin: { ok: true } | { ok: false; error: string } = { ok: true };
let verifyWorks = true;

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
let sampleAnswer: { ok: true; rejected: string[] } | { ok: false; error: string; permanent?: boolean } | null = null;
const deps: HealthDeps = {
  fetch: async (input, init) => {
    const url = new URL(String(input));
    const path = url.pathname.replace('/v1/', '');
    firebase.calls.push(path);
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (path === 'projects') return json(200, { projectId: '1', authorizedDomains: firebase.domains });
    if (path === 'accounts:createAuthUri')
      return firebase.google === 'on' ? json(200, { authUri: 'https://accounts.google.com/o/oauth2/auth?x', providerId: 'google.com' }) : json(400, { error: { message: 'OPERATION_NOT_ALLOWED' } });
    if (path === 'accounts:signUp')
      return firebase.signUp === 'ok' ? json(200, { idToken: `token:${body.email}`, localId: 'u1' }) : json(400, { error: { message: 'TOO_MANY_ATTEMPTS_TRY_LATER' } });
    if (path === 'accounts:delete') {
      firebase.deleted.push(body.idToken);
      return json(200, {});
    }
    return json(404, { error: { message: 'NOT_FOUND' } });
  },
  mailer: {
    async send(mails) {
      sent.push(...mails);
      return mails.map((m) => (sampleAnswer && parseMail(m.data).subject.startsWith('אימות כתובת המייל') ? sampleAnswer : { ok: true as const, rejected: [] }));
    },
    login: async () => smtpLogin,
  },
  verify: async (token) => (verifyWorks ? { email: token.replace('token:', ''), emailVerified: false } : null),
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
  sent.length = 0;
  firebase.calls.length = 0;
  firebase.deleted.length = 0;
});

async function call<T>(who: string | null, method: string, path: string, body?: unknown) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (who) headers['x-dev-email'] = who;
  const res = await handleApi(new Request(`http://localhost${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), env, {
    now: iso(clock),
    rng: seededRng(1),
  });
  return { status: res.status, data: (await res.json()) as T };
}

const check = (r: HealthReport, id: string) => r.checks.find((c) => c.id === id)!;
/** Emails to the admins; the sample verification email also goes through the mailer. */
const alerts = () => sent.filter((m) => !parseMail(m.data).subject.startsWith('אימות כתובת המייל'));
const samples = () => sent.filter((m) => parseMail(m.data).subject.startsWith('אימות כתובת המייל'));
const health = () => runHealth(env.DB, env, deps, iso(clock));

describe('the site checks its own settings', () => {
  it('sets up an admin and a member', async () => {
    const lists = (await call<Lists>('admin@test.com', 'GET', '/api/lists')).data;
    for (const email of ['admin@test.com', 'member@test.com']) {
      await call(email, 'POST', '/api/register', {
        fullName: email === 'admin@test.com' ? 'אוהד מנהל' : 'חבר',
        branch: lists.branches[0].value,
        rank: lists.ranks[0].value,
        serviceStatus: lists.statuses[0].value,
        exemptionNote: '',
      });
    }
    const id = (await call<{ me: Me }>('member@test.com', 'GET', '/api/me')).data.me.id;
    await call('admin@test.com', 'POST', `/api/admin/users/${id}/approve`, { exemptionDutyTypeIds: [] });
  });

  it('everything works: all checks pass, the test account is deleted, and no email goes out', async () => {
    expect(check(await health(), 'cron')).toMatchObject({ status: 'skip' }); // no run recorded yet
    firebase.deleted.length = 0;
    await markCron(env.DB, iso(clock - 3 * 60_000));
    const r = await health();
    expect(r.ok).toBe(true);
    expect(r.checks.map((c) => [c.id, c.status])).toEqual([
      ['firebase_domain', 'ok'],
      ['google_signin', 'ok'],
      ['email_signup', 'ok'],
      ['smtp', 'ok'],
      ['verify_mail', 'ok'],
      ['cron', 'ok'],
      ['results', 'ok'],
    ]);
    expect(check(r, 'cron').detail).toBe('רצה לפני 3 דקות');
    expect(firebase.deleted).toHaveLength(1);
    expect(firebase.deleted[0]).toMatch(/^token:selftest-[0-9a-f]{8}@example\.com$/);
    expect(alerts()).toHaveLength(0);
    // The sample verification email went to the site's own mailbox, at most once an hour.
    expect(samples().map((m) => m.to[0])).toEqual(['bot@test.com']);
  });

  it('the sample verification email runs at most hourly, unless asked for', async () => {
    sent.length = 0;
    clock += 60_000;
    expect(check(await health(), 'verify_mail').at).toBe(iso(clock - 60_000));
    expect(samples()).toHaveLength(0);
    await runHealth(env.DB, env, deps, iso(clock), { probe: true });
    expect(samples()).toHaveLength(1);
  });

  it('a verification email the mail server refuses fails its check, without addresses, and the admins hear', async () => {
    sampleAnswer = { ok: false, error: '550 5.7.1 <bot@test.com> This message is not RFC 5322 compliant', permanent: true };
    clock += 60_000;
    const r = await runHealth(env.DB, env, deps, iso(clock), { probe: true });
    sampleAnswer = null;
    expect(check(r, 'verify_mail')).toMatchObject({ status: 'fail' });
    expect(check(r, 'verify_mail').detail).toBe('שרת המייל לא קיבל את מייל האימות: 550 5.7.1 <כתובת> This message is not RFC 5322 compliant');
    expect(alerts().map((m) => parseMail(m.data).subject)).toEqual(['בורסת התורנויות: נמצאה בעיה בהגדרות']);

    clock += 60_000;
    expect(check(await runHealth(env.DB, env, deps, iso(clock), { probe: true }), 'verify_mail').status).toBe('ok');
  });

  it('a broken setting fails its check and the admins get one email about it', async () => {
    firebase.domains = ['localhost', 'alumot-duty-market.firebaseapp.com'];
    firebase.google = 'off';
    clock += 60_000;
    const r = await health();
    expect(r.ok).toBe(false);
    expect(check(r, 'firebase_domain')).toMatchObject({ status: 'fail' });
    expect(check(r, 'firebase_domain').detail).toContain('duty.example חסרה ב-Authentication → Settings → Authorized domains');
    expect(check(r, 'google_signin').detail).toBe('Google כבוי ב-Authentication → Sign-in method');

    expect(alerts().map((m) => m.to[0])).toEqual(['admin@test.com']);
    const m = parseMail(alerts()[0].data);
    expect(m.subject).toBe('בורסת התורנויות: נמצאה בעיה בהגדרות');
    expect(m.text).toContain('שלום אוהד,');
    expect(m.text).toContain('✗ כתובת האתר מאושרת ב-Firebase:');
    expect(m.text).toContain('✗ כניסה עם Google: Google כבוי');
    expect(m.text).toContain('להגדרות באתר: https://duty.example/#/admin/settings');

    // The same problem again: no second email, until the daily run reminds.
    sent.length = 0;
    clock += 60_000;
    expect((await health()).ok).toBe(false);
    expect(alerts()).toHaveLength(0);
    await runHealth(env.DB, env, deps, iso(clock), { daily: true });
    expect(alerts().map((m) => parseMail(m.data).subject)).toEqual(['בורסת התורנויות: נמצאה בעיה בהגדרות']);
    sent.length = 0;
  });

  it('when it is fixed, the admins hear that too', async () => {
    firebase.domains.push('duty.example');
    firebase.google = 'on';
    clock += 60_000;
    expect((await health()).ok).toBe(true);
    const m = parseMail(alerts()[0].data);
    expect(m.subject).toBe('בורסת התורנויות: הבעיה נפתרה');
    expect(m.text).toContain('✓ כניסה עם Google: חזר לעבוד');
  });

  it('an unclear answer from Firebase, or none at all, is shown without an alarm', async () => {
    const real = deps.fetch;
    deps.fetch = async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path.endsWith('accounts:createAuthUri')) return json(400, { error: { message: 'INVALID_CONTINUE_URI' } });
      if (path.endsWith('/projects')) throw new Error('network is down');
      return real(input, init);
    };
    const r = await health();
    deps.fetch = real;
    expect(check(r, 'google_signin')).toMatchObject({ status: 'skip', detail: 'תשובה לא צפויה מ-Firebase: INVALID_CONTINUE_URI' });
    expect(check(r, 'firebase_domain')).toMatchObject({ status: 'skip', detail: 'לא הצלחתי להגיע ל-Firebase: network is down' });
    expect(r.ok).toBe(true);
    expect(alerts()).toHaveLength(0);
  });

  it('a passing Firebase limit is not a failure; a token the server rejects is, and the test account is still deleted', async () => {
    firebase.signUp = 'limited';
    let r = await health();
    expect(check(r, 'email_signup').status).toBe('skip');
    expect(r.ok).toBe(true);

    firebase.signUp = 'ok';
    verifyWorks = false;
    r = await health();
    expect(check(r, 'email_signup')).toMatchObject({ status: 'fail' });
    expect(check(r, 'email_signup').detail).toContain('FIREBASE_PROJECT_ID');
    expect(firebase.deleted).toHaveLength(1);
    verifyWorks = true;
  });

  it('checks the mail login and the 5-minute task', async () => {
    smtpLogin = { ok: false, error: '535 5.7.8 Username and Password not accepted' };
    clock += 20 * 60_000;
    const r = await health();
    expect(check(r, 'smtp').detail).toContain('535 5.7.8');
    expect(check(r, 'cron')).toMatchObject({ status: 'fail' });
    expect(check(r, 'cron').detail).toContain('לא רצה כבר');
    smtpLogin = { ok: true };
  });

  it('flags an auction that was decided with no winners recorded, and says if the old record has them', async () => {
    const db = env.DB;
    const user = await db.prepare(`INSERT INTO users (auth_uid, email, full_name, role, status, created_at) VALUES ('uid-w', 'w@test.com', 'וו', 'user', 'active', ?) RETURNING id`)
      .bind(iso(clock))
      .first<{ id: number }>();
    const type = await db.prepare(`SELECT id FROM duty_types LIMIT 1`).first<{ id: number }>();
    await db
      .prepare(
        `INSERT INTO auctions (id, duty_type_id, title, description, deadline, status, method, winner_id, price_cents, created_at, closed_at)
         VALUES ('old-1', ?, 'ישן', '', ?, 'closed', 'auction', ?, 700, ?, ?)`,
      )
      .bind(type!.id, iso(clock), user!.id, iso(clock), iso(clock))
      .run();
    const r = await health();
    expect(check(r, 'results')).toMatchObject({ status: 'fail' });
    expect(check(r, 'results').detail).toBe('ל-1 מכרזים שנסגרו אין זוכים רשומים, ול-1 מהם יש זוכה ברישום הישן');
    await db.prepare(`INSERT INTO auction_seats (auction_id, seat, method, winner_id, price_cents) VALUES ('old-1', 1, 'auction', ?, 700)`).bind(user!.id).run();
    expect(check(await health(), 'results')).toMatchObject({ status: 'ok' });
  });

  it('the report is readable by staff, and /api/health serves it without checking again for 10 minutes', async () => {
    await markCron(env.DB, iso(clock));
    const stored = await health();
    expect((await call<HealthReport>('admin@test.com', 'GET', '/api/admin/health')).data).toEqual(stored);
    expect((await call('member@test.com', 'GET', '/api/admin/health')).status).toBe(403);

    firebase.calls.length = 0;
    clock += 5 * 60_000;
    const pub = await call<HealthReport>(null, 'GET', '/api/health');
    expect(pub.status).toBe(200);
    expect(pub.data).toEqual(stored);
    expect(firebase.calls).toHaveLength(0);
  });
});
