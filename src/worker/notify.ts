// Email notices about auctions, through an outbox table.
// A notice row is written in the same database batch as the change it reports, then delivered right after
// the request and by the cron every 5 minutes, with retries. Nothing is lost if a send fails.
import type { MailStatus } from '../shared/types';
import { all, first, fromCents, run } from './db';
import type { Env } from './env';
import { HttpError } from './env';
import type { Mailer, MailSettings } from './mailer';
import { mailSettings } from './mailer';
import { priceChartPng } from './chart';
import { bytesBase64Lines, composeMessage, type InlineImage } from './mime';
import { loadPriceHistory } from './prices';
import type { Envelope } from './smtp';

export type NoticeKind = 'open' | 'added' | 'closed' | 'cancelled' | 'void' | SwapKind;
export type SwapKind = 'swap_offer' | 'swap_done' | 'swap_declined' | 'swap_undone';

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

/** The outbox row for a handover notice. `guard` may use ?4 (now), ?5 (the handover id) and ?6 on (guardParams). */
export function enqueueSwapNotice(
  db: D1Database,
  kind: SwapKind,
  auctionId: string,
  handoverId: number,
  now: string,
  guard = '1',
  guardParams: unknown[] = [],
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT OR IGNORE INTO outbox (dedupe, kind, auction_id, handover_id, created_at, next_at)
       SELECT ?1, ?2, ?3, ?5, ?4, ?4 WHERE ${guard}`,
    )
    .bind(`${kind}:${handoverId}`, kind, auctionId, now, handoverId, ...guardParams);
}

// ---------------------------------------------------------------- delivery

const MAX_ATTEMPTS = 5;
const RETRY_MINUTES = [5, 15, 60, 180];
const EXPIRE_MS = 48 * 3600_000;
const STALE_CLAIM_MS = 2 * 60_000;
const BATCH = 10;
/** Messages per run: one connection must finish well within the Worker's time. The rest goes out on the next run. */
export const MESSAGES_PER_RUN = 40;

interface OutboxRow {
  id: number;
  kind: NoticeKind;
  auction_id: string;
  handover_id: number | null;
  user_ids: string | null;
  attempts: number;
  /** Addresses already handled (sent, or refused for good), so a retry never sends twice. */
  done_to: string;
}

export interface Recipient {
  id: number;
  email: string;
  name: string;
}

type Plan =
  | { row: OutboxRow; later: true }
  | { row: OutboxRow; skip: string }
  | { row: OutboxRow; done: string[]; batch: Recipient[]; more: boolean; envelopes: Envelope[] };

const plus = (now: string, ms: number) => new Date(Date.parse(now) + ms).toISOString();

/**
 * Sends what is waiting: one personal message per recipient, with the recipient in To.
 * (A single message to everyone in hidden copy looks like bulk mail to spam filters.) Returns how many notices were completed.
 */
export async function deliverOutbox(db: D1Database, env: Env, mailer: Mailer | null, now: string, maxMessages = MESSAGES_PER_RUN): Promise<number> {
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
    `UPDATE outbox SET claim = ?1, claimed_at = ?2
     WHERE id IN (SELECT id FROM outbox WHERE status = 'pending' AND next_at <= ?2 AND (claim IS NULL OR claimed_at < ?3) ORDER BY id LIMIT ${BATCH})`,
    token,
    now,
    plus(now, -STALE_CLAIM_MS),
  );
  const rows = await all<OutboxRow>(db, `SELECT id, kind, auction_id, handover_id, user_ids, attempts, done_to FROM outbox WHERE claim = ? ORDER BY id`, token);
  if (rows.length === 0) return 0;

  let budget = maxMessages;
  const plans: Plan[] = [];
  for (const row of rows) {
    if (budget === 0) {
      plans.push({ row, later: true });
      continue;
    }
    const loaded = row.kind.startsWith('swap_') ? await loadSwap(db, row, settings.siteUrl) : await loadNotice(db, row, settings.siteUrl);
    if ('skip' in loaded) {
      plans.push({ row, skip: loaded.skip });
      continue;
    }
    const done: string[] = JSON.parse(row.done_to || '[]');
    const remaining = loaded.recipients.filter((r) => !done.includes(r.email));
    const batch = remaining.slice(0, budget);
    budget -= batch.length;
    plans.push({
      row,
      done,
      batch,
      more: remaining.length > batch.length,
      envelopes: batch.map((r) => ({
        from: settings.user,
        to: [r.email],
        data: render(settings, loaded.contentFor(r), now, r, loaded.inline),
      })),
    });
  }
  const envelopes = plans.flatMap((p) => ('envelopes' in p ? p.envelopes : []));
  const results = envelopes.length ? await mailer.send(envelopes) : [];

  let at = 0;
  let completed = 0;
  const finish = (id: number, status: string, note: string | null, done?: string[]) =>
    db
      .prepare(`UPDATE outbox SET status = ?, done_at = ?, claim = NULL, last_error = ?, done_to = COALESCE(?, done_to) WHERE id = ? AND claim = ?`)
      .bind(status, now, note, done ? JSON.stringify(done) : null, id, token);
  const updates: D1PreparedStatement[] = [];
  for (const p of plans) {
    if ('later' in p) {
      updates.push(db.prepare(`UPDATE outbox SET claim = NULL WHERE id = ? AND claim = ?`).bind(p.row.id, token));
      continue;
    }
    if ('skip' in p) {
      updates.push(finish(p.row.id, 'skipped', p.skip));
      continue;
    }
    const mine = results.slice(at, at + p.envelopes.length);
    at += p.envelopes.length;
    const done = [...p.done];
    const refused: string[] = [];
    const errors: string[] = [];
    p.batch.forEach((r, i) => {
      const result = mine[i];
      if (result?.ok) done.push(r.email);
      else if (result?.permanent) {
        done.push(r.email); // a refused address will not start working on a retry
        refused.push(r.email);
      } else errors.push(result ? result.error : 'אין תשובה משרת המייל');
    });
    const note = refused.length ? `כתובות שנדחו: ${refused.join(', ')}` : null;
    if (errors.length === 0 && !p.more) {
      updates.push(finish(p.row.id, 'sent', note, done));
      completed++;
    } else if (errors.length === 0) {
      // Budget used up: carry on from here next run.
      updates.push(
        db
          .prepare(`UPDATE outbox SET claim = NULL, done_to = ?, next_at = ?, last_error = COALESCE(?, last_error) WHERE id = ? AND claim = ?`)
          .bind(JSON.stringify(done), now, note, p.row.id, token),
      );
    } else {
      const attempts = p.row.attempts + 1;
      if (attempts >= MAX_ATTEMPTS) updates.push(finish(p.row.id, 'failed', errors[0], done));
      else
        updates.push(
          db
            .prepare(`UPDATE outbox SET claim = NULL, attempts = ?, done_to = ?, next_at = ?, last_error = ? WHERE id = ? AND claim = ?`)
            .bind(attempts, JSON.stringify(done), plus(now, RETRY_MINUTES[attempts - 1] * 60_000), errors[0], p.row.id, token),
        );
    }
  }
  await db.batch(updates);
  return completed;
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
  opening_price_cents: number | null;
  note: string | null;
  /** How many winners the auction is for. */
  seats: number;
  /** JSON list of the places filled: {s: seat, u: user, n: name, p: price in cents, m: method}. */
  winners_json?: string | null;
  /** JSON list of who took a place at publish (bankrupt), in order: {u: user, n: name}. */
  forced_json?: string | null;
  pool_size: number;
  /** JSON list of the people in the pool whom staff marked unable to win. */
  no_win_ids?: string | null;
}

type Loaded = { recipients: Recipient[]; contentFor: (r: Recipient) => Content; inline?: InlineImage[] } | { skip: string };

/**
 * The price graph for a closed auction, as a picture for its email: made once, for every recipient's copy. None when
 * there was no bidding (a lottery, a forced allocation), and none if drawing it fails: the email goes out without it.
 */
async function closingChart(db: D1Database, auctionId: string): Promise<{ image: InlineImage; partial: boolean; finals: number } | null> {
  try {
    const ph = await loadPriceHistory(db, auctionId);
    if (!ph || ph.running || ph.history.method !== 'auction' || !ph.history.points.some((p) => p.lowest !== null)) return null;
    const png = await priceChartPng(ph.history);
    return {
      image: { cid: `price-${auctionId}@alumot`, filename: 'price.png', contentType: 'image/png', base64Lines: bytesBase64Lines(png) },
      partial: ph.history.partial,
      finals: new Set(ph.history.finalPrices).size,
    };
  } catch (err) {
    console.error('price graph for the email failed', auctionId, err);
    return null;
  }
}

async function loadNotice(db: D1Database, row: OutboxRow, siteUrl: string): Promise<Loaded> {
  const a = await first<AuctionFacts>(
    db,
    `SELECT a.title, a.description, d.name AS type_name, a.duty_start, a.duty_end, a.deadline, a.status, a.method, a.seats,
       COALESCE(a.opening_price_cents, d.opening_price_cents) AS opening_price_cents, a.note,
       (SELECT json_group_array(json_object('s', s.seat, 'u', s.winner_id, 'n', w.full_name, 'p', s.price_cents, 'm', s.method))
          FROM auction_seats s JOIN users w ON w.id = s.winner_id WHERE s.auction_id = a.id) AS winners_json,
       (SELECT COUNT(*) FROM auction_pool p WHERE p.auction_id = a.id) AS pool_size,
       (SELECT json_group_array(p.user_id) FROM auction_pool p WHERE p.auction_id = a.id AND p.no_win = 1) AS no_win_ids,
       (SELECT json_group_array(json_object('u', f.user_id, 'n', fu.full_name, 'o', f.forced))
          FROM auction_pool f JOIN users fu ON fu.id = f.user_id WHERE f.auction_id = a.id AND f.forced > 0) AS forced_json
     FROM auctions a JOIN duty_types d ON d.id = a.duty_type_id
     WHERE a.id = ?`,
    row.auction_id,
  );
  if (!a) return { skip: 'המכרז לא נמצא' };
  if ((row.kind === 'open' || row.kind === 'added') && a.status !== 'open') return { skip: 'המכרז כבר לא פתוח' };

  const recipients = row.user_ids
    ? await all<Recipient>(
        db,
        `SELECT id, email, COALESCE(full_name, '') AS name FROM users
         WHERE id IN (SELECT value FROM json_each(?)) AND status = 'active' AND notify_email = 1 ORDER BY id`,
        row.user_ids,
      )
    : // The pool, and anyone else whose balance this auction touched (someone a duty was handed to by staff).
      await all<Recipient>(
        db,
        `SELECT u.id, u.email, COALESCE(u.full_name, '') AS name FROM users u
         WHERE u.id IN (SELECT user_id FROM auction_pool WHERE auction_id = ?1 UNION SELECT user_id FROM ledger WHERE auction_id = ?1)
           AND u.status = 'active' AND u.notify_email = 1 ORDER BY u.id`,
        row.auction_id,
      );
  if (recipients.length === 0) return { skip: 'אין למי לשלוח' };
  const chart = row.kind === 'closed' ? await closingChart(db, row.auction_id) : null;
  if (!chart) return { recipients, contentFor: (r) => noticeContent(row.kind, a, siteUrl, r) };
  const caption = [
    `ההצעה הנמוכה לאורך המכרז. הקו המקווקו הכתום הוא מחיר הפתיחה, ${chart.finals > 1 ? 'והנקודות הן מחירי הזכייה' : 'והנקודה היא מחיר הזכייה'}.`,
    ...(chart.partial ? ['הגרף חלקי: חלק מהמכרז רץ לפני שהאתר שמר כל הצעה.'] : []),
  ].join(' ');
  return {
    recipients,
    contentFor: (r) => ({ ...noticeContent(row.kind, a, siteUrl, r), image: { cid: chart.image.cid, caption } }),
    inline: [chart.image],
  };
}

// ---------------------------------------------------------------- handover notices

interface SwapFacts {
  auction_id: string;
  title: string;
  type_name: string;
  duty_type_id: number;
  duty_start: string | null;
  duty_end: string | null;
  status: string;
  price_cents: number;
  bonus_cents: number;
  note: string;
  from_user: number;
  from_name: string;
  target_user: number | null;
  target_name: string | null;
  to_user: number | null;
  to_name: string | null;
  by_staff: number;
}

const ACTIVE_WITH_EMAIL = `u.status = 'active' AND u.notify_email = 1`;

async function loadSwap(db: D1Database, row: OutboxRow, siteUrl: string): Promise<Loaded> {
  const h = await first<SwapFacts>(
    db,
    `SELECT h.auction_id, a.title, d.name AS type_name, a.duty_type_id, a.duty_start, a.duty_end, h.status,
       COALESCE(h.price_cents, s.price_cents, 0) AS price_cents, h.bonus_cents, h.note, h.from_user, f.full_name AS from_name,
       h.target_user, t.full_name AS target_name, h.to_user, o.full_name AS to_name, h.by_staff
     FROM handovers h JOIN auctions a ON a.id = h.auction_id JOIN duty_types d ON d.id = a.duty_type_id
     LEFT JOIN auction_seats s ON s.auction_id = h.auction_id AND s.seat = h.seat
     JOIN users f ON f.id = h.from_user LEFT JOIN users t ON t.id = h.target_user LEFT JOIN users o ON o.id = h.to_user
     WHERE h.id = ?`,
    row.handover_id,
  );
  if (!h) return { skip: 'ההעברה לא נמצאה' };
  if (row.kind === 'swap_offer' && h.status !== 'open') return { skip: 'ההצעה כבר לא פתוחה' };

  const people = (sql: string, ...params: unknown[]) => all<Recipient>(db, sql, ...params);
  const select = `SELECT u.id, u.email, COALESCE(u.full_name, '') AS name FROM users u`;
  let recipients: Recipient[];
  if (row.kind === 'swap_offer') {
    recipients = h.target_user
      ? await people(`${select} WHERE u.id = ? AND ${ACTIVE_WITH_EMAIL}`, h.target_user)
      : await people(
          `${select} JOIN auction_pool p ON p.user_id = u.id
           WHERE p.auction_id = ?1 AND u.id != ?2 AND ${ACTIVE_WITH_EMAIL} AND p.no_win = 0
             AND (p.exempt_ok = 1 OR NOT EXISTS (SELECT 1 FROM exemptions e WHERE e.user_id = u.id AND e.duty_type_id = ?3 AND e.status = 'approved'))
             AND NOT EXISTS (SELECT 1 FROM auction_seats o WHERE o.auction_id = ?1 AND COALESCE(o.assignee_id, o.winner_id) = u.id)
           ORDER BY u.id`,
          h.auction_id,
          h.from_user,
          h.duty_type_id,
        );
  } else if (row.kind === 'swap_declined') {
    recipients = await people(`${select} WHERE u.id = ? AND ${ACTIVE_WITH_EMAIL}`, h.from_user);
  } else {
    // Done or undone: both sides. Whoever can undo a completed handover hears about it: the admins, and the duty
    // officers of the auction's branch (an auction of the whole organization has none).
    const done = row.kind === 'swap_done';
    const staff = `OR u.role = 'admin' OR (u.role = 'officer' AND u.branch = (SELECT branch FROM auctions WHERE id = ?3))`;
    recipients = await people(
      `${select} WHERE ${ACTIVE_WITH_EMAIL} AND (u.id IN (?1, ?2) ${done ? staff : ''}) ORDER BY u.id`,
      h.from_user,
      h.to_user ?? h.from_user,
      ...(done ? [h.auction_id] : []),
    );
  }
  if (recipients.length === 0) return { skip: 'אין למי לשלוח' };
  return { recipients, contentFor: (r) => swapContent(row.kind as SwapKind, h, siteUrl, r) };
}

function swapContent(kind: SwapKind, h: SwapFacts, siteUrl: string, r: Recipient): Content {
  const site = siteUrl ? `${siteUrl}/` : '';
  const hello = [greeting(r)];
  const timing = h.duty_start ? [`מתי: ${fmtWhen(h.duty_start)}${h.duty_end ? ` עד ${fmtWhen(h.duty_end)}` : ''}`] : [];
  const total = h.price_cents + h.bonus_cents;
  const amounts =
    h.bonus_cents > 0
      ? `${fmtShibolim(total)}: מחיר התורנות, ${fmtShibolim(h.price_cents)}, ועוד בונוס של ${fmtShibolim(h.bonus_cents)}`
      : `${fmtShibolim(h.price_cents)}, מחיר התורנות`;

  if (kind === 'swap_offer') {
    const personal = h.target_user !== null;
    return {
      subject: personal ? `בקשת החלפה: ${h.title}` : `מחפשים מחליף: ${h.title}`,
      paragraphs: [
        hello,
        [personal ? `קיבלת בקשה מ${h.from_name} לקחת את התורנות ${h.title}.` : `מחפשים מחליף בתורנות ${h.title}, במקום ${h.from_name}.`],
        [`סוג תורנות: ${h.type_name}`, ...timing, `מי שלוקח אותה מקבל ${amounts}.`, ...(h.note ? [`הערה: ${h.note}`] : [])],
        [personal ? 'אפשר להסכים או לסרב בלוח הבקרה באתר.' : 'הראשון שמאשר באתר מקבל את התורנות.'],
      ],
      link: site ? { label: personal ? 'לבקשה באתר' : 'ללוח ההחלפות', url: site } : null,
    };
  }
  if (kind === 'swap_declined') {
    return {
      subject: `בקשת ההחלפה נדחתה: ${h.title}`,
      paragraphs: [hello, [`הבקשה שלך מ${h.target_name} לקחת את התורנות ${h.title} נדחתה.`, 'אפשר לבקש ממישהו אחר, או לפרסם אותה בלוח ההחלפות.']],
      link: site ? { label: 'לאתר', url: site } : null,
    };
  }
  if (kind === 'swap_undone') {
    return {
      subject: `העברת התורנות בוטלה: ${h.title}`,
      paragraphs: [hello, [`אחראי התורנויות ביטל את העברת התורנות ${h.title} מ${h.from_name} ל${h.to_name}.`, `התורנות חזרה ל${h.from_name}, וכל השיבולים שעברו חזרו.`]],
      link: site ? { label: 'לאתר', url: site } : null,
    };
  }
  // done
  if (r.id === h.to_user) {
    return {
      subject: `התורנות עברה אליך: ${h.title}`,
      paragraphs: [
        hello,
        [h.by_staff ? `אחראי התורנויות העביר אליך את התורנות ${h.title}, במקום ${h.from_name}.` : `התורנות ${h.title} עברה אליך מ${h.from_name}.`, ...timing],
        [`נכנסו ליתרה שלך ${amounts}.`],
      ],
      link: site ? { label: 'התורנויות שלי', url: site } : null,
    };
  }
  if (r.id === h.from_user) {
    return {
      subject: `התורנות הועברה: ${h.title}`,
      paragraphs: [
        hello,
        [h.by_staff ? `אחראי התורנויות העביר את התורנות ${h.title} ל${h.to_name}.` : `התורנות ${h.title} עברה ממך ל${h.to_name}.`],
        [`ירדו מהיתרה שלך ${amounts}.`],
      ],
      link: site ? { label: 'היתרה שלך באתר', url: site } : null,
    };
  }
  return {
    subject: `העברת תורנות: ${h.title}`,
    paragraphs: [
      hello,
      [`התורנות ${h.title} עברה מ${h.from_name} ל${h.to_name}${h.by_staff ? ', בהעברה של אחראי' : ''}.`, ...timing, `עבר איתה: ${amounts}.`],
      ['אפשר לבטל את ההעברה במסך ניהול המכרזים.'],
    ],
    link: site ? { label: 'לניהול המכרזים', url: `${site}#/admin/auctions` } : null,
  };
}

// ---------------------------------------------------------------- content

export interface Content {
  subject: string;
  /** Paragraphs; each is one or more lines. */
  paragraphs: string[][];
  link: { label: string; url: string } | null;
  /** Lines under the message; the notices' footer when absent. */
  footer?: string[];
  /** A picture under the paragraphs, sent with the message (see InlineImage), and what it shows. */
  image?: { cid: string; caption: string };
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

interface Winner {
  seat: number;
  id: number;
  name: string;
  priceCents: number;
  method: 'auction' | 'forced' | 'lottery';
}

/** The places filled, seat 1 first. */
function winnersOf(a: AuctionFacts): Winner[] {
  try {
    const rows = JSON.parse(a.winners_json ?? '[]') as { s: number; u: number; n: string; p: number; m: Winner['method'] }[];
    return rows.map((x) => ({ seat: x.s, id: x.u, name: x.n, priceCents: x.p, method: x.m })).sort((x, y) => x.seat - y.seat);
  } catch {
    return [];
  }
}

const greeting = (r: { name: string }) => {
  const first = r.name.trim().split(/\s+/)[0];
  return first ? `שלום ${first},` : 'שלום,';
};

export function noticeContent(kind: NoticeKind, a: AuctionFacts, siteUrl: string, r: Recipient): Content {
  const site = siteUrl ? `${siteUrl}/` : '';
  const hello = [greeting(r)];
  const timing: string[] = [];
  if (a.duty_start) timing.push(`ביצוע: ${fmtWhen(a.duty_start)}${a.duty_end ? ` עד ${fmtWhen(a.duty_end)}` : ''}`);

  if (kind === 'open' || kind === 'added') {
    const details = [a.title, `סוג תורנות: ${a.type_name}`, ...timing, `מועד אחרון להצעות: ${fmtWhen(a.deadline)}`];
    if (a.seats > 1) details.push(`מספר זוכים: ${a.seats}`);
    if (a.opening_price_cents !== null) details.push(`מחיר פתיחה, והמקסימום להצעה: ${fmtShibolim(a.opening_price_cents)}`);
    // Someone marked unable to win is told so, and that they will still pay their share: nothing to bid.
    let barred = false;
    try {
      barred = (JSON.parse(a.no_win_ids ?? '[]') as unknown[]).map(Number).includes(r.id);
    } catch {
      barred = false;
    }
    let forced: { u: number; n: string; o: number }[] = [];
    try {
      forced = (JSON.parse(a.forced_json ?? '[]') as { u: number; n: string; o: number }[]).sort((x, y) => x.o - y.o);
    } catch {
      forced = [];
    }
    const sharedRule = 'כל המבצעים מקבלים אותו סכום: הגבוהה מבין ההצעות הזוכות. כל מבצע גם משתתף, כמו כולם בפוטנציאל, בתשלום על המקומות של האחרים.';
    // Someone bankrupt who took a place at publish has nothing to bid: they are told the place is theirs and how it pays.
    if (forced.some((f) => f.u === r.id))
      return {
        subject: kind === 'open' ? `שובצת מראש: ${a.title}` : `נוספת למכרז: ${a.title}`,
        paragraphs: [
          hello,
          ['נפתח מכרז חדש בבורסת התורנויות, ושובצת מראש לאחד המקומות בו, כי היתרה שלך ב-0 ומטה.'],
          details,
          [`אין צורך להגיש הצעה: ${a.seats - forced.length === 1 ? 'המכרז הוא על המקום הנותר' : `המכרז הוא על ${a.seats - forced.length} המקומות הנותרים`}.`, sharedRule],
        ],
        link: site ? { label: 'לאתר', url: site } : null,
      };
    if (barred)
      return {
        subject: kind === 'open' ? `מכרז חדש: ${a.title}` : `נוספת למכרז: ${a.title}`,
        paragraphs: [
          hello,
          [kind === 'open' ? 'נפתח מכרז חדש בבורסת התורנויות, ונכללת בפוטנציאל שלו.' : 'נוספת לפוטנציאל של מכרז פתוח בבורסת התורנויות.'],
          details,
          ['אחראי התורנויות סימן שאתה לא יכול לזכות בתורנות הזו, ולכן אין צורך להגיש הצעה. כשהמכרז ייסגר תשלם את חלקך לזוכה, כמו כל השאר בפוטנציאל.'],
        ],
        link: site ? { label: 'לאתר', url: site } : null,
      };
    return {
      subject: kind === 'open' ? `מכרז חדש: ${a.title}` : `נוספת למכרז: ${a.title}`,
      paragraphs: [
        hello,
        [kind === 'open' ? 'נפתח מכרז חדש בבורסת התורנויות, ונכללת בפוטנציאל שלו.' : 'נוספת לפוטנציאל של מכרז פתוח בבורסת התורנויות.'],
        details,
        ...(a.description ? [[a.description]] : []),
        a.seats > 1
          ? [
              ...(forced.length
                ? [
                    `${forced.map((f) => f.n).join(', ')} ${forced.length === 1 ? 'שובץ' : 'שובצו'} מראש, כי ${forced.length === 1 ? 'היה' : 'היו'} בפשיטת רגל. ${
                      a.seats - forced.length === 1 ? 'ההצעה הנמוכה ביותר זוכה במקום הנותר.' : `${a.seats - forced.length} ההצעות הנמוכות ביותר זוכות במקומות הנותרים.`
                    }`,
                  ]
                : [`${a.seats} ההצעות הנמוכות ביותר זוכות.`]),
              sharedRule,
            ]
          : ['ההצעה הנמוכה ביותר זוכה, והזוכה מקבל את הסכום מכל השאר בפוטנציאל.'],
      ],
      link: site ? { label: 'להגשת הצעה', url: site } : null,
    };
  }

  if (kind === 'closed') {
    const winners = winnersOf(a);
    if (winners.length > 1) return closedSeveral(a, winners, site, hello, timing, r);
    const w = winners[0];
    const price = w?.priceCents ?? 0;
    const winnerName = w?.name ?? '';
    const payers = Math.max(a.pool_size - 1, 1);
    const mine = r.id === w?.id;
    if (mine) {
      const outcome =
        a.method === 'forced'
          ? `התורנות שובצה לך בלי מכרז, כי היית בפשיטת רגל. המחיר הוא מחיר הייחוס: ${fmtShibolim(price)}.`
          : a.method === 'lottery'
            ? `לא הוגשו הצעות, והתורנות הוגרלה. עלית בהגרלה, במחיר הייחוס: ${fmtShibolim(price)}.`
            : `זכית בתורנות, עם ההצעה הנמוכה ביותר: ${fmtShibolim(price)}.`;
      return {
        subject: a.method === 'forced' ? `שובצת: ${a.title}` : `זכית: ${a.title}`,
        paragraphs: [
          hello,
          [a.title, outcome, ...timing],
          [`הסכום נכנס ליתרה שלך: ${payers} האנשים האחרים בפוטנציאל משלמים אותו בחלקים שווים.`],
        ],
        link: site ? { label: 'היתרה שלך באתר', url: site } : null,
      };
    }
    const outcome =
      a.method === 'forced'
        ? `בפוטנציאל היה מי שפושט רגל, ולכן לא נפתח מכרז: התורנות שובצה ל${winnerName} במחיר הייחוס, ${fmtShibolim(price)}.`
        : a.method === 'lottery'
          ? `לא הוגשו הצעות, ולכן התורנות הוגרלה במחיר הייחוס, ${fmtShibolim(price)}. הזוכה בהגרלה: ${winnerName}.`
          : `הזוכה: ${winnerName}, עם ההצעה הנמוכה ביותר: ${fmtShibolim(price)}.`;
    return {
      subject: a.method === 'forced' ? `שיבוץ כפוי: ${a.title}` : `המכרז נסגר: ${a.title}`,
      paragraphs: [
        hello,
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
      paragraphs: [hello, [`המכרז על ${a.title} בוטל${reason}. לא היו העברות שיבולים.`]],
      link: site ? { label: 'לאתר', url: site } : null,
    };
  }

  return {
    subject: `תוצאת המכרז בוטלה: ${a.title}`,
    paragraphs: [hello, [`תוצאת המכרז על ${a.title} בוטלה, וכל העברות השיבולים שלו הוחזרו.`, ...(a.note ? [`סיבה: ${a.note}`] : [])]],
    link: site ? { label: 'היתרה שלך באתר', url: site } : null,
  };
}

/**
 * The closing notice of an auction with several winners: who performs, the one price they all get, and the shares.
 * Every place is paid for by everyone else in the pool, performers too.
 */
function closedSeveral(a: AuctionFacts, winners: Winner[], site: string, hello: string[], timing: string[], r: Recipient): Content {
  const price = winners[0].priceCents;
  const others = Math.max(a.pool_size - 1, 1);
  const forcedRun = a.method === 'forced';
  const drawn = winners.some((w) => w.method === 'lottery');
  const how = (w: Winner) => (w.method === 'forced' ? ' (שובץ: פשיטת רגל)' : w.method === 'lottery' ? ' (בהגרלה)' : '');
  const list = winners.map((w) => `${w.name}${how(w)}`);
  const short = winners.length < a.seats ? [`אוישו ${winners.length} מתוך ${a.seats} מקומות: לא היו בפוטנציאל מספיק אנשים שיכולים לזכות.`] : [];
  const priceLine = forcedRun
    ? `כל מבצע מקבל את מחיר הייחוס: ${fmtShibolim(price)}. לא היה מכרז שיקבע מחיר אחר.`
    : `כל מבצע מקבל ${fmtShibolim(price)}: ההצעה הגבוהה מבין הזוכות${drawn ? ', או מחיר הייחוס כשהוא גבוה ממנה, כי חלק מהמקומות הוגרלו' : ''}.`;
  const mine = winners.find((w) => w.id === r.id);
  if (mine) {
    const outcome =
      mine.method === 'forced'
        ? forcedRun
          ? 'שובצת לאחד המקומות בלי מכרז, כי היית בפשיטת רגל.'
          : 'שובצת מראש לאחד המקומות, כי היית בפשיטת רגל, ואתה מקבל כמו כל המבצעים.'
        : mine.method === 'lottery'
          ? 'לא הוגשו מספיק הצעות לכל המקומות, ועלית בהגרלה על אחד מהם.'
          : `זכית באחד מ-${a.seats} המקומות בתורנות.`;
    const myShare = Math.round(((winners.length - 1) * price) / others);
    return {
      subject: mine.method === 'forced' ? `שובצת: ${a.title}` : `זכית: ${a.title}`,
      paragraphs: [
        hello,
        [a.title, outcome, ...timing],
        ['המבצעים:', ...list, ...short],
        [priceLine, `גם אתה משתתף, כמו כולם בפוטנציאל, בתשלום על המקומות של שאר המבצעים: כ-${fmtShibolim(myShare)}.`],
      ],
      link: site ? { label: 'היתרה שלך באתר', url: site } : null,
    };
  }
  const share = Math.round((winners.length * price) / others);
  return {
    subject: forcedRun ? `שיבוץ כפוי: ${a.title}` : `המכרז נסגר: ${a.title}`,
    paragraphs: [
      hello,
      [
        forcedRun ? `התורנות ${a.title} שובצה בלי מכרז, כי בפוטנציאל היו פושטי רגל.` : `המכרז על ${a.title} נסגר, עם ${a.seats} זוכים.`,
        ...timing,
      ],
      ['המבצעים:', ...list, ...short],
      [priceLine, `כל אחד בפוטנציאל משלם חלק שווה על כל מקום שאינו שלו. החלק שלך: כ-${fmtShibolim(share)}.`],
    ],
    link: site ? { label: 'היתרה והפירוט שלך באתר', url: site } : null,
  };
}

const footer = (s: MailSettings) => [
  'ההודעה נשלחה אוטומטית מבורסת התורנויות של אלומות. אפשר לכבות התראות במייל בעמוד הפרופיל באתר.',
  `כדי שההודעות יגיעו לתיבה הראשית, כדאי להוסיף את הכתובת ${s.user} לאנשי הקשר.`,
];

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function render(s: MailSettings, c: Content, now: string, to: { email: string; name: string }, inline?: InlineImage[]): string {
  const foot = c.footer ?? footer(s);
  const image = c.image && inline?.some((i) => i.cid === c.image!.cid) ? c.image : null;
  const text = [
    ...c.paragraphs.map((p) => p.join('\n')),
    ...(image ? [`${image.caption} (הגרף מופיע בגרסה המעוצבת של המייל.)`] : []),
    ...(c.link ? [`${c.link.label}: ${c.link.url}`] : []),
    `—\n${foot.join('\n')}`,
  ].join('\n\n');
  const html = [
    '<!doctype html><html lang="he" dir="rtl"><body style="margin:0;padding:16px;background:#ffffff">',
    '<div dir="rtl" style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.6;color:#111827;max-width:560px">',
    ...c.paragraphs.map((p) => `<p style="margin:0 0 14px">${p.map(esc).join('<br>')}</p>`),
    image
      ? `<img src="cid:${esc(image.cid)}" width="560" alt="${esc('גרף ההצעה הנמוכה לאורך המכרז')}" style="display:block;width:100%;max-width:560px;height:auto;border:1px solid #e5e7eb;border-radius:8px">` +
        `<p style="margin:6px 0 14px;color:#6b7280;font-size:13px">${esc(image.caption)}</p>`
      : '',
    c.link
      ? `<p style="margin:20px 0"><a href="${esc(c.link.url)}" style="display:inline-block;background:#059669;color:#ffffff;text-decoration:none;padding:10px 18px;border-radius:10px;font-weight:bold">${esc(c.link.label)}</a></p>`
      : '',
    `<p style="margin:24px 0 0;color:#6b7280;font-size:12px">${foot.map(esc).join('<br>')}</p>`,
    '</div></body></html>',
  ].join('');
  const host = s.siteUrl ? new URL(s.siteUrl).hostname : s.user.split('@')[1];
  return composeMessage({
    fromName: s.fromName,
    fromEmail: s.user,
    toName: to.name, // none: the bare address (an address as the name broke the header, and Gmail refused it)
    toEmail: to.email,
    subject: c.subject,
    text,
    html,
    date: new Date(now),
    messageId: `${crypto.randomUUID()}@${host}`,
    inline: image ? inline : undefined,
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
export async function sendTestMail(env: Env, mailer: Mailer | null, to: { email: string; name: string }, now: string): Promise<void> {
  const s = mailSettings(env);
  if (!s || !mailer) throw new HttpError(409, 'שליחת מיילים לא מוגדרת: חסרים SMTP_USER ו-SMTP_PASSWORD ב-Cloudflare');
  const data = render(
    s,
    {
      subject: 'בדיקת מייל מבורסת התורנויות',
      paragraphs: [[greeting(to)], ['זו הודעת בדיקה: אם היא הגיעה, ההתראות במייל עובדות.']],
      link: s.siteUrl ? { label: 'לאתר', url: `${s.siteUrl}/` } : null,
    },
    now,
    to,
  );
  const [result] = await mailer.send([{ from: s.user, to: [to.email], data }]);
  if (!result?.ok) throw new HttpError(502, `השליחה נכשלה: ${result ? result.error : 'אין תשובה משרת המייל'}`);
}
