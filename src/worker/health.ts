// The site checks, by itself, the settings outside its code that a new member depends on: the site's address
// authorized in Firebase, Google sign-in on, sign-up with email working end to end (a throwaway Firebase account
// that the server must recognize, then deleted), the Gmail login, and the 5-minute task. It runs once a day, from
// Settings, and from /api/health, and emails the admins when a check starts failing or recovers. So a broken
// setting shows up before a member runs into it.
import { HEALTH_LABEL, type HealthCheck, type HealthCheckId, type HealthReport } from '../shared/types';
import { identify } from './auth';
import { all, first, run } from './db';
import type { Env } from './env';
import { type Mailer, mailSettings } from './mailer';
import { render } from './notify';
import { verificationMessage } from './verify';

const API = 'https://identitytoolkit.googleapis.com/v1';
/** The 5-minute task counts as stuck after this long. */
const CRON_STALE_MS = 15 * 60_000;
/** /api/health runs the checks again only when the last run is older than this. */
export const PUBLIC_MAX_AGE_MS = 10 * 60_000;
/** The sample verification email goes out at most this often (it lands in the site's own mailbox). */
export const PROBE_MAX_AGE_MS = 60 * 60_000;
/** The daily run, in wrangler.jsonc next to the 5-minute task: 06:17 in Israel in winter. */
export const DAILY_CRON = '17 4 * * *';

export interface HealthDeps {
  fetch: typeof fetch;
  mailer: Mailer | null;
  /** Verifies a Firebase ID token the way every request is verified. */
  verify: (idToken: string) => Promise<{ email: string; emailVerified: boolean } | null>;
}

export const liveDeps = (env: Env, mailer: Mailer | null): HealthDeps => ({
  fetch: (input, init) => fetch(input, init),
  mailer,
  verify: (token) => identify(new Request('https://health.check/', { headers: { authorization: `Bearer ${token}` } }), env),
});

const ok = (id: HealthCheckId, detail: string): HealthCheck => ({ id, status: 'ok', detail });
const fail = (id: HealthCheckId, detail: string): HealthCheck => ({ id, status: 'fail', detail });
const skip = (id: HealthCheckId, detail: string): HealthCheck => ({ id, status: 'skip', detail });

/** `unreachable`: the request itself did not get through, so the answer says nothing about the settings. */
type Answer = { ok: true; data: Record<string, unknown> } | { ok: false; error: string; unreachable?: boolean };

/** One call to Firebase's public sign-in API, with the site's own (public) web key. */
async function firebase(env: Env, deps: HealthDeps, path: string, body?: unknown): Promise<Answer> {
  try {
    const res = await deps.fetch(`${API}/${path}?key=${encodeURIComponent(env.FIREBASE_API_KEY ?? '')}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'content-type': 'application/json', referer: `${(env.SITE_URL ?? '').replace(/\/+$/, '')}/` },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (!res.ok || !data) {
      const message = (data?.error as { message?: string } | undefined)?.message;
      return { ok: false, error: message ?? `HTTP ${res.status}` };
    }
    return { ok: true, data };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err), unreachable: true };
  }
}

/** A check fails only on a clear answer; when Firebase could not be reached, it is skipped. */
const unreachable = (id: HealthCheckId, r: Answer) => (!r.ok && r.unreachable ? skip(id, `לא הצלחתי להגיע ל-Firebase: ${r.error}`) : null);

const SIGN_IN_METHOD = 'Authentication → Sign-in method';

async function firebaseDomain(env: Env, deps: HealthDeps): Promise<HealthCheck> {
  let host: string;
  try {
    host = new URL(env.SITE_URL ?? '').hostname;
  } catch {
    return fail('firebase_domain', 'חסר SITE_URL בהגדרות ה-Worker, אז אין כתובת לבדוק');
  }
  const r = await firebase(env, deps, 'projects');
  if (!r.ok) return unreachable('firebase_domain', r) ?? fail('firebase_domain', `לא הצלחתי לקרוא את הגדרות Firebase: ${r.error}`);
  const domains = Array.isArray(r.data.authorizedDomains) ? (r.data.authorizedDomains as string[]) : [];
  return domains.includes(host)
    ? ok('firebase_domain', host)
    : fail('firebase_domain', `${host} חסרה ב-Authentication → Settings → Authorized domains, אז כניסה עם Google נחסמת`);
}

async function googleSignIn(env: Env, deps: HealthDeps): Promise<HealthCheck> {
  // The same request Firebase's own sign-in page makes when someone picks Google.
  const r = await firebase(env, deps, 'accounts:createAuthUri', {
    providerId: 'google.com',
    continueUri: `https://${env.FIREBASE_AUTH_DOMAIN}/__/auth/handler`,
  });
  if (r.ok && typeof r.data.authUri === 'string') return ok('google_signin', 'מופעלת');
  if (!r.ok && /OPERATION_NOT_ALLOWED/.test(r.error)) return fail('google_signin', `Google כבוי ב-${SIGN_IN_METHOD}`);
  // Any other answer is not a clear "off": shown, without an alarm.
  return unreachable('google_signin', r) ?? skip('google_signin', r.ok ? 'Firebase לא החזיר קישור לכניסה עם Google' : `תשובה לא צפויה מ-Firebase: ${r.error}`);
}

async function emailSignUp(env: Env, deps: HealthDeps): Promise<HealthCheck> {
  // A throwaway account on a reserved domain: no email goes anywhere, and it is deleted right away.
  const email = `selftest-${crypto.randomUUID().slice(0, 8)}@example.com`;
  const up = await firebase(env, deps, 'accounts:signUp', { email, password: crypto.randomUUID(), returnSecureToken: true });
  if (!up.ok) {
    const away = unreachable('email_signup', up);
    if (away) return away;
    if (/TOO_MANY_ATTEMPTS/.test(up.error)) return skip('email_signup', 'Firebase הגביל זמנית יצירת חשבונות מהשרת. ייבדק שוב בפעם הבאה.');
    if (/OPERATION_NOT_ALLOWED/.test(up.error)) return fail('email_signup', `הרשמה עם אימייל וסיסמה כבויה ב-${SIGN_IN_METHOD}`);
    return fail('email_signup', `יצירת חשבון נכשלה: ${up.error}`);
  }
  const token = String(up.data.idToken ?? '');
  let result: HealthCheck;
  try {
    const ident = await deps.verify(token);
    result = !ident
      ? fail('email_signup', 'השרת לא קיבל את אסימון הכניסה של Firebase: כדאי לבדוק את FIREBASE_PROJECT_ID')
      : ident.email !== email || ident.emailVerified
        ? fail('email_signup', 'אסימון הכניסה של Firebase הגיע עם פרטים לא צפויים')
        : ok('email_signup', 'חשבון בדיקה נוצר ב-Firebase, השרת זיהה אותו, והחשבון נמחק');
  } catch (err) {
    result = fail('email_signup', `בדיקת האסימון נכשלה: ${err instanceof Error ? err.message : String(err)}`);
  }
  const gone = await firebase(env, deps, 'accounts:delete', { idToken: token });
  if (!gone.ok) result = { ...result, detail: `${result.detail} (חשבון הבדיקה ${email} לא נמחק: ${gone.error})` };
  return result;
}

async function smtp(env: Env, deps: HealthDeps): Promise<HealthCheck> {
  const s = mailSettings(env);
  if (!s || !deps.mailer) return fail('smtp', 'שליחת מיילים לא מוגדרת: חסרים SMTP_USER ו-SMTP_PASSWORD ב-Cloudflare');
  if (!deps.mailer.login) return skip('smtp', 'אין דרך לבדוק את ההתחברות');
  const r = await deps.mailer.login();
  return r.ok ? ok('smtp', `ההתחברות ל-${s.user} הצליחה`) : fail('smtp', `ההתחברות לשרת המייל נכשלה: ${r.error}`);
}

/** No addresses in what the check shows: it is public. */
const scrub = (s: string) => s.replace(/<?[^\s<>"'(),;:]+@[^\s<>"'(),;:]+>?/g, '<כתובת>').slice(0, 300);

/** Where the sample goes: the site's own mailbox (a +check alias on Gmail, so it can be filtered). */
const probeAddress = (user: string) => (/@(gmail|googlemail)\.com$/i.test(user) ? user.replace('@', '+check@') : user);

/**
 * Sends the real verification email, to the site's own mailbox, and sees whether the mail server takes it.
 * Logging in is not enough: Gmail refused the message itself once (a malformed To header).
 */
async function verifyMail(db: D1Database, env: Env, deps: HealthDeps, now: string): Promise<HealthCheck> {
  const s = mailSettings(env);
  if (!s || !deps.mailer) return fail('verify_mail', 'שליחת מיילים לא מוגדרת, אז מייל האימות נשלח רק מ-Firebase');
  const to = probeAddress(s.user);
  const data = verificationMessage(s, to, `${s.siteUrl}/auth/action?mode=siteVerify&token=sample-from-the-site-check`, now);
  const [r] = await deps.mailer.send([{ from: s.user, to: [to], data }]);

  // How it went for real people in the last day, as a hint when something fails.
  const since = new Date(Date.parse(now) - 24 * 3600_000).toISOString();
  const recent = await first<{ failed: number; last_error: string | null }>(
    db,
    `SELECT COUNT(*) AS failed, (SELECT last_error FROM email_checks WHERE last_result IN ('failed', 'refused') AND created_at >= ?1
       ORDER BY created_at DESC LIMIT 1) AS last_error
     FROM email_checks WHERE last_result IN ('failed', 'refused') AND created_at >= ?1`,
    since,
  );
  const people = recent && recent.failed > 0 ? ` · ב-24 השעות האחרונות לא נשלח מייל אימות ל-${recent.failed} נרשמים (${scrub(recent.last_error ?? '')})` : '';
  if (r?.ok) return { ...ok('verify_mail', `שרת המייל קיבל מייל אימות לדוגמה, שנשלח לתיבה של האתר${people}`), at: now };
  return { ...fail('verify_mail', `שרת המייל לא קיבל את מייל האימות: ${scrub(r && !r.ok ? r.error : 'אין תשובה')}${people}`), at: now };
}

async function cron(db: D1Database, now: string): Promise<HealthCheck> {
  const row = await first<{ value: string }>(db, `SELECT value FROM meta WHERE key = 'last_cron'`);
  if (!row) return skip('cron', 'עוד אין נתונים: המשימה רושמת כל ריצה מעכשיו');
  const ago = Math.max(0, Date.parse(now) - Date.parse(row.value));
  const minutes = Math.round(ago / 60_000);
  return ago <= CRON_STALE_MS ? ok('cron', `רצה לפני ${minutes} דקות`) : fail('cron', `לא רצה כבר ${minutes} דקות, ומכרזים לא נסגרים בזמן`);
}

/** Every auction that was decided has its places recorded: the screens and the duty counts read winners from them. */
async function results(db: D1Database): Promise<HealthCheck> {
  const r = await first<{ missing: number; legacy: number | null }>(
    db,
    `SELECT COUNT(*) AS missing, SUM(CASE WHEN a.winner_id IS NOT NULL THEN 1 ELSE 0 END) AS legacy
     FROM auctions a WHERE a.status IN ('closed', 'void') AND NOT EXISTS (SELECT 1 FROM auction_seats s WHERE s.auction_id = a.id)`,
  );
  const missing = r?.missing ?? 0;
  if (missing === 0) return ok('results', 'לכל מכרז שנסגר רשומים הזוכים');
  return fail('results', `ל-${missing} מכרזים שנסגרו אין זוכים רשומים${r?.legacy ? `, ול-${r.legacy} מהם יש זוכה ברישום הישן` : ''}`);
}

export async function lastHealth(db: D1Database): Promise<HealthReport | null> {
  const row = await first<{ value: string }>(db, `SELECT value FROM meta WHERE key = 'health'`);
  if (!row) return null;
  try {
    return JSON.parse(row.value) as HealthReport;
  } catch {
    return null;
  }
}

/** The 5-minute task notes each run, so the check can tell when it stops. */
export const markCron = (db: D1Database, now: string) =>
  run(db, `INSERT INTO meta (key, value) VALUES ('last_cron', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, now);

/**
 * `daily`: the scheduled run, which reminds the admins of every check still failing, not only of changes.
 * `probe`: send the sample verification email (otherwise the last result is kept, if it is not too old).
 */
export async function runHealth(
  db: D1Database,
  env: Env,
  deps: HealthDeps,
  now: string,
  opts: { daily?: boolean; probe?: boolean } = {},
): Promise<HealthReport> {
  const previous = await lastHealth(db);
  const lastProbe = previous?.checks.find((c) => c.id === 'verify_mail');
  const fresh = lastProbe?.at !== undefined && Date.parse(now) - Date.parse(lastProbe.at) < PROBE_MAX_AGE_MS;
  const probe = opts.probe === true || opts.daily === true || !fresh;
  const checks = await Promise.all([
    firebaseDomain(env, deps),
    googleSignIn(env, deps),
    emailSignUp(env, deps),
    smtp(env, deps),
    probe ? verifyMail(db, env, deps, now) : Promise.resolve(lastProbe!),
    cron(db, now),
    results(db),
  ]);
  const report: HealthReport = { checkedAt: now, ok: checks.every((c) => c.status !== 'fail'), checks };
  await run(db, `INSERT INTO meta (key, value) VALUES ('health', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, JSON.stringify(report));
  await alertAdmins(db, env, deps.mailer, previous, report, now, opts.daily === true);
  return report;
}

/** Emails the admins when a check starts failing, and when it works again; once a day, also while it still fails. */
async function alertAdmins(db: D1Database, env: Env, mailer: Mailer | null, previous: HealthReport | null, report: HealthReport, now: string, daily: boolean) {
  const before = new Map(previous?.checks.map((c) => [c.id, c.status]) ?? []);
  const broke = report.checks.filter((c) => c.status === 'fail' && (daily || before.get(c.id) !== 'fail'));
  const fixed = report.checks.filter((c) => c.status === 'ok' && before.get(c.id) === 'fail');
  const s = mailSettings(env);
  if ((broke.length === 0 && fixed.length === 0) || !s || !mailer) return;

  const admins = await all<{ email: string; name: string }>(
    db,
    `SELECT email, COALESCE(full_name, '') AS name FROM users WHERE role = 'admin' AND status = 'active' ORDER BY id`,
  );
  const lines = [
    ...broke.map((c) => `✗ ${HEALTH_LABEL[c.id]}: ${c.detail}`),
    ...fixed.map((c) => `✓ ${HEALTH_LABEL[c.id]}: חזר לעבוד`),
  ];
  const site = s.siteUrl;
  const mails = admins.map((a) => ({
    from: s.user,
    to: [a.email],
    data: render(
      s,
      {
        subject: broke.length ? 'בורסת התורנויות: נמצאה בעיה בהגדרות' : 'בורסת התורנויות: הבעיה נפתרה',
        paragraphs: [
          [a.name.trim() ? `שלום ${a.name.trim().split(/\s+/)[0]},` : 'שלום,'],
          [broke.length ? 'הבדיקה האוטומטית של האתר מצאה:' : 'בבדיקה האוטומטית של האתר:', ...lines],
          ...(broke.length ? [['עד שזה יתוקן, משתמשים עלולים להיתקע. הפרטים המלאים במסך ההגדרות באתר.']] : []),
        ],
        link: site ? { label: 'להגדרות באתר', url: `${site}/#/admin/settings` } : null,
        footer: ['ההודעה נשלחה אוטומטית מבורסת התורנויות של אלומות, למנהלי האתר.'],
      },
      now,
      a,
    ),
  }));
  if (mails.length) await mailer.send(mails).catch((err) => console.error('health alert failed', err));
}
