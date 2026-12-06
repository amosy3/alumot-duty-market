// Email notices about auctions, through an outbox table.
// A notice row is written in the same database batch as the change it reports, then delivered right after
// the request and by the cron every 5 minutes, with retries. Nothing is lost if a send fails.
import type { MailStatus } from '../shared/types';
import { all, first, fromCents, run } from './db';
import type { Env } from './env';
import { HttpError } from './env';
import type { Mailer, MailSettings } from './mailer';
import { mailSettings } from './mailer';
import { composeMessage } from './mime';
import type { Envelope } from './smtp';

export type NoticeKind = 'open' | 'added' | 'closed' | 'cancelled' | 'void';

/** Guard: the auction (?3) is still open. */
export const WHEN_OPEN = `EXISTS (SELECT 1 FROM auctions WHERE id = ?3 AND status = 'open')`;
/** Guard: the auction (?3) holds this lock token (?6). */
export const WHEN_LOCKED = `EXISTS (SELECT 1 FROM auctions WHERE id = ?3 AND lock = ?6)`;

/**
 * The outbox row for a notice. `guard` is SQL that may use ?3 (the auction id) and ?6 onward (`guardParams`).
 * One notice per auction and kind, except 'added', which names the people added to an open pool.
 */
export function enqueueNotice(
  db: D1Database,
  kind: NoticeKind,
  auctionId: string,
  now: string,
  guard = '1',
  guardParams: unknown[] = [],
  userIds?: number[],
): D1PreparedStatement {
  const dedupe = kind === 'added' ? `added:${auctionId}:${crypto.randomUUID()}` : `${kind}:${auctionId}`;
  return db
    .prepare(
      `INSERT OR IGNORE INTO outbox (dedupe, kind, auction_id, user_ids, created_at, next_at)
       SELECT ?1, ?2, ?3, ?4, ?5, ?5 WHERE ${guard}`,
    )
    .bind(dedupe, kind, auctionId, userIds ? JSON.stringify(userIds) : null, now, ...guardParams);
}

// ---------------------------------------------------------------- delivery

const MAX_ATTEMPTS = 5;
const RETRY_MINUTES = [5, 15, 60, 180];
const EXPIRE_MS = 48 * 3600_000;
const STALE_CLAIM_MS = 2 * 60_000;
const BATCH = 10;
/** Gmail takes up to 100 recipients per message. */
const RECIPIENTS_PER_MESSAGE = 90;

interface OutboxRow {
  id: number;
  kind: NoticeKind;
  auction_id: string;
  user_ids: string | null;
  attempts: number;
}

const plus = (now: string, ms: number) => new Date(Date.parse(now) + ms).toISOString();

/** Sends what is waiting. Returns how many notices went out. */
export async function deliverOutbox(db: D1Database, env: Env, mailer: Mailer | null, now: string): Promise<number> {
  await run(
    db,
    `UPDATE outbox SET status = 'failed', done_at = ?1, claim = NULL, last_error = COALESCE(last_error || ' · ', '') || 'פג תוקף: לא נשלח תוך 48 שעות'
     WHERE status = 'pending' AND created_at < ?2`,
    now,
    plus(now, -EXPIRE_MS),
  );
  const settings = mailSettings(env);
  if (!settings || !mailer) {
    // Not set up: drop notices instead of sending a pile of stale ones once email is turned on.
    await run(db, `UPDATE outbox SET status = 'skipped', done_at = ?, last_error = 'שליחת מיילים לא מוגדרת' WHERE status = 'pending'`, now);
    return 0;
  }

  const token = crypto.randomUUID();
  await run(
    db,
    `UPDATE outbox SET claim = ?1, claimed_at = ?2, attempts = attempts + 1
     WHERE id IN (SELECT id FROM outbox WHERE status = 'pending' AND next_at <= ?2 AND (claim IS NULL OR claimed_at < ?3) ORDER BY id LIMIT ${BATCH})`,
    token,
    now,
    plus(now, -STALE_CLAIM_MS),
  );
  const rows = await all<OutboxRow>(db, `SELECT id, kind, auction_id, user_ids, attempts FROM outbox WHERE claim = ? ORDER BY id`, token);
  if (rows.length === 0) return 0;

  const plans: { row: OutboxRow; envelopes: Envelope[]; skip?: string }[] = [];
  for (const row of rows) plans.push({ row, ...(await planNotice(db, settings, row, now)) });
  const envelopes = plans.flatMap((p) => p.envelopes);
  const results = envelopes.length ? await mailer.send(envelopes) : [];

  let at = 0;
  let sent = 0;
  const done = (id: number, status: string, note: string | null) =>
    db.prepare(`UPDATE outbox SET status = ?, done_at = ?, claim = NULL, last_error = ? WHERE id = ? AND claim = ?`).bind(status, now, note, id, token);
  const updates: D1PreparedStatement[] = [];
  for (const p of plans) {
    if (p.skip) {
      updates.push(done(p.row.id, 'skipped', p.skip));
      continue;
    }
    const mine = results.slice(at, at + p.envelopes.length);
    at += p.envelopes.length;
    const errors = mine.flatMap((r) => (r.ok ? [] : [r.error]));
    if (errors.length === 0) {
      const rejected = mine.flatMap((r) => (r.ok ? r.rejected : []));
      updates.push(done(p.row.id, 'sent', rejected.length ? `כתובות שנדחו: ${rejected.join(', ')}` : null));
      sent++;
    } else if (p.row.attempts >= MAX_ATTEMPTS) {
      updates.push(done(p.row.id, 'failed', errors[0]));
    } else {
      const wait = RETRY_MINUTES[Math.min(p.row.attempts, RETRY_MINUTES.length) - 1] * 60_000;
      updates.push(
        db
          .prepare(`UPDATE outbox SET claim = NULL, next_at = ?, last_error = ? WHERE id = ? AND claim = ?`)
          .bind(plus(now, wait), errors[0], p.row.id, token),
      );
    }
  }
  await db.batch(updates);
  return sent;
}

interface AuctionFacts {
  title: string;
  description: string;
  type_name: string;
  duty_start: string | null;
  duty_end: string | null;
  deadline: string;
  status: string;
  method: 'auction' | 'forced' | 'lottery' | null;
  price_cents: number | null;
  opening_price_cents: number | null;
  note: string | null;
  winner_name: string | null;
  pool_size: number;
}

async function planNotice(db: D1Database, s: MailSettings, row: OutboxRow, now: string): Promise<{ envelopes: Envelope[]; skip?: string }> {
  const a = await first<AuctionFacts>(
    db,
    `SELECT a.title, a.description, d.name AS type_name, a.duty_start, a.duty_end, a.deadline, a.status, a.method, a.price_cents,
       COALESCE(a.opening_price_cents, d.opening_price_cents) AS opening_price_cents, a.note, w.full_name AS winner_name,
       (SELECT COUNT(*) FROM auction_pool p WHERE p.auction_id = a.id) AS pool_size
     FROM auctions a JOIN duty_types d ON d.id = a.duty_type_id LEFT JOIN users w ON w.id = a.winner_id
     WHERE a.id = ?`,
    row.auction_id,
  );
  if (!a) return { envelopes: [], skip: 'המכרז לא נמצא' };
  if ((row.kind === 'open' || row.kind === 'added') && a.status !== 'open') return { envelopes: [], skip: 'המכרז כבר לא פתוח' };

  const recipients = (
    row.user_ids
      ? await all<{ email: string }>(
          db,
          `SELECT email FROM users WHERE id IN (SELECT value FROM json_each(?)) AND status = 'active' AND notify_email = 1`,
          row.user_ids,
        )
      : await all<{ email: string }>(
          db,
          `SELECT u.email FROM auction_pool p JOIN users u ON u.id = p.user_id
           WHERE p.auction_id = ? AND u.status = 'active' AND u.notify_email = 1`,
          row.auction_id,
        )
  ).map((r) => r.email);
  if (recipients.length === 0) return { envelopes: [], skip: 'אין למי לשלוח' };

  const content = noticeContent(row.kind, a, s.siteUrl);
  const envelopes: Envelope[] = [];
  for (let i = 0; i < recipients.length; i += RECIPIENTS_PER_MESSAGE) {
    envelopes.push({ from: s.user, to: recipients.slice(i, i + RECIPIENTS_PER_MESSAGE), data: render(s, content, now) });
  }
  return { envelopes };
}

// ---------------------------------------------------------------- content

interface Content {
  subject: string;
  /** Paragraphs; each is one or more lines. */
  paragraphs: string[][];
  link: { label: string; url: string } | null;
}

const when = new Intl.DateTimeFormat('he-IL', {
  timeZone: 'Asia/Jerusalem',
  weekday: 'long',
  day: 'numeric',
  month: 'long',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});
const num = new Intl.NumberFormat('he-IL', { maximumFractionDigits: 2 });
const fmtWhen = (iso: string) => when.format(new Date(iso));
const fmtShibolim = (cents: number) => (cents === 100 ? 'שיבולת אחת' : `${num.format(fromCents(cents))} שיבולים`);

export function noticeContent(kind: NoticeKind, a: AuctionFacts, siteUrl: string): Content {
  const site = siteUrl ? `${siteUrl}/` : '';
  const timing: string[] = [];
  if (a.duty_start) timing.push(`ביצוע: ${fmtWhen(a.duty_start)}${a.duty_end ? ` עד ${fmtWhen(a.duty_end)}` : ''}`);

  if (kind === 'open' || kind === 'added') {
    const details = [a.title, `סוג תורנות: ${a.type_name}`, ...timing, `מועד אחרון להצעות: ${fmtWhen(a.deadline)}`];
    if (a.opening_price_cents !== null) details.push(`מחיר פתיחה: ${fmtShibolim(a.opening_price_cents)}`);
    return {
      subject: kind === 'open' ? `מכרז חדש: ${a.title}` : `נוספת למכרז: ${a.title}`,
      paragraphs: [
        [kind === 'open' ? 'נפתח מכרז חדש בבורסת התורנויות, ונכללת בפוטנציאל שלו.' : 'נוספת לפוטנציאל של מכרז פתוח בבורסת התורנויות.'],
        details,
        ...(a.description ? [[a.description]] : []),
        ['ההצעה הנמוכה ביותר זוכה, והזוכה מקבל את הסכום מכל השאר בפוטנציאל.'],
      ],
      link: site ? { label: 'להגשת הצעה', url: site } : null,
    };
  }

  if (kind === 'closed') {
    const price = a.price_cents ?? 0;
    const payers = Math.max(a.pool_size - 1, 1);
    const outcome =
      a.method === 'forced'
        ? `בפוטנציאל היה מי שפושט רגל, ולכן לא נפתח מכרז: התורנות שובצה ל${a.winner_name} במחיר הייחוס, ${fmtShibolim(price)}.`
        : a.method === 'lottery'
          ? `לא הוגשו הצעות, ולכן התורנות הוגרלה במחיר הייחוס, ${fmtShibolim(price)}. הזוכה בהגרלה: ${a.winner_name}.`
          : `הזוכה: ${a.winner_name}, עם ההצעה הנמוכה ביותר: ${fmtShibolim(price)}.`;
    return {
      subject: a.method === 'forced' ? `שיבוץ כפוי: ${a.title}` : `המכרז נסגר: ${a.title}`,
      paragraphs: [
        [a.method === 'forced' ? `התורנות ${a.title} שובצה.` : `המכרז על ${a.title} נסגר.`, outcome, ...timing],
        [`הסכום עובר לזוכה, ושאר ${payers} האנשים בפוטנציאל משלמים אותו בחלקים שווים: כ-${fmtShibolim(Math.round(price / payers))} לאחד.`],
      ],
      link: site ? { label: 'היתרה והפירוט שלך באתר', url: site } : null,
    };
  }

  if (kind === 'cancelled') {
    const reason = a.note && a.note !== 'בוטל' ? ` (${a.note})` : '';
    return {
      subject: `המכרז בוטל: ${a.title}`,
      paragraphs: [[`המכרז על ${a.title} בוטל${reason}. לא היו העברות שיבולים.`]],
      link: site ? { label: 'לאתר', url: site } : null,
    };
  }

  return {
    subject: `תוצאת המכרז בוטלה: ${a.title}`,
    paragraphs: [[`תוצאת המכרז על ${a.title} בוטלה, וכל העברות השיבולים שלו הוחזרו.`, ...(a.note ? [`סיבה: ${a.note}`] : [])]],
    link: site ? { label: 'היתרה שלך באתר', url: site } : null,
  };
}

const FOOTER = 'ההודעה נשלחה אוטומטית מבורסת התורנויות של אלומות. אפשר לכבות התראות במייל בעמוד הפרופיל באתר.';

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function render(s: MailSettings, c: Content, now: string): string {
  const text = [
    ...c.paragraphs.map((p) => p.join('\n')),
    ...(c.link ? [`${c.link.label}: ${c.link.url}`] : []),
    `—\n${FOOTER}`,
  ].join('\n\n');
  const html = [
    '<!doctype html><html lang="he" dir="rtl"><body style="margin:0;padding:16px;background:#ffffff">',
    '<div dir="rtl" style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.6;color:#111827;max-width:560px">',
    ...c.paragraphs.map((p) => `<p style="margin:0 0 14px">${p.map(esc).join('<br>')}</p>`),
    c.link
      ? `<p style="margin:20px 0"><a href="${esc(c.link.url)}" style="display:inline-block;background:#059669;color:#ffffff;text-decoration:none;padding:10px 18px;border-radius:10px;font-weight:bold">${esc(c.link.label)}</a></p>`
      : '',
    `<p style="margin:24px 0 0;color:#6b7280;font-size:12px">${esc(FOOTER)}</p>`,
    '</div></body></html>',
  ].join('');
  return composeMessage({
    fromName: s.fromName,
    fromEmail: s.user,
    toName: s.fromName,
    toEmail: s.user,
    subject: c.subject,
    text,
    html,
    date: new Date(now),
    messageId: `${crypto.randomUUID()}@alumot-duty-market`,
  });
}

// ---------------------------------------------------------------- staff tools

export async function mailStatus(db: D1Database, env: Env, now: string): Promise<MailStatus> {
  const s = mailSettings(env);
  const counts = await first<{ pending: number | null; failed: number | null; last_sent: string | null }>(
    db,
    `SELECT SUM(status = 'pending') AS pending, SUM(status = 'failed' AND done_at > ?) AS failed,
       MAX(CASE WHEN status = 'sent' THEN done_at END) AS last_sent
     FROM outbox`,
    plus(now, -7 * 24 * 3600_000),
  );
  const err = await first<{ last_error: string }>(
    db,
    `SELECT last_error FROM outbox WHERE status IN ('pending', 'failed') AND last_error IS NOT NULL ORDER BY id DESC LIMIT 1`,
  );
  return {
    configured: s !== null,
    from: s?.user ?? null,
    pending: counts?.pending ?? 0,
    failed: counts?.failed ?? 0,
    lastSentAt: counts?.last_sent ?? null,
    lastError: err?.last_error ?? null,
  };
}

/** Sends one message to `to` right away and reports the server's answer, to check the setup. */
export async function sendTestMail(env: Env, mailer: Mailer | null, to: string, now: string): Promise<void> {
  const s = mailSettings(env);
  if (!s || !mailer) throw new HttpError(409, 'שליחת מיילים לא מוגדרת: חסרים SMTP_USER ו-SMTP_PASSWORD ב-Cloudflare');
  const data = render(
    s,
    {
      subject: 'בדיקת מייל מבורסת התורנויות',
      paragraphs: [['אם המייל הזה הגיע, ההתראות במייל עובדות.', `נשלח מ-${s.user}.`]],
      link: s.siteUrl ? { label: 'לאתר', url: `${s.siteUrl}/` } : null,
    },
    now,
  );
  const [result] = await mailer.send([{ from: s.user, to: [to], data }]);
  if (!result?.ok) throw new HttpError(502, `השליחה נכשלה: ${result ? result.error : 'אין תשובה משרת המייל'}`);
  if (result.rejected.length) throw new HttpError(502, `שרת המייל דחה את הכתובת ${to}`);
}
