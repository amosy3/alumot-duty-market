// What browsers report: errors the app ran into, and the connection check (/check). When someone writes "it does not
// work for me", staff (and whoever maintains the site, through the public summary) can see what their browser saw.
import type { ClientReport } from '../shared/types';
import { identify } from './auth';
import { all, first, run } from './db';
import { HttpError, type Env } from './env';

const PER_IP_PER_HOUR = 30;
const PER_DAY = 1000;
const KEEP_DAYS = 30;
const KINDS = new Set(['error', 'check', 'note']);

const text = (v: unknown, max: number) => (typeof v === 'string' ? v : v === undefined || v === null ? '' : String(v)).slice(0, max);

/** "Chrome 131 · Windows": enough to tell browsers apart, without the whole user agent. */
export function browserOf(ua: string): string {
  const pick = (re: RegExp) => re.exec(ua);
  const browser =
    (pick(/\b(OPR|Opera)\/(\d+)/) && `Opera ${pick(/\b(?:OPR|Opera)\/(\d+)/)![1]}`) ||
    (pick(/\bEdg\/(\d+)/) && `Edge ${pick(/\bEdg\/(\d+)/)![1]}`) ||
    (pick(/\bSamsungBrowser\/(\d+)/) && `Samsung ${pick(/\bSamsungBrowser\/(\d+)/)![1]}`) ||
    (pick(/\bFirefox\/(\d+)/) && `Firefox ${pick(/\bFirefox\/(\d+)/)![1]}`) ||
    (pick(/\bCriOS\/(\d+)/) && `Chrome ${pick(/\bCriOS\/(\d+)/)![1]} (iOS)`) ||
    (pick(/\bChrome\/(\d+)/) && `Chrome ${pick(/\bChrome\/(\d+)/)![1]}`) ||
    (pick(/\bVersion\/(\d+).*Safari/) && `Safari ${pick(/\bVersion\/(\d+)/)![1]}`) ||
    'דפדפן לא מזוהה';
  const inApp = /\b(FBAN|FBAV|Instagram|WhatsApp|Line\/|wv\))/.test(ua) ? ' (בתוך אפליקציה)' : '';
  const system = /Android/.test(ua)
    ? 'Android'
    : /iPhone|iPad|iPod/.test(ua)
      ? 'iOS'
      : /Windows/.test(ua)
        ? 'Windows'
        : /Mac OS X/.test(ua)
          ? 'Mac'
          : /Linux/.test(ua)
            ? 'Linux'
            : '';
  return `${browser}${inApp}${system ? ` · ${system}` : ''}`;
}

async function hashIp(ip: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`alumot:${ip}`));
  return [...new Uint8Array(digest)].slice(0, 8).map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** A report from a browser. Anyone may send one (the page may not have signed in); who was signed in is noted. */
export async function addReport(db: D1Database, env: Env, req: Request, body: Record<string, unknown>, now: string): Promise<{ id: number }> {
  const kind = text(body.kind, 10);
  if (!KINDS.has(kind)) throw new HttpError(400, 'סוג דיווח לא מוכר');
  const ipHash = await hashIp(req.headers.get('cf-connecting-ip') ?? 'local');
  const hourAgo = new Date(Date.parse(now) - 3600_000).toISOString();
  const dayAgo = new Date(Date.parse(now) - 24 * 3600_000).toISOString();
  const counts = await first<{ ip: number; day: number }>(
    db,
    `SELECT (SELECT COUNT(*) FROM client_reports WHERE ip_hash = ?1 AND created_at > ?2) AS ip,
            (SELECT COUNT(*) FROM client_reports WHERE created_at > ?3) AS day`,
    ipHash,
    hourAgo,
    dayAgo,
  );
  if ((counts?.ip ?? 0) >= PER_IP_PER_HOUR || (counts?.day ?? 0) >= PER_DAY) throw new HttpError(429, 'יותר מדי דיווחים. נסה שוב מאוחר יותר.');

  const ident = await identify(req, env).catch(() => null);
  const ua = text(req.headers.get('user-agent'), 400);
  let details = '{}';
  if (body.details && typeof body.details === 'object') {
    details = JSON.stringify(body.details);
    if (details.length > 8000) details = JSON.stringify({ truncated: details.slice(0, 7900) });
  }
  const res = await db
    .prepare(
      `INSERT INTO client_reports (created_at, kind, code, message, route, browser, user_agent, auth_uid, email, details, ip_hash)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(now, kind, text(body.code, 80), text(body.message, 1000), text(body.route, 200), browserOf(ua), ua, ident?.uid ?? null, ident?.email ?? null, details, ipHash)
    .run();
  return { id: Number(res.meta.last_row_id) };
}

interface Row {
  id: number;
  created_at: string;
  kind: ClientReport['kind'];
  code: string;
  message: string;
  route: string;
  browser: string;
  auth_uid: string | null;
  email: string | null;
  details: string;
}

const parse = (s: string): Record<string, unknown> => {
  try {
    return JSON.parse(s) as Record<string, unknown>;
  } catch {
    return {};
  }
};

/** Staff: the latest reports, with who sent them. */
export async function staffReports(db: D1Database): Promise<ClientReport[]> {
  const rows = await all<Row>(db, `SELECT id, created_at, kind, code, message, route, browser, auth_uid, email, details FROM client_reports ORDER BY id DESC LIMIT 100`);
  return rows.map((r) => ({
    id: r.id,
    at: r.created_at,
    kind: r.kind,
    code: r.code,
    message: r.message,
    route: r.route,
    browser: r.browser,
    email: r.email,
    signedIn: r.auth_uid !== null,
    details: parse(r.details),
  }));
}

/** No addresses, names or link codes in what everyone can read. */
export function scrub(s: string): string {
  return s
    .replace(/<?[^\s<>"'(),;:@]+@[^\s<>"'(),;:@]*[A-Za-z][^\s<>"'(),;:@]*\.[A-Za-z]{2,}>?/g, '<כתובת>')
    .replace(/([?&#](?:oobCode|token|apiKey|key|code|continueUrl)=)[^&\s"']+/gi, '$1…');
}

function scrubDeep(v: unknown): unknown {
  if (typeof v === 'string') return scrub(v);
  if (Array.isArray(v)) return v.map(scrubDeep);
  if (v && typeof v === 'object')
    return Object.fromEntries(Object.entries(v as Record<string, unknown>).filter(([k]) => !/^(email|name|fullName|uid)$/i.test(k)).map(([k, x]) => [k, scrubDeep(x)]));
  return v;
}

/** Everyone: the latest reports without who sent them, so a problem can be looked into from outside the site. */
export async function publicReports(db: D1Database): Promise<ClientReport[]> {
  const rows = await all<Row>(db, `SELECT id, created_at, kind, code, message, route, browser, auth_uid, email, details FROM client_reports ORDER BY id DESC LIMIT 30`);
  return rows.map((r) => ({
    id: r.id,
    at: r.created_at,
    kind: r.kind,
    code: r.code,
    message: scrub(r.message),
    route: scrub(r.route),
    browser: r.browser,
    signedIn: r.auth_uid !== null,
    details: scrubDeep(parse(r.details)) as Record<string, unknown>,
  }));
}

export const pruneReports = (db: D1Database, now: string) =>
  run(db, `DELETE FROM client_reports WHERE created_at < ?`, new Date(Date.parse(now) - KEEP_DAYS * 24 * 3600_000).toISOString());
