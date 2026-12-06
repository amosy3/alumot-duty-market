// The site's own email verification: the link goes out from the site's address, opening it lets the account in,
// with a cooldown and daily caps, and Firebase's email as the fallback when the site cannot send.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { getPlatformProxy } from 'wrangler';
import { handleApi } from '../src/worker/api';
import { seededRng } from '../src/worker/engine';
import type { Env } from '../src/worker/env';
import type { Mailer } from '../src/worker/mailer';
import type { Envelope, SendResult } from '../src/worker/smtp';
import { sendVerification, verifiedBySite } from '../src/worker/verify';
import type { Me } from '../src/shared/types';
import { parseMail } from './mail-helpers';

let env: Env;
let dispose: () => Promise<void>;
let clock = Date.parse('2026-12-06T19:00:00.000Z');
const rng = seededRng(3);
const iso = (ms: number) => new Date(ms).toISOString();

const sent: Envelope[] = [];
let answer: SendResult | null = null;
const mailer: Mailer = {
  async send(mails) {
    if (answer) return mails.map(() => answer!);
    sent.push(...mails);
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
  sent.length = 0;
  answer = null;
});

/** `who` signed in with an address Firebase has not verified. */
async function call<T = Record<string, unknown>>(who: string | null, method: string, path: string, body?: unknown, e: Env = env) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (who) Object.assign(headers, { 'x-dev-email': who, 'x-dev-unverified': '1' });
  const res = await handleApi(
    new Request(`http://localhost${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }),
    e,
    { now: iso(clock), rng, mailer },
  );
  return { status: res.status, data: (await res.json()) as T };
}

const send = (who: string, auto = false) => call<{ status: string; to?: string; retryAfter?: number; error?: string }>(who, 'POST', '/api/verify-email/send', { auto });
const confirm = (token: string) => call<{ email?: string; error?: string }>(null, 'POST', '/api/verify-email/confirm', { token });
const tokenOf = (m: Envelope) => /token=([A-Za-z0-9_-]+)/.exec(parseMail(m.data).text)![1];

describe('email verification by the site', () => {
  const NOAM = 'noam@test.com';
  let first: string;

  it('an unverified account sees nothing until the address is verified', async () => {
    expect((await call(NOAM, 'GET', '/api/me')).data).toEqual({ emailVerified: false, me: null });
    expect((await call(NOAM, 'GET', '/api/lists')).status).toBe(403);
  });

  it('opening the screen sends one link, from the site, to the address', async () => {
    const r = await send(NOAM, true);
    expect(r.data).toEqual({ status: 'sent', to: NOAM });
    expect(sent).toHaveLength(1);
    expect(sent[0].to).toEqual([NOAM]);
    expect(sent[0].from).toBe('bot@test.com');
    const m = parseMail(sent[0].data);
    expect(m.subject).toBe('אימות כתובת המייל לבורסת התורנויות');
    expect(m.text).toContain('נרשמת לבורסת התורנויות של אלומות עם הכתובת הזו.');
    expect(m.text).toMatch(/אימות כתובת המייל: https:\/\/duty\.example\/auth\/action\?mode=siteVerify&token=[A-Za-z0-9_-]{43}/);
    expect(m.text).not.toContain('פרופיל'); // no notice footer: this person is not a member yet
    first = tokenOf(sent[0]);

    // Opening the screen again sends nothing; asking again within a minute waits.
    expect((await send(NOAM, true)).data).toMatchObject({ status: 'wait' });
    const again = await send(NOAM);
    expect(again.data.status).toBe('wait');
    expect(again.data.retryAfter).toBe(60);
    expect(sent).toHaveLength(1);
  });

  it('a new link replaces the previous one', async () => {
    clock += 61_000;
    expect((await send(NOAM)).data.status).toBe('sent');
    const second = tokenOf(sent[0]);
    expect((await confirm(first)).status).toBe(400);
    expect((await confirm('x'.repeat(43))).status).toBe(400);

    const ok = await confirm(second);
    expect(ok.status).toBe(200);
    expect(ok.data.email).toBe(NOAM);
    expect((await confirm(second)).status).toBe(200); // a second click still says "verified"
  });

  it('after the link, the account goes on to registration', async () => {
    const me = await call<{ emailVerified: boolean; me: Me | null }>(NOAM, 'GET', '/api/me');
    expect(me.data.emailVerified).toBe(true);
    expect(me.data.me?.status).toBe('new');
    expect((await call(NOAM, 'GET', '/api/lists')).status).toBe(200);
    expect((await send(NOAM)).data.status).toBe('verified');
  });

  it('caps the links per address per day', async () => {
    const who = 'many@test.com';
    for (let i = 0; i < 6; i++) {
      expect((await send(who)).data.status).toBe('sent');
      clock += 61_000;
    }
    const r = await send(who);
    expect(r.status).toBe(429);
    expect(r.data.error).toContain('שלחנו היום כבר כמה מיילים');
  });

  it('an address the mail server refuses is named as the problem; a passing failure falls back to Firebase', async () => {
    const who = 'typo@test.com';
    answer = { ok: false, error: '550 no such user', permanent: true };
    const refused = await send(who);
    expect(refused.status).toBe(400);
    expect(refused.data.error).toContain('שרת המייל דחה את הכתובת');

    answer = null;
    expect((await send(who)).data.status).toBe('sent'); // the failed try did not hold the cooldown
    const link = tokenOf(sent[0]);
    clock += 61_000;
    answer = { ok: false, error: 'connection reset' };
    expect((await send(who)).data.status).toBe('fallback');
    expect((await confirm(link)).status).toBe(200); // the earlier link still works
  });

  it('Firebase sends when the site has no email set up, and an expired link stops working', async () => {
    const noMail = { ...env, SMTP_USER: '', SMTP_PASSWORD: '' } as Env;
    expect((await call('plain@test.com', 'POST', '/api/verify-email/send', { auto: true }, noMail)).data.status).toBe('fallback');

    expect((await send('late@test.com')).data.status).toBe('sent');
    const link = tokenOf(sent[0]);
    clock += 49 * 3600_000;
    expect((await confirm(link)).status).toBe(400);
  });

  it('a verified address counts only for the address the link went to', async () => {
    const ident = { uid: 'firebase-uid-1', email: 'old@test.com', emailVerified: false, name: null };
    expect((await sendVerification(env.DB, env, mailer, ident, { auto: false, origin: 'http://x' }, iso(clock))).status).toBe('sent');
    expect((await confirm(tokenOf(sent[0]))).status).toBe(200);
    expect(await verifiedBySite(env.DB, ident)).toBe(true);
    expect(await verifiedBySite(env.DB, { ...ident, email: 'new@test.com' })).toBe(false);

    // A link to a new address clears the old one's standing and its link.
    sent.length = 0;
    await sendVerification(env.DB, env, mailer, { ...ident, email: 'new@test.com' }, { auto: false, origin: 'http://x' }, iso(clock));
    expect(await verifiedBySite(env.DB, ident)).toBe(false);
  });
});
