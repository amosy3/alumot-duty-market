// Duty handovers. Whoever holds a duty can pass it to someone from the auction's pool, until the duty starts.
// With several winners, each place moves on its own, and nobody holds two places of the same auction.
// The duty moves with the price paid for it, plus an optional bonus from the giver (the one exception to
// "no transfers"). A personal request goes to one person; an offer on the swap board goes to the whole pool,
// and the first to accept takes it. Staff are told by email and can reassign a duty or undo a handover.
import type { HandoverView } from '../shared/types';
import { all, BANKRUPTCY_REFRESH, first, fromCents, run, type UserRow } from './db';
import { HttpError } from './env';
import { enqueueSwapNotice } from './notify';
import { assertManagesAuction, managesBranch } from './scope';
import { bad, balanceCents, cleanText, conflict, notFound } from './services';

const forbidden = (msg: string) => new HttpError(403, msg);
const isStaff = (u: UserRow) => u.role === 'officer' || u.role === 'admin';

interface Duty {
  id: string;
  title: string;
  duty_type_id: number;
  duty_start: string | null;
  status: string;
  seat: number;
  price_cents: number;
  holder_id: number;
}

const DUTY_SELECT = `SELECT a.id, a.title, a.duty_type_id, a.duty_start, a.status, s.seat, s.price_cents, COALESCE(s.assignee_id, s.winner_id) AS holder_id
  FROM auctions a JOIN auction_seats s ON s.auction_id = a.id`;

/** The place this user holds in the auction. */
async function myPlace(db: D1Database, user: UserRow, auctionId: string): Promise<Duty> {
  const a = await first<Duty>(db, `${DUTY_SELECT} WHERE a.id = ? AND COALESCE(s.assignee_id, s.winner_id) = ?`, auctionId, user.id);
  if (a) return a;
  if (!(await first(db, `SELECT 1 FROM auctions WHERE id = ?`, auctionId))) throw notFound('התורנות לא נמצאה');
  throw forbidden('התורנות הזו לא אצלך');
}

/** One place of the auction, by its number. */
async function placeOf(db: D1Database, auctionId: string, seat: number): Promise<Duty> {
  const a = await first<Duty>(db, `${DUTY_SELECT} WHERE a.id = ? AND s.seat = ?`, auctionId, seat);
  if (!a) throw notFound('התורנות לא נמצאה');
  return a;
}

const hasStarted = (dutyStart: string | null, now: string) => dutyStart !== null && dutyStart <= now;

/** Not exempt from the duty type, unless staff put them in this pool knowing it. */
const NOT_EXEMPT = (type: string) =>
  `(p.exempt_ok = 1 OR NOT EXISTS (SELECT 1 FROM exemptions e WHERE e.user_id = u.id AND e.duty_type_id = ${type} AND e.status = 'approved'))`;

/** Holds no place of this auction already: one person, one place. */
const NO_PLACE = `NOT EXISTS (SELECT 1 FROM auction_seats o WHERE o.auction_id = p.auction_id AND COALESCE(o.assignee_id, o.winner_id) = u.id)`;

/**
 * In the pool, not marked unable to win this auction, not exempt from its duty type (or included despite it), and not
 * already holding one of its places.
 */
const MAY_TAKE = (type: string) => `p.no_win = 0 AND ${NOT_EXEMPT(type)} AND ${NO_PLACE}`;

/** Active, in the auction's pool, not marked unable to win it, and not exempt from its duty type (or included despite it). */
async function canTake(db: D1Database, auctionId: string, dutyTypeId: number, userId: number): Promise<boolean> {
  const row = await first<{ ok: number }>(
    db,
    `SELECT 1 AS ok FROM auction_pool p JOIN users u ON u.id = p.user_id
     WHERE p.auction_id = ?1 AND u.id = ?2 AND u.status = 'active' AND ${MAY_TAKE('?3')}`,
    auctionId,
    userId,
    dutyTypeId,
  );
  return row !== null;
}

/** Whole shibolim, 0 or more. */
function bonusCents(value: unknown): number {
  if (value === null || value === undefined || value === '') return 0;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n > 100_000) throw bad('בונוס: מספר שלם, 0 ומעלה');
  return n * 100;
}

const shibolim = (cents: number) => `${Number(fromCents(cents).toFixed(2))}`;

// ---------------------------------------------------------------- offering

/** People the holder can ask: active pool members who may take it (not marked unable to win, not exempt, no place yet). */
export async function candidates(db: D1Database, user: UserRow, auctionId: string): Promise<{ id: number; name: string }[]> {
  const a = await myPlace(db, user, auctionId);
  return all(
    db,
    `SELECT u.id, u.full_name AS name FROM auction_pool p JOIN users u ON u.id = p.user_id
     WHERE p.auction_id = ?1 AND u.status = 'active' AND u.id != ?2 AND ${MAY_TAKE('?3')}
     ORDER BY u.full_name`,
    auctionId,
    user.id,
    a.duty_type_id,
  );
}

export async function offerHandover(
  db: D1Database,
  user: UserRow,
  input: { auctionId?: unknown; targetUserId?: unknown; bonus?: unknown; note?: unknown },
  now: string,
): Promise<{ id: number }> {
  const auctionId = String(input.auctionId ?? '');
  const st = await first<{ status: string }>(db, `SELECT status FROM auctions WHERE id = ?`, auctionId);
  if (!st) throw notFound('התורנות לא נמצאה');
  if (st.status !== 'closed') throw conflict('אפשר להעביר רק תורנות ממכרז שנסגר');
  const a = await myPlace(db, user, auctionId);
  if (hasStarted(a.duty_start, now)) throw conflict('התורנות כבר התחילה');

  const price = a.price_cents;
  const bonus = bonusCents(input.bonus);
  // The giver returns the price; a bonus can only come from what is left after that.
  const room = Math.max(0, (await balanceCents(db, user.id)) - price);
  if (bonus > room) throw bad(`הבונוס גדול מדי. אחרי החזרת המחיר יישארו לך ${shibolim(room)} שיבולים, וזה הבונוס המרבי.`);

  let target: number | null = null;
  if (input.targetUserId !== undefined && input.targetUserId !== null && input.targetUserId !== '') {
    target = Number(input.targetUserId);
    if (!Number.isInteger(target) || target === user.id) throw bad('צריך לבחור מישהו אחר');
    if (!(await canTake(db, a.id, a.duty_type_id, target)))
      throw bad('אפשר לבקש רק ממי שהיה בפוטנציאל של המכרז, פעיל, לא פטור מהסוג ולא זוכה בעצמו באותו מכרז');
  }
  const note = cleanText(input.note, 'הערה', 300, false);

  let id: number;
  try {
    const res = await db
      .prepare(`INSERT INTO handovers (auction_id, seat, from_user, target_user, bonus_cents, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .bind(a.id, a.seat, user.id, target, bonus, note, now)
      .run();
    id = Number(res.meta.last_row_id);
  } catch (err) {
    if (String(err).includes('UNIQUE')) throw conflict('כבר יש הצעה פתוחה להעברת התורנות הזו');
    throw err;
  }
  await enqueueSwapNotice(db, 'swap_offer', a.id, id, now).run();
  return { id };
}

export async function cancelHandover(db: D1Database, user: UserRow, handoverId: number, now: string): Promise<void> {
  const h = await first<{ from_user: number; status: string; auction_id: string }>(
    db,
    `SELECT from_user, status, auction_id FROM handovers WHERE id = ?`,
    handoverId,
  );
  if (!h) throw notFound('ההצעה לא נמצאה');
  if (h.from_user !== user.id) {
    // Staff cancel offers in the auctions they manage.
    if (!isStaff(user)) throw forbidden('רק מי שהציע יכול לבטל');
    await assertManagesAuction(db, user, h.auction_id);
  }
  const changed = await run(
    db,
    `UPDATE handovers SET status = 'cancelled', decided_at = ?, decided_by = ? WHERE id = ? AND status = 'open'`,
    now,
    user.id,
    handoverId,
  );
  if (changed !== 1) throw conflict('ההצעה כבר לא פתוחה');
}

export async function declineHandover(db: D1Database, user: UserRow, handoverId: number, now: string): Promise<void> {
  const h = await first<{ auction_id: string; target_user: number | null; status: string }>(
    db,
    `SELECT auction_id, target_user, status FROM handovers WHERE id = ?`,
    handoverId,
  );
  if (!h) throw notFound('ההצעה לא נמצאה');
  if (h.target_user !== user.id) throw forbidden('הבקשה לא מיועדת אליך');
  const [update] = await db.batch([
    db
      .prepare(`UPDATE handovers SET status = 'declined', decided_at = ?, decided_by = ? WHERE id = ? AND status = 'open'`)
      .bind(now, user.id, handoverId),
    enqueueSwapNotice(db, 'swap_declined', h.auction_id, handoverId, now, `EXISTS (SELECT 1 FROM handovers WHERE id = ?5 AND status = 'declined' AND decided_at = ?4)`),
  ]);
  if (update.meta.changes !== 1) throw conflict('הבקשה כבר לא פתוחה');
}

// ---------------------------------------------------------------- moving the duty

interface OpenHandover {
  id: number;
  auction_id: string;
  seat: number;
  from_user: number;
  target_user: number | null;
  bonus_cents: number;
  status: string;
  duty_type_id: number;
  duty_start: string | null;
  auction_status: string;
  price_cents: number | null;
  holder_id: number | null;
}

// The first statement of a batch that moves a duty stamps its place with a fresh token; every later statement
// runs only if that stamp is there. So a batch whose first step lost a race changes nothing at all.
const stamped = (param: number) => `EXISTS (SELECT 1 FROM auction_seats WHERE lock = ?${param})`;
const unstamp = (db: D1Database, auctionId: string, seat: number, token: string) =>
  db.prepare(`UPDATE auction_seats SET lock = NULL WHERE auction_id = ? AND seat = ? AND lock = ?`).bind(auctionId, seat, token);

/** Ledger rows that move the price (and bonus) from the giver to the taker. */
function moneyMoves(db: D1Database, h: { id: number; auction_id: string; from_user: number }, taker: number, price: number, bonus: number, actor: number, now: string, token: string) {
  const rows = [
    ...(price ? [{ u: h.from_user, a: -price, k: 'handover' }, { u: taker, a: price, k: 'handover' }] : []),
    ...(bonus ? [{ u: h.from_user, a: -bonus, k: 'bonus' }, { u: taker, a: bonus, k: 'bonus' }] : []),
  ];
  return db
    .prepare(
      `INSERT INTO ledger (user_id, amount_cents, kind, auction_id, handover_id, created_by, created_at)
       SELECT json_extract(j.value, '$.u'), json_extract(j.value, '$.a'), json_extract(j.value, '$.k'), ?1, ?2, ?3, ?4
       FROM json_each(?5) AS j WHERE ${stamped(6)}`,
    )
    .bind(h.auction_id, h.id, actor, now, JSON.stringify(rows), token);
}

/**
 * Moves the place to `taker` in one batch. It happens only if the place is still with the giver, the offer still open,
 * the taker holds no other place of the auction, and (with a bonus) the giver can still pay. Two people accepting at
 * once: one gets the duty, the other a 409.
 */
async function complete(db: D1Database, h: OpenHandover, taker: number, actor: number, now: string): Promise<void> {
  const price = h.price_cents ?? 0;
  const token = crypto.randomUUID();
  const results = await db.batch([
    db
      .prepare(
        `UPDATE auction_seats SET assignee_id = ?1, lock = ?7 WHERE auction_id = ?2 AND seat = ?8 AND COALESCE(assignee_id, winner_id) = ?3
           AND EXISTS (SELECT 1 FROM auctions WHERE id = ?2 AND status = 'closed')
           AND EXISTS (SELECT 1 FROM handovers WHERE id = ?4 AND status = 'open')
           AND NOT EXISTS (SELECT 1 FROM auction_seats o WHERE o.auction_id = ?2 AND COALESCE(o.assignee_id, o.winner_id) = ?1)
           AND (?5 = 0 OR (SELECT COALESCE(SUM(amount_cents), 0) FROM ledger WHERE user_id = ?3) >= ?6)`,
      )
      .bind(taker, h.auction_id, h.from_user, h.id, h.bonus_cents, price + h.bonus_cents, token, h.seat),
    db
      .prepare(`UPDATE handovers SET status = 'done', to_user = ?1, price_cents = ?2, decided_at = ?3, decided_by = ?4 WHERE id = ?5 AND status = 'open' AND ${stamped(6)}`)
      .bind(taker, price, now, actor, h.id, token),
    moneyMoves(db, h, taker, price, h.bonus_cents, actor, now, token),
    db.prepare(BANKRUPTCY_REFRESH).bind(now),
    enqueueSwapNotice(db, 'swap_done', h.auction_id, h.id, now, stamped(6), [token]),
    unstamp(db, h.auction_id, h.seat, token),
  ]);
  if (results[1].meta.changes !== 1) throw conflict('מישהו אחר כבר לקח את התורנות, או שההצעה השתנתה');
}

async function loadOpen(db: D1Database, handoverId: number): Promise<OpenHandover> {
  const h = await first<OpenHandover>(
    db,
    `SELECT h.id, h.auction_id, h.seat, h.from_user, h.target_user, h.bonus_cents, h.status, a.duty_type_id, a.duty_start,
       a.status AS auction_status, s.price_cents, COALESCE(s.assignee_id, s.winner_id) AS holder_id
     FROM handovers h JOIN auctions a ON a.id = h.auction_id
     LEFT JOIN auction_seats s ON s.auction_id = h.auction_id AND s.seat = h.seat
     WHERE h.id = ?`,
    handoverId,
  );
  if (!h) throw notFound('ההצעה לא נמצאה');
  return h;
}

export async function acceptHandover(db: D1Database, user: UserRow, handoverId: number, now: string): Promise<void> {
  const h = await loadOpen(db, handoverId);
  if (h.status !== 'open') throw conflict('ההצעה כבר לא פתוחה');
  if (h.from_user === user.id) throw bad('זו ההצעה שלך');
  if (h.target_user !== null && h.target_user !== user.id) throw forbidden('הבקשה מיועדת למישהו אחר');
  if (h.auction_status !== 'closed' || h.holder_id !== h.from_user) throw conflict('התורנות כבר לא אצל מי שהציע אותה');
  if (hasStarted(h.duty_start, now)) throw conflict('התורנות כבר התחילה');
  if (!(await canTake(db, h.auction_id, h.duty_type_id, user.id)))
    throw forbidden('רק מי שהיה בפוטנציאל של המכרז, לא פטור מסוג התורנות ולא זוכה בעצמו באותו מכרז, יכול לקחת אותה');
  if (h.bonus_cents > 0 && (await balanceCents(db, h.from_user)) < (h.price_cents ?? 0) + h.bonus_cents)
    throw conflict('למציע כבר אין מספיק שיבולים לבונוס הזה. אפשר לבקש ממנו לפרסם את ההצעה מחדש.');
  await complete(db, h, user.id, user.id, now);
}

/**
 * Staff: give a place to anyone active who holds no other place of this auction, without a bonus (a duty officer: to
 * someone of their branch). Any open offer for that place is cancelled. `seatInput` picks the place (1 when the
 * auction had one winner).
 */
export async function reassignDuty(
  db: D1Database,
  staff: UserRow,
  auctionId: string,
  seatInput: unknown,
  toUserId: unknown,
  now: string,
): Promise<void> {
  const seat = seatInput === undefined || seatInput === null || seatInput === '' ? 1 : Number(seatInput);
  if (!Number.isInteger(seat) || seat < 1) throw bad('מקום לא תקין');
  const a = await placeOf(db, auctionId, seat);
  if (a.status !== 'closed') throw conflict('אפשר להעביר רק תורנות ממכרז שנסגר');
  const to = Number(toUserId);
  if (!Number.isInteger(to) || to === a.holder_id) throw bad('צריך לבחור מישהו אחר');
  const target = await first<{ status: string; branch: string | null }>(db, `SELECT status, branch FROM users WHERE id = ?`, to);
  if (target?.status !== 'active') throw bad('אפשר להעביר רק למשתמש פעיל');
  if (!managesBranch(staff, target.branch)) throw forbidden('אפשר להעביר רק למישהו מהענף שלך');
  if (await first(db, `SELECT 1 FROM auction_seats WHERE auction_id = ? AND COALESCE(assignee_id, winner_id) = ?`, a.id, to))
    throw bad('הוא כבר מבצע את התורנות הזו, במקום אחר');

  await run(
    db,
    `UPDATE handovers SET status = 'cancelled', decided_at = ?, decided_by = ? WHERE auction_id = ? AND seat = ? AND status = 'open'`,
    now,
    staff.id,
    a.id,
    a.seat,
  );
  let id: number;
  try {
    const res = await db
      .prepare(`INSERT INTO handovers (auction_id, seat, from_user, target_user, by_staff, created_at) VALUES (?, ?, ?, ?, 1, ?)`)
      .bind(a.id, a.seat, a.holder_id, to, now)
      .run();
    id = Number(res.meta.last_row_id);
  } catch (err) {
    if (String(err).includes('UNIQUE')) throw conflict('מישהו בדיוק פתח הצעה להעברת התורנות הזו. נסה שוב.');
    throw err;
  }
  try {
    await complete(db, await loadOpen(db, id), to, staff.id, now);
  } catch (err) {
    await run(db, `UPDATE handovers SET status = 'cancelled', decided_at = ? WHERE id = ? AND status = 'open'`, now, id);
    throw err;
  }
}

/** Staff: undo the latest handover of a duty. The duty and every shibolet it moved go back. */
export async function undoHandover(db: D1Database, staff: UserRow, handoverId: number, now: string): Promise<void> {
  const h = await first<{
    auction_id: string;
    seat: number;
    from_user: number;
    to_user: number | null;
    status: string;
    holder_id: number | null;
    auction_status: string;
  }>(
    db,
    `SELECT h.auction_id, h.seat, h.from_user, h.to_user, h.status, COALESCE(s.assignee_id, s.winner_id) AS holder_id, a.status AS auction_status
     FROM handovers h JOIN auctions a ON a.id = h.auction_id
     LEFT JOIN auction_seats s ON s.auction_id = h.auction_id AND s.seat = h.seat
     WHERE h.id = ?`,
    handoverId,
  );
  if (!h) throw notFound('ההעברה לא נמצאה');
  await assertManagesAuction(db, staff, h.auction_id);
  if (h.status !== 'done' || h.auction_status !== 'closed') throw conflict('אפשר לבטל רק העברה שבוצעה, במכרז שנסגר');
  if (h.holder_id !== h.to_user) throw conflict('אפשר לבטל רק את ההעברה האחרונה של התורנות');
  const token = crypto.randomUUID();
  const results = await db.batch([
    // Back to the giver, unless they hold another place of this auction by now.
    db
      .prepare(
        `UPDATE auction_seats SET assignee_id = ?1, lock = ?4 WHERE auction_id = ?2 AND seat = ?6 AND COALESCE(assignee_id, winner_id) = ?3
           AND EXISTS (SELECT 1 FROM auctions WHERE id = ?2 AND status = 'closed')
           AND EXISTS (SELECT 1 FROM handovers WHERE id = ?5 AND status = 'done')
           AND NOT EXISTS (SELECT 1 FROM auction_seats o WHERE o.auction_id = ?2 AND COALESCE(o.assignee_id, o.winner_id) = ?1)`,
      )
      .bind(h.from_user, h.auction_id, h.to_user, token, handoverId, h.seat),
    db
      .prepare(`UPDATE handovers SET status = 'undone', undone_at = ?1, undone_by = ?2 WHERE id = ?3 AND status = 'done' AND ${stamped(4)}`)
      .bind(now, staff.id, handoverId, token),
    // An offer the taker made meanwhile is no longer theirs to make.
    db
      .prepare(
        `UPDATE handovers SET status = 'cancelled', decided_at = ?1, decided_by = ?2 WHERE auction_id = ?3 AND seat = ?5 AND status = 'open' AND ${stamped(4)}`,
      )
      .bind(now, staff.id, h.auction_id, token, h.seat),
    db
      .prepare(
        `INSERT INTO ledger (user_id, amount_cents, kind, auction_id, handover_id, note, created_by, created_at)
         SELECT user_id, -amount_cents, kind, auction_id, handover_id, 'ביטול העברה', ?1, ?2 FROM ledger WHERE handover_id = ?3 AND ${stamped(4)}`,
      )
      .bind(staff.id, now, handoverId, token),
    db.prepare(BANKRUPTCY_REFRESH).bind(now),
    enqueueSwapNotice(db, 'swap_undone', h.auction_id, handoverId, now, stamped(6), [token]),
    unstamp(db, h.auction_id, h.seat, token),
  ]);
  if (results[1].meta.changes !== 1) throw conflict('ההעברה השתנתה בינתיים, או שמי שהעביר מבצע כבר מקום אחר באותה תורנות. רענן ונסה שוב.');
}

/** Offers for duties that have started can no longer be taken. Run by the cron. */
export async function expireHandovers(db: D1Database, now: string): Promise<number> {
  return run(
    db,
    `UPDATE handovers SET status = 'expired', decided_at = ?1
     WHERE status = 'open' AND auction_id IN (SELECT id FROM auctions WHERE duty_start IS NOT NULL AND duty_start <= ?1)`,
    now,
  );
}

// ---------------------------------------------------------------- views

interface HandoverRow {
  id: number;
  auction_id: string;
  seat: number;
  title: string;
  duty_type_name: string;
  duty_start: string | null;
  duty_end: string | null;
  auction_price: number | null;
  price_cents: number | null;
  bonus_cents: number;
  note: string;
  from_user: number;
  from_name: string;
  target_user: number | null;
  target_name: string | null;
  to_user: number | null;
  to_name: string | null;
  status: HandoverView['status'];
  by_staff: number;
  created_at: string;
  decided_at: string | null;
}

const HANDOVER_SELECT = `SELECT h.id, h.auction_id, h.seat, a.title, d.name AS duty_type_name, a.duty_start, a.duty_end, s.price_cents AS auction_price,
    h.price_cents, h.bonus_cents, h.note, h.from_user, f.full_name AS from_name, h.target_user, t.full_name AS target_name,
    h.to_user, o.full_name AS to_name, h.status, h.by_staff, h.created_at, h.decided_at
  FROM handovers h JOIN auctions a ON a.id = h.auction_id JOIN duty_types d ON d.id = a.duty_type_id
  LEFT JOIN auction_seats s ON s.auction_id = h.auction_id AND s.seat = h.seat
  JOIN users f ON f.id = h.from_user LEFT JOIN users t ON t.id = h.target_user LEFT JOIN users o ON o.id = h.to_user`;

const toView = (r: HandoverRow): HandoverView => ({
  id: r.id,
  auctionId: r.auction_id,
  seat: r.seat,
  title: r.title,
  dutyTypeName: r.duty_type_name,
  dutyStart: r.duty_start,
  dutyEnd: r.duty_end,
  price: fromCents(r.price_cents ?? r.auction_price ?? 0),
  bonus: fromCents(r.bonus_cents),
  note: r.note,
  fromId: r.from_user,
  fromName: r.from_name,
  targetId: r.target_user,
  targetName: r.target_name,
  toId: r.to_user,
  toName: r.to_name,
  status: r.status,
  byStaff: r.by_staff === 1,
  createdAt: r.created_at,
  decidedAt: r.decided_at,
});

/** For the dashboard: open offers I made, and open offers I can take (personal requests to me, and the board). */
export async function myHandovers(db: D1Database, user: UserRow, now: string): Promise<{ mine: HandoverView[]; forMe: HandoverView[] }> {
  const mine = await all<HandoverRow>(db, `${HANDOVER_SELECT} WHERE h.status = 'open' AND h.from_user = ? ORDER BY h.created_at`, user.id);
  const forMe = await all<HandoverRow>(
    db,
    `${HANDOVER_SELECT}
     WHERE h.status = 'open' AND h.from_user != ?1 AND (a.duty_start IS NULL OR a.duty_start > ?2)
       AND (h.target_user = ?1 OR (h.target_user IS NULL
         AND EXISTS (SELECT 1 FROM auction_pool p JOIN users u ON u.id = p.user_id
           WHERE p.auction_id = h.auction_id AND p.user_id = ?1 AND ${MAY_TAKE('a.duty_type_id')})))
     ORDER BY COALESCE(a.duty_start, h.created_at)`,
    user.id,
    now,
  );
  return { mine: mine.map(toView), forMe: forMe.map(toView) };
}

/** For the staff auction list: every handover of these auctions, newest first. */
export async function handoversOf(db: D1Database, auctionIds: string[]): Promise<Map<string, HandoverView[]>> {
  const rows = auctionIds.length
    ? await all<HandoverRow>(
        db,
        `${HANDOVER_SELECT} WHERE h.auction_id IN (SELECT value FROM json_each(?)) AND h.status != 'cancelled' ORDER BY h.id DESC`,
        JSON.stringify(auctionIds),
      )
    : [];
  const by = new Map<string, HandoverView[]>();
  for (const r of rows) by.set(r.auction_id, [...(by.get(r.auction_id) ?? []), toView(r)]);
  return by;
}
