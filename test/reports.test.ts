// Reports from browsers: anyone can send one, staff see who sent it, and everyone else sees it without names,
// addresses or link codes. Limited per address and per day; kept for 30 days.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getPlatformProxy } from 'wrangler';
import { handleApi } from '../src/worker/api';
import { seededRng } from '../src/worker/engine';
import type { Env } from '../src/worker/env';
import { browserOf, pruneReports, scrub } from '../src/worker/reports';
import type { ClientReport, Lists } from '../src/shared/types';

let env: Env;
let dispose: () => Promise<void>;
let clock = Date.parse('2026-12-15T09:00:00.000Z');
const iso = (ms: number) => new Date(ms).toISOString();

beforeAll(async () => {
  const proxy = await getPlatformProxy<Env>({ configPath: 'wrangler.jsonc', persist: false });
  env = { ...proxy.env, DEV_AUTH: '1', ADMIN_EMAILS: 'admin@test.com' } as Env;
  dispose = proxy.dispose;
});
afterAll(async () => dispose?.());

const CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

async function call<T>(opts: { who?: string; ip?: string; ua?: string }, method: string, path: string, body?: unknown) {
  const headers: Record<string, string> = { 'content-type': 'application/json', 'user-agent': opts.ua ?? CHROME, 'cf-connecting-ip': opts.ip ?? '10.0.0.1' };
  if (opts.who) headers['x-dev-email'] = opts.who;
  const res = await handleApi(new Request(`http://localhost${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), env, {
    now: iso(clock),
    rng: seededRng(1),
  });
  return { status: res.status, data: (await res.json()) as T };
}

describe('reports from browsers', () => {
  it('tells browsers apart in a few words', () => {
    expect(browserOf(CHROME)).toBe('Chrome 131 · Windows');
    expect(browserOf(`${CHROME} OPR/115.0.0.0`)).toBe('Opera 115 · Windows');
    expect(browserOf(`${CHROME} Edg/131.0.0.0`)).toBe('Edge 131 · Windows');
    expect(browserOf('Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1')).toBe(
      'Safari 18 · iOS',
    );
    expect(browserOf('Mozilla/5.0 (Linux; Android 14; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0.0.0 Mobile Safari/537.36 WhatsApp')).toBe(
      'Chrome 131 (בתוך אפליקציה) · Android',
    );
  });

  it('keeps names, addresses and link codes out of what everyone can read', () => {
    expect(scrub('signed in as dana@test.com, see /auth/action?mode=siteVerify&token=abc123 and ?oobCode=xyz')).toBe(
      'signed in as <כתובת>, see /auth/action?mode=siteVerify&token=… and ?oobCode=…',
    );
    expect(scrub('לא נטען: https://fonts.googleapis.com/css2?family=Rubik:wght@400;500')).toBe('לא נטען: https://fonts.googleapis.com/css2?family=Rubik:wght@400;500');
    expect(scrub('Dana <dana.k@gmail.co.il>')).toBe('Dana <כתובת>');
  });

  it('anyone can report; staff see who, everyone else does not', async () => {
    const lists = (await call<Lists>({ who: 'admin@test.com' }, 'GET', '/api/lists')).data;
    await call({ who: 'admin@test.com' }, 'POST', '/api/register', {
      fullName: 'מנהלת',
      branch: lists.branches[0].value,
      rank: lists.ranks[0].value,
      serviceStatus: lists.statuses[0].value,
      exemptionNote: '',
    });

    const anon = await call<{ id: number }>({}, 'POST', '/api/report', { kind: 'error', code: 'auth/network-request-failed', message: 'Firebase: Error', route: '/' });
    expect(anon.status).toBe(200);
    const check = await call<{ id: number }>({ who: 'dana@test.com' }, 'POST', '/api/report', {
      kind: 'check',
      code: 'google',
      message: 'אתה מחובר עם dana@test.com, ושם הבקשה עוד ממתינה לאישור.',
      route: '/check',
      details: { results: [{ id: 'google', ok: false, note: 'חסום' }], account: { signedIn: true, email: 'dana@test.com', status: 'pending' } },
    });
    expect(check.status).toBe(200);
    expect((await call({}, 'POST', '/api/report', { kind: 'spam' })).status).toBe(400);

    const staff = (await call<ClientReport[]>({ who: 'admin@test.com' }, 'GET', '/api/admin/reports')).data;
    expect(staff.map((r) => [r.id, r.kind, r.email ?? null, r.browser])).toEqual([
      [check.data.id, 'check', 'dana@test.com', 'Chrome 131 · Windows'],
      [anon.data.id, 'error', null, 'Chrome 131 · Windows'],
    ]);
    expect((await call({ who: 'dana@test.com' }, 'GET', '/api/admin/reports')).status).toBe(403);

    const open = (await call<ClientReport[]>({}, 'GET', '/api/reports/recent')).data;
    const c = open.find((r) => r.id === check.data.id)!;
    expect(c.signedIn).toBe(true);
    expect('email' in c).toBe(false);
    expect(c.message).toBe('אתה מחובר עם <כתובת>, ושם הבקשה עוד ממתינה לאישור.');
    expect(c.details).toEqual({ results: [{ id: 'google', ok: false, note: 'חסום' }], account: { signedIn: true, status: 'pending' } });
  });

  it('limits reports per address per hour, and keeps them for 30 days', async () => {
    for (let i = 0; i < 30; i++) await call({ ip: '10.9.9.9' }, 'POST', '/api/report', { kind: 'error', code: 'x', message: `m${i}` });
    expect((await call({ ip: '10.9.9.9' }, 'POST', '/api/report', { kind: 'error', code: 'x', message: 'one more' })).status).toBe(429);
    expect((await call({ ip: '10.9.9.8' }, 'POST', '/api/report', { kind: 'error', code: 'x', message: 'another address' })).status).toBe(200);

    clock += 31 * 24 * 3600_000;
    await pruneReports(env.DB, iso(clock));
    expect((await call<ClientReport[]>({}, 'GET', '/api/reports/recent')).data).toEqual([]);
  });
});
