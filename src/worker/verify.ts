// The site's own email verification. Firebase's verification email comes from a firebaseapp.com address whose
// template cannot be changed, and it did not always arrive. When email is set up, the site sends its own link,
// from its own address; opening it marks the account's address as verified here. Firebase's email remains the
// fallback when the site cannot send.
import type { Identity } from './auth';
import { first, run } from './db';
import { HttpError, type Env } from './env';
import { type Mailer, mailSettings } from './mailer';
import { render } from './notify';

export const COOLDOWN_MS = 60_000;
export const PER_ACCOUNT_PER_DAY = 6;
/** Beyond this, Firebase sends instead: the mailbox has a daily limit, and notices need it too. */
export const SITE_PER_DAY = 100;
const LINK_TTL_MS = 48 * 3600_000;

interface Row {
  email: string;
  sent_at: string | null;
  sends: number;
  sends_day: string | null;
}

export type SendOutcome =
  | { status: 'sent'; to: string }
  | { status: 'wait'; retryAfter: number }
  | { status: 'verified' }
  /** The site cannot send now: the browser asks Firebase to send its own email. */
  | { status: 'fallback' };

const hex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
const hashToken = async (token: string) => hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token)));

function newToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** True when this account's current address was confirmed through the site's own link. */
export async function verifiedBySite(db: D1Database, ident: Identity): Promise<boolean> {
  const row = await first<{ ok: number }>(
    db,
    `SELECT 1 AS ok FROM email_checks WHERE auth_uid = ? AND email = ? AND verified_at IS NOT NULL`,
    ident.uid,
    ident.email,
  );
  return row !== null;
}

/**
 * Sends a verification link to the account's address. `auto` is the screen asking on its own when it opens:
 * then it sends only if this address never got a link.
 */
export async function sendVerification(
  db: D1Database,
  env: Env,
  mailer: Mailer | null,
  ident: Identity,
  opts: { auto: boolean; origin: string },
  now: string,
): Promise<SendOutcome> {
  if (ident.emailVerified) return { status: 'verified' };
  const s = mailSettings(env);
  if (!s || !mailer) return { status: 'fallback' };

  const row = await first<Row>(db, `SELECT email, sent_at, sends, sends_day FROM email_checks WHERE auth_uid = ?`, ident.uid);
  const sameEmail = row?.email === ident.email;
  const since = sameEmail && row?.sent_at ? Date.parse(now) - Date.parse(row.sent_at) : Infinity;
  if (opts.auto && since !== Infinity) return { status: 'wait', retryAfter: Math.max(0, Math.ceil((COOLDOWN_MS - since) / 1000)) };
  if (since < COOLDOWN_MS) return { status: 'wait', retryAfter: Math.ceil((COOLDOWN_MS - since) / 1000) };

  const today = now.slice(0, 10);
  const sendsToday = sameEmail && row?.sends_day === today ? row.sends : 0;
  if (sendsToday >= PER_ACCOUNT_PER_DAY)
    throw new HttpError(429, 'שלחנו היום כבר כמה מיילים לכתובת הזו. אם הם לא מגיעים, בדוק שהכתובת נכונה, או פנה לאחראי התורנויות.');
  const site = await first<{ n: number }>(db, `SELECT COALESCE(SUM(sends), 0) AS n FROM email_checks WHERE sends_day = ?`, today);
  if ((site?.n ?? 0) >= SITE_PER_DAY) return { status: 'fallback' };

  // Hold the cooldown while sending. A link sent to another address stops counting for this one.
  await run(
    db,
    `INSERT INTO email_checks (auth_uid, email, sent_at, sends, sends_day) VALUES (?1, ?2, ?3, ?4, ?5)
     ON CONFLICT(auth_uid) DO UPDATE SET email = excluded.email, sent_at = excluded.sent_at, sends = excluded.sends,
       sends_day = excluded.sends_day,
       token_hash = CASE WHEN email = excluded.email THEN token_hash END,
       verified_at = CASE WHEN email = excluded.email THEN verified_at END`,
    ident.uid,
    ident.email,
    now,
    sendsToday + 1,
    today,
  );

  const token = newToken();
  const base = s.siteUrl || opts.origin;
  const url = `${base}/auth/action?mode=siteVerify&token=${token}`;
  const data = render(
    s,
    {
      subject: 'אימות כתובת המייל לבורסת התורנויות',
      paragraphs: [
        ['שלום,'],
        ['נרשמת לבורסת התורנויות של אלומות עם הכתובת הזו. כדי להמשיך בהרשמה, צריך לאשר שהיא שלך.'],
        ['הקישור בתוקף 48 שעות. אם לא נרשמת, אפשר להתעלם מהמייל הזה.'],
      ],
      link: { label: 'אימות כתובת המייל', url },
      footer: [
        'ההודעה נשלחה אוטומטית מבורסת התורנויות של אלומות.',
        `כדי שההודעות של האתר יגיעו לתיבה הראשית, כדאי להוסיף את הכתובת ${s.user} לאנשי הקשר.`,
      ],
    },
    now,
    { email: ident.email, name: '' },
  );
  const [result] = await mailer.send([{ from: s.user, to: [ident.email], data }]);
  if (result?.ok) {
    // The newest link is the one that works; an earlier one stops.
    await run(
      db,
      `UPDATE email_checks SET token_hash = ?, expires_at = ? WHERE auth_uid = ? AND email = ?`,
      await hashToken(token),
      new Date(Date.parse(now) + LINK_TTL_MS).toISOString(),
      ident.uid,
      ident.email,
    );
    return { status: 'sent', to: ident.email };
  }

  // Not sent: an earlier link still works, the cooldown is freed, and a refused address is named as the reason.
  await run(db, `UPDATE email_checks SET sent_at = ?, sends = ? WHERE auth_uid = ?`, sameEmail ? row?.sent_at ?? null : null, sendsToday, ident.uid);
  if (result && !result.ok && result.permanent)
    throw new HttpError(400, 'שרת המייל דחה את הכתובת. כדאי לבדוק שהיא נכונה, ואם לא, לצאת ולהירשם מחדש עם הכתובת הנכונה.');
  console.error('verification email failed', result ? (result.ok ? '' : result.error) : 'no answer');
  return { status: 'fallback' };
}

/** Opening the link. Works again while the link is valid, so a second click still says "verified". */
export async function confirmVerification(db: D1Database, token: unknown, now: string): Promise<{ email: string }> {
  if (typeof token !== 'string' || token.length < 20 || token.length > 100) throw new HttpError(400, 'הקישור לא תקין');
  const row = await db
    .prepare(
      `UPDATE email_checks SET verified_at = COALESCE(verified_at, ?1) WHERE token_hash = ?2 AND expires_at > ?1 RETURNING email`,
    )
    .bind(now, await hashToken(token))
    .first<{ email: string }>();
  if (!row) throw new HttpError(400, 'הקישור לא תקין או שפג תוקפו. אפשר להיכנס לאתר ולבקש מייל חדש.');
  return { email: row.email };
}
