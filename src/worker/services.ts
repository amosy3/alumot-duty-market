import type {
  AdminAuction,
  AdminUser,
  Analytics,
  AutoBid,
  BidChange,
  ClosedAuctionView,
  CreateAuctionInput,
  Dashboard,
  DutyType,
  Exemption,
  LedgerRow,
  ListKind,
  Lists,
  Me,
  OpenAuctionView,
  PoolList,
  LegacyResult,
  PriceHistory,
  RegisterInput,
  Role,
  SeatView,
} from '../shared/types';
import { adminEmails, type Identity } from './auth';
import {
  all,
  BALANCE_SQL,
  BANKRUPTCY_REFRESH,
  DUTIES_SQL,
  first,
  fromCents,
  fromCentsOrNull,
  run,
  toCents,
  type UserRow,
} from './db';
import {
  GRANT_CENTS,
  MAX_SEATS,
  MIN_POOL,
  ableToWin,
  highOutliers,
  referencePriceCents,
  resolveClose,
  resolvePublish,
  standing,
  type PoolMember,
  type Rng,
  type SeatResult,
  type Transfer,
} from './engine';
import { HttpError, type Env } from './env';
import { handoversOf, myHandovers } from './handovers';
import { enqueueNotice, WHEN_LOCKED, WHEN_OPEN } from './notify';
import { loadPriceHistory } from './prices';
import { assertKeepsBranch, HAS_MY_PEOPLE, IN_MY_RESULTS, isAdmin, managesBranch, ownBranch, scopeParams } from './scope';

const STALE_LOCK_MS = 2 * 60 * 1000;
const MAX_BID = 100_000;

export const bad = (msg: string) => new HttpError(400, msg);
export const notFound = (msg = 'לא נמצא') => new HttpError(404, msg);
export const conflict = (msg: string) => new HttpError(409, msg);

// ---------------------------------------------------------------- users

export async function loadOrCreateUser(env: Env, ident: Identity, now: string): Promise<UserRow> {
  const db = env.DB;
  const isConfiguredAdmin = adminEmails(env).includes(ident.email);
  let user = await first<UserRow>(db, `SELECT * FROM users WHERE auth_uid = ?`, ident.uid);
  if (!user) {
    await run(
      db,
      `INSERT INTO users (auth_uid, email, full_name, role, status, created_at) VALUES (?, ?, ?, ?, 'new', ?)
       ON CONFLICT(auth_uid) DO NOTHING`,
      ident.uid,
      ident.email,
      ident.name ?? '',
      isConfiguredAdmin ? 'admin' : 'user',
      now,
    );
    user = await first<UserRow>(db, `SELECT * FROM users WHERE auth_uid = ?`, ident.uid);
    if (!user) throw new HttpError(500, 'יצירת המשתמש נכשלה');
    return user;
  }
  // Addresses listed in ADMIN_EMAILS are always admins: a way back in if the last admin was demoted.
  if (user.email !== ident.email || (isConfiguredAdmin && user.role !== 'admin')) {
    await run(
      db,
      `UPDATE users SET email = ?, role = CASE WHEN ? THEN 'admin' ELSE role END WHERE id = ?`,
      ident.email,
      isConfiguredAdmin ? 1 : 0,
      user.id,
    );
    user = { ...user, email: ident.email, role: isConfiguredAdmin ? 'admin' : user.role };
  }
  return user;
}

async function exemptionsOf(db: D1Database, userId: number): Promise<Exemption[]> {
  const rows = await all<{ duty_type_id: number; status: 'requested' | 'approved' }>(
    db,
    `SELECT duty_type_id, status FROM exemptions WHERE user_id = ? ORDER BY duty_type_id`,
    userId,
  );
  return rows.map((r) => ({ dutyTypeId: r.duty_type_id, status: r.status }));
}

export async function balanceCents(db: D1Database, userId: number): Promise<number> {
  const row = await first<{ b: number }>(db, `SELECT COALESCE(SUM(amount_cents), 0) AS b FROM ledger WHERE user_id = ?`, userId);
  return row?.b ?? 0;
}

export async function toMe(db: D1Database, u: UserRow): Promise<Me> {
  return {
    id: u.id,
    email: u.email,
    fullName: u.full_name,
    branch: u.branch,
    rank: u.rank,
    serviceStatus: u.service_status,
    role: u.role,
    status: u.status,
    balance: fromCents(await balanceCents(db, u.id)),
    bankruptSince: u.bankrupt_since,
    exemptions: await exemptionsOf(db, u.id),
    exemptionNote: u.exemption_note ?? '',
    notifyEmail: u.notify_email !== 0,
  };
}

export async function setNotifyEmail(db: D1Database, userId: number, on: unknown): Promise<void> {
  if (typeof on !== 'boolean') throw bad('ערך לא תקין');
  await run(db, `UPDATE users SET notify_email = ? WHERE id = ?`, on ? 1 : 0, userId);
}

// ---------------------------------------------------------------- lists

export async function getLists(db: D1Database): Promise<Lists> {
  const items = await all<{ id: number; kind: ListKind; value: string }>(
    db,
    `SELECT id, kind, value FROM lists ORDER BY sort, id`,
  );
  const types = await all<{ id: number; name: string; opening_price_cents: number | null; active: number }>(
    db,
    `SELECT id, name, opening_price_cents, active FROM duty_types ORDER BY sort, id`,
  );
  const pick = (k: ListKind) => items.filter((i) => i.kind === k).map(({ id, value }) => ({ id, value }));
  return {
    branches: pick('branch'),
    ranks: pick('rank'),
    statuses: pick('service_status'),
    dutyTypes: types.map(
      (t): DutyType => ({ id: t.id, name: t.name, openingPrice: fromCentsOrNull(t.opening_price_cents), active: t.active === 1 }),
    ),
  };
}

export function cleanText(value: unknown, field: string, max: number, required = true): string {
  const s = typeof value === 'string' ? value.trim() : '';
  if (required && !s) throw bad(`חסר: ${field}`);
  if (s.length > max) throw bad(`${field}: ארוך מדי`);
  return s;
}

function idList(value: unknown): number[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.map(Number).filter((n) => Number.isInteger(n) && n > 0))];
}

async function validateDetails(db: D1Database, input: { branch?: unknown; rank?: unknown; serviceStatus?: unknown }) {
  const lists = await getLists(db);
  const check = (value: unknown, options: { value: string }[], field: string) => {
    const s = cleanText(value, field, 80);
    if (!options.some((o) => o.value === s)) throw bad(`${field}: ערך לא ברשימה`);
    return s;
  };
  return {
    lists,
    branch: check(input.branch, lists.branches, 'ענף'),
    rank: check(input.rank, lists.ranks, 'דרגה'),
    serviceStatus: check(input.serviceStatus, lists.statuses, 'סטטוס שירות'),
  };
}

export async function register(db: D1Database, u: UserRow, input: RegisterInput, now: string): Promise<void> {
  if (u.status !== 'new' && u.status !== 'rejected') throw conflict('כבר נרשמת');
  const fullName = cleanText(input.fullName, 'שם מלא', 80);
  const { branch, rank, serviceStatus } = await validateDetails(db, input);
  // Free text: general exemptions are not always tied to one duty type. Staff mark the duty types on approval.
  const exemptionNote = cleanText(input.exemptionNote, 'פטורים', 500, false);
  const selfApprove = u.role === 'admin';

  const stmts = [
    db
      .prepare(
        `UPDATE users SET full_name = ?, branch = ?, rank = ?, service_status = ?, exemption_note = ?, status = ?, approved_at = ?
         WHERE id = ? AND status IN ('new', 'rejected')`,
      )
      .bind(fullName, branch, rank, serviceStatus, exemptionNote, selfApprove ? 'active' : 'pending', selfApprove ? now : null, u.id),
  ];
  if (selfApprove) {
    stmts.push(
      db
        .prepare(
          `INSERT INTO ledger (user_id, amount_cents, kind, note, created_at)
           SELECT ?1, ?2, 'grant', 'מענק נחיתה', ?3 WHERE NOT EXISTS (SELECT 1 FROM ledger WHERE user_id = ?1 AND kind = 'grant')`,
        )
        .bind(u.id, GRANT_CENTS, now),
    );
  }
  await db.batch(stmts);
}

// ---------------------------------------------------------------- auto bids

export async function getAutoBids(db: D1Database, userId: number): Promise<AutoBid[]> {
  const rows = await all<{ id: number; amount: number | null; enabled: number | null }>(
    db,
    `SELECT d.id, ab.amount, ab.enabled FROM duty_types d
     LEFT JOIN auto_bids ab ON ab.duty_type_id = d.id AND ab.user_id = ?
     WHERE d.active = 1 ORDER BY d.sort, d.id`,
    userId,
  );
  return rows.map((r) => ({ dutyTypeId: r.id, amount: r.amount, enabled: r.enabled === 1 }));
}

export async function saveAutoBids(db: D1Database, userId: number, input: AutoBid[]): Promise<void> {
  if (!Array.isArray(input)) throw bad('קלט לא תקין');
  const rows = input.map((b) => {
    const amount = b.amount === null || b.amount === undefined ? null : Number(b.amount);
    if (amount !== null && (!Number.isInteger(amount) || amount < 0 || amount > MAX_BID)) throw bad('סכום חייב להיות מספר שלם, 0 ומעלה');
    if (b.enabled && amount === null) throw bad('כדי להפעיל הגשה אוטומטית צריך סכום');
    return { d: Number(b.dutyTypeId), a: amount, e: b.enabled ? 1 : 0 };
  });
  await db.batch([
    db
      .prepare(
        `INSERT INTO auto_bids (user_id, duty_type_id, amount, enabled)
         SELECT ?1, json_extract(j.value, '$.d'), json_extract(j.value, '$.a'), json_extract(j.value, '$.e')
         FROM json_each(?2) AS j
         WHERE json_extract(j.value, '$.a') IS NOT NULL AND json_extract(j.value, '$.d') IN (SELECT id FROM duty_types)
         ON CONFLICT(user_id, duty_type_id) DO UPDATE SET amount = excluded.amount, enabled = excluded.enabled`,
      )
      .bind(userId, JSON.stringify(rows)),
    db
      .prepare(
        `DELETE FROM auto_bids WHERE user_id = ?1 AND duty_type_id IN
         (SELECT json_extract(j.value, '$.d') FROM json_each(?2) AS j WHERE json_extract(j.value, '$.a') IS NULL)`,
      )
      .bind(userId, JSON.stringify(rows)),
  ]);
}

// ---------------------------------------------------------------- dashboard

interface ClosedRow {
  id: string;
  title: string;
  description: string;
  duty_type_name: string;
  duty_start: string | null;
  duty_end: string | null;
  status: ClosedAuctionView['status'];
  method: ClosedAuctionView['method'];
  seats: number;
  closed_at: string | null;
  note: string | null;
  bid_count: number;
  my_seat?: number | null;
}

const CLOSED_COLS = `a.id, a.title, a.description, d.name AS duty_type_name, a.duty_start, a.duty_end, a.status,
    a.method, a.seats, a.closed_at, a.note, (SELECT COUNT(*) FROM bids b WHERE b.auction_id = a.id) AS bid_count`;
const CLOSED_FROM = `FROM auctions a JOIN duty_types d ON d.id = a.duty_type_id`;

/** The places filled in these auctions, seat 1 first, by auction. */
export async function seatsOf(db: D1Database, auctionIds: string[]): Promise<Map<string, SeatView[]>> {
  const rows = auctionIds.length
    ? await all<{
        auction_id: string;
        seat: number;
        method: SeatView['method'];
        winner_id: number;
        winner_name: string;
        holder_id: number;
        holder_name: string;
        price_cents: number;
      }>(
        db,
        `SELECT s.auction_id, s.seat, s.method, s.winner_id, w.full_name AS winner_name, COALESCE(s.assignee_id, s.winner_id) AS holder_id,
           COALESCE(h.full_name, w.full_name) AS holder_name, s.price_cents
         FROM auction_seats s JOIN users w ON w.id = s.winner_id LEFT JOIN users h ON h.id = s.assignee_id
         WHERE s.auction_id IN (SELECT value FROM json_each(?)) ORDER BY s.auction_id, s.seat`,
        JSON.stringify(auctionIds),
      )
    : [];
  const by = new Map<string, SeatView[]>();
  for (const r of rows)
    by.set(r.auction_id, [
      ...(by.get(r.auction_id) ?? []),
      {
        seat: r.seat,
        method: r.method,
        winnerId: r.winner_id,
        winnerName: r.winner_name,
        holderId: r.holder_id,
        holderName: r.holder_name,
        price: fromCents(r.price_cents),
      },
    ]);
  return by;
}

/** The result as tabs from before several winners read it: the given place, or else place 1. */
export function legacyResult(seats: SeatView[], seat: number | null = null): LegacyResult {
  const s = seats.find((x) => x.seat === seat) ?? seats[0];
  return s
    ? { winnerId: s.winnerId, winnerName: s.winnerName, holderId: s.holderId, holderName: s.holderName, price: s.price }
    : { winnerId: null, winnerName: null, holderId: null, holderName: null, price: null };
}

const toClosedView = (r: ClosedRow, seats: Map<string, SeatView[]>): ClosedAuctionView => ({
  ...legacyResult(seats.get(r.id) ?? [], r.my_seat ?? null),
  id: r.id,
  title: r.title,
  description: r.description,
  dutyTypeName: r.duty_type_name,
  dutyStart: r.duty_start,
  dutyEnd: r.duty_end,
  status: r.status,
  method: r.method,
  seatsWanted: r.seats,
  seats: seats.get(r.id) ?? [],
  mySeat: r.my_seat ?? null,
  bidCount: r.bid_count,
  closedAt: r.closed_at,
  note: r.note,
});

export async function dashboard(db: D1Database, u: UserRow, now: string): Promise<Dashboard> {
  const openRows = await all<{
    id: string;
    title: string;
    description: string;
    duty_type_id: number;
    duty_type_name: string;
    duty_start: string | null;
    duty_end: string | null;
    deadline: string;
    opening_cents: number | null;
    pool_size: number;
    no_win: number;
    forced: number;
    forced_count: number;
    seats: number;
  }>(
    db,
    `SELECT a.id, a.title, a.description, a.duty_type_id, d.name AS duty_type_name, a.duty_start, a.duty_end, a.deadline, a.seats,
       COALESCE(a.opening_price_cents, d.opening_price_cents) AS opening_cents,
       (SELECT COUNT(*) FROM auction_pool p2 WHERE p2.auction_id = a.id) AS pool_size, p.no_win, p.forced,
       (SELECT COUNT(*) FROM auction_pool p3 WHERE p3.auction_id = a.id AND p3.forced > 0) AS forced_count
     FROM auctions a
     JOIN auction_pool p ON p.auction_id = a.id AND p.user_id = ?
     JOIN duty_types d ON d.id = a.duty_type_id
     WHERE a.status IN ('open', 'closing')
     ORDER BY a.deadline`,
    u.id,
  );
  const bidRows = await all<{ auction_id: string; user_id: number; amount: number; source: 'manual' | 'auto'; updated_at: string }>(
    db,
    `SELECT b.auction_id, b.user_id, b.amount, b.source, b.updated_at FROM bids b
     JOIN auction_pool p ON p.auction_id = b.auction_id AND p.user_id = ?
     JOIN auctions a ON a.id = b.auction_id
     WHERE a.status IN ('open', 'closing')
       AND NOT EXISTS (SELECT 1 FROM auction_pool q WHERE q.auction_id = b.auction_id AND q.user_id = b.user_id AND (q.no_win = 1 OR q.forced > 0))`,
    u.id,
  );
  const changes = await all<{ auction_id: string; new_amount: number | null; reason: string; created_at: string; by_name: string }>(
    db,
    `SELECT bc.auction_id, bc.new_amount, bc.reason, bc.created_at, s.full_name AS by_name
     FROM bid_changes bc JOIN users s ON s.id = bc.created_by JOIN auctions a ON a.id = bc.auction_id
     WHERE bc.user_id = ? AND a.status IN ('open', 'closing') ORDER BY bc.id`,
    u.id,
  );
  const open: OpenAuctionView[] = openRows.map((a) => {
    const bids = bidRows.filter((b) => b.auction_id === a.id).map((b) => ({ userId: b.user_id, amount: b.amount, source: b.source }));
    // The bids compete for the places nobody took at publish.
    const s = standing(bids, u.id, Math.max(a.seats - a.forced_count, 0));
    const change = changes.filter((c) => c.auction_id === a.id).at(-1);
    const mine = bidRows.find((b) => b.auction_id === a.id && b.user_id === u.id);
    const staffChange =
      change && !(mine && mine.updated_at > change.created_at)
        ? { byName: change.by_name, reason: change.reason, at: change.created_at, newAmount: change.new_amount }
        : null;
    return {
      id: a.id,
      title: a.title,
      description: a.description,
      dutyTypeId: a.duty_type_id,
      dutyTypeName: a.duty_type_name,
      dutyStart: a.duty_start,
      dutyEnd: a.duty_end,
      deadline: a.deadline,
      openingPrice: fromCentsOrNull(a.opening_cents),
      poolSize: a.pool_size,
      bidCount: bids.length,
      seats: a.seats,
      forcedSeats: a.forced_count,
      preassigned: a.forced > 0,
      lowest: s.lowest,
      winning: s.winning,
      myBid: s.myBid,
      mySource: bids.find((b) => b.userId === u.id)?.source ?? null,
      leading: s.leading,
      tied: s.tied,
      canWin: a.no_win !== 1 && a.forced === 0,
      staffChange,
    };
  });

  const dayAgo = new Date(Date.parse(now) - 24 * 3600 * 1000).toISOString();
  const myDuties = await all<ClosedRow>(
    db,
    `SELECT ${CLOSED_COLS}, ms.seat AS my_seat ${CLOSED_FROM}
     JOIN auction_seats ms ON ms.auction_id = a.id AND COALESCE(ms.assignee_id, ms.winner_id) = ?
     WHERE a.status = 'closed' AND COALESCE(a.duty_end, a.duty_start, a.closed_at) >= ?
     ORDER BY COALESCE(a.duty_start, a.closed_at)`,
    u.id,
    dayAgo,
  );
  // Results of the person's branch, and of auctions they took part in; an admin sees every result.
  const recent = await all<ClosedRow>(
    db,
    `SELECT ${CLOSED_COLS} ${CLOSED_FROM}
     WHERE a.status IN ('closed', 'void', 'cancelled') AND (?1 OR ${IN_MY_RESULTS(2, 3)})
     ORDER BY COALESCE(a.closed_at, a.created_at) DESC LIMIT 30`,
    isAdmin(u) ? 1 : 0,
    u.id,
    u.branch,
  );
  const seats = await seatsOf(db, [...new Set([...myDuties, ...recent].map((r) => r.id))]);
  return {
    me: await toMe(db, u),
    open,
    myDuties: myDuties.map((r) => toClosedView(r, seats)),
    recent: recent.map((r) => toClosedView(r, seats)),
    handovers: await myHandovers(db, u, now),
    serverTime: now,
  };
}

export async function history(db: D1Database, userId: number): Promise<LedgerRow[]> {
  return ledgerRows(db, `WHERE l.user_id = ?`, [userId], 500);
}

async function ledgerRows(db: D1Database, where: string, params: unknown[], limit: number): Promise<LedgerRow[]> {
  const rows = await all<{
    id: number;
    user_id: number;
    user_name: string;
    amount_cents: number;
    kind: LedgerRow['kind'];
    auction_id: string | null;
    auction_title: string | null;
    note: string | null;
    created_by_name: string | null;
    created_at: string;
  }>(
    db,
    `SELECT l.id, l.user_id, u.full_name AS user_name, l.amount_cents, l.kind, l.auction_id, a.title AS auction_title,
       l.note, c.full_name AS created_by_name, l.created_at
     FROM ledger l JOIN users u ON u.id = l.user_id
     LEFT JOIN auctions a ON a.id = l.auction_id
     LEFT JOIN users c ON c.id = l.created_by
     ${where} ORDER BY l.id DESC LIMIT ${limit}`,
    ...params,
  );
  return rows.map((r) => ({
    id: r.id,
    userId: r.user_id,
    userName: r.user_name,
    amount: fromCents(r.amount_cents),
    kind: r.kind,
    auctionId: r.auction_id,
    auctionTitle: r.auction_title,
    note: r.note,
    createdByName: r.created_by_name,
    createdAt: r.created_at,
  }));
}

// ---------------------------------------------------------------- bidding

/** A bid can only go down, only before the deadline, only by someone in the pool. */
export async function placeBid(db: D1Database, u: UserRow, auctionId: string, amountInput: unknown, now: string): Promise<void> {
  const amount = Number(amountInput);
  if (!Number.isInteger(amount) || amount < 0 || amount > MAX_BID) throw bad('הצעה היא מספר שלם, 0 ומעלה');
  const [placed] = await db.batch([
    db
      .prepare(
        `INSERT INTO bids (auction_id, user_id, amount, source, updated_at)
         SELECT ?1, ?2, ?3, 'manual', ?4
         WHERE EXISTS (SELECT 1 FROM auctions WHERE id = ?1 AND status = 'open' AND deadline > ?4
             AND (opening_price_cents IS NULL OR ?3 * 100 <= opening_price_cents))
           AND EXISTS (SELECT 1 FROM auction_pool WHERE auction_id = ?1 AND user_id = ?2 AND no_win = 0 AND forced = 0)
         ON CONFLICT(auction_id, user_id) DO UPDATE SET amount = excluded.amount, source = 'manual', updated_at = excluded.updated_at
         WHERE excluded.amount < bids.amount`,
      )
      .bind(auctionId, u.id, amount, now),
    // Written only if the bid above took: the row then holds exactly this bid, at this moment.
    db
      .prepare(
        `INSERT INTO bid_events (auction_id, user_id, amount, source, created_at)
         SELECT ?1, ?2, ?3, 'manual', ?4
         WHERE EXISTS (SELECT 1 FROM bids WHERE auction_id = ?1 AND user_id = ?2 AND amount = ?3 AND source = 'manual' AND updated_at = ?4)`,
      )
      .bind(auctionId, u.id, amount, now),
  ]);
  if ((placed.meta?.changes ?? 0) === 1) return;
  const a = await first<{ status: string; deadline: string; opening_price_cents: number | null }>(
    db,
    `SELECT status, deadline, opening_price_cents FROM auctions WHERE id = ?`,
    auctionId,
  );
  if (!a) throw notFound('המכרז לא נמצא');
  if (a.status !== 'open' || a.deadline <= now) throw conflict('המכרז כבר נסגר');
  if (a.opening_price_cents !== null && amount * 100 > a.opening_price_cents)
    throw bad(`מחיר הפתיחה הוא הסכום המקסימלי: אפשר להציע עד ${fromCents(a.opening_price_cents)} שיבולים`);
  const inPool = await first<{ no_win: number; forced: number }>(
    db,
    `SELECT no_win, forced FROM auction_pool WHERE auction_id = ? AND user_id = ?`,
    auctionId,
    u.id,
  );
  if (!inPool) throw new HttpError(403, 'אתה לא בפוטנציאל של המכרז הזה');
  if (inPool.no_win === 1) throw new HttpError(403, 'אחראי התורנויות סימן שאתה לא יכול לזכות במכרז הזה, ולכן אי אפשר להציע בו');
  if (inPool.forced > 0) throw new HttpError(403, 'כבר שובצת לאחד המקומות בתורנות הזו, כי היית בפשיטת רגל, ולכן אין צורך להציע');
  throw conflict('אפשר רק להוריד הצעה: הסכום חייב להיות נמוך מההצעה הקודמת שלך');
}

// ---------------------------------------------------------------- price over time

/**
 * The lowest bid over an auction's time. Everyone sees it once the auction is over (they could watch the lowest bid
 * while it ran); while it runs, only staff. It names no one.
 */
export async function priceHistory(db: D1Database, viewer: UserRow, auctionId: string): Promise<PriceHistory> {
  const r = await loadPriceHistory(db, auctionId);
  if (!r || !(await canSeeAuction(db, viewer, auctionId))) throw notFound('המכרז לא נמצא');
  if (r.running && viewer.role === 'user') throw new HttpError(403, 'הגרף מתפרסם כשהמכרז נסגר');
  return r.history;
}

/**
 * An admin sees every auction. Anyone sees those of their branch and those they took part in; a duty officer also sees
 * any auction with people of their branch in it (to read).
 */
async function canSeeAuction(db: D1Database, viewer: UserRow, auctionId: string): Promise<boolean> {
  if (isAdmin(viewer)) return true;
  const row = await first<{ ok: number }>(
    db,
    `SELECT 1 AS ok FROM auctions a WHERE a.id = ?1 AND (${IN_MY_RESULTS(2, 3)} OR (?4 AND ${HAS_MY_PEOPLE(3)}))`,
    auctionId,
    viewer.id,
    ownBranch(viewer),
    viewer.role === 'officer' ? 1 : 0,
  );
  return row !== null;
}

// ---------------------------------------------------------------- bids: staff corrections

/**
 * Staff change or remove someone's bid in an open auction: a mistake, at their request. Any amount up to the opening
 * price, raising included, which bidders cannot do themselves. Every change is kept, with who made it and why.
 * amount null removes the bid: the person is back to not having bid, and may bid again, any amount up to the cap.
 */
export async function staffSetBid(
  db: D1Database,
  actor: UserRow,
  auctionId: string,
  userId: number,
  input: { amount?: unknown; reason?: unknown },
  now: string,
): Promise<void> {
  const reason = cleanText(input.reason, 'סיבה', 300);
  const amount = input.amount === null ? null : Number(input.amount);
  if (amount !== null && (!Number.isInteger(amount) || amount < 0 || amount > MAX_BID)) throw bad('הצעה היא מספר שלם, 0 ומעלה');
  const a = await first<{ status: string; deadline: string; opening_price_cents: number | null }>(
    db,
    `SELECT status, deadline, opening_price_cents FROM auctions WHERE id = ?`,
    auctionId,
  );
  if (!a) throw notFound('המכרז לא נמצא');
  if (a.status !== 'open' || a.deadline <= now) throw conflict('המכרז כבר נסגר, ואי אפשר לשנות בו הצעות');
  if (amount !== null && a.opening_price_cents !== null && amount * 100 > a.opening_price_cents)
    throw bad(`מחיר הפתיחה הוא הסכום המקסימלי: אפשר עד ${fromCents(a.opening_price_cents)} שיבולים`);
  const bid = await first<{ amount: number; source: 'manual' | 'auto' }>(
    db,
    `SELECT amount, source FROM bids WHERE auction_id = ? AND user_id = ?`,
    auctionId,
    userId,
  );
  if (!bid) throw conflict('אין לו הצעה במכרז הזה');
  if (amount === bid.amount) throw bad('זה כבר הסכום של ההצעה');
  if (amount !== null) {
    const flags = await first<{ no_win: number; forced: number }>(
      db,
      `SELECT no_win, forced FROM auction_pool WHERE auction_id = ? AND user_id = ?`,
      auctionId,
      userId,
    );
    if (flags?.no_win === 1) throw bad('הוא מסומן כמי שלא יכול לזכות במכרז הזה, ולכן אין לו הצעה');
    if ((flags?.forced ?? 0) > 0) throw bad('הוא כבר שובץ לאחד המקומות, ולכן אין לו הצעה');
  }

  // Both statements test the same state in one transaction, so both apply or neither does: not if the auction
  // started closing, or the bid changed, since it was read.
  const open = `EXISTS (SELECT 1 FROM auctions WHERE id = ?1 AND status = 'open' AND deadline > ?3)`;
  const results = await db.batch([
    db
      .prepare(
        `INSERT INTO bid_changes (auction_id, user_id, old_amount, old_source, new_amount, reason, created_by, created_at)
         SELECT ?1, ?2, ?4, ?5, ?6, ?7, ?8, ?3
         WHERE ${open} AND EXISTS (SELECT 1 FROM bids WHERE auction_id = ?1 AND user_id = ?2 AND amount = ?4 AND source = ?5)`,
      )
      .bind(auctionId, userId, now, bid.amount, bid.source, amount, reason, actor.id),
    db
      .prepare(
        `INSERT INTO bid_events (auction_id, user_id, amount, source, created_at)
         SELECT ?1, ?2, ?6, 'staff', ?3
         WHERE ${open} AND EXISTS (SELECT 1 FROM bids WHERE auction_id = ?1 AND user_id = ?2 AND amount = ?4 AND source = ?5)`,
      )
      .bind(auctionId, userId, now, bid.amount, bid.source, amount),
    amount === null
      ? db
          .prepare(`DELETE FROM bids WHERE auction_id = ?1 AND user_id = ?2 AND amount = ?4 AND source = ?5 AND ${open}`)
          .bind(auctionId, userId, now, bid.amount, bid.source)
      : db
          .prepare(
            `UPDATE bids SET amount = ?6, source = 'manual', updated_at = ?3
             WHERE auction_id = ?1 AND user_id = ?2 AND amount = ?4 AND source = ?5 AND ${open}`,
          )
          .bind(auctionId, userId, now, bid.amount, bid.source, amount),
  ]);
  if ((results[2].meta?.changes ?? 0) !== 1) throw conflict('המכרז או ההצעה השתנו בינתיים. כדאי לרענן ולנסות שוב.');
}

// ---------------------------------------------------------------- auctions: shared pieces

interface MemberRow {
  id: number;
  full_name: string;
  branch: string | null;
  rank: string | null;
  service_status: string | null;
  bankrupt_since: string | null;
  balance_cents: number;
  duties: number;
  /** In a pool: 1 when staff marked them unable to win it. */
  no_win?: number;
  /** In a pool: their order when they took a place at publish (bankrupt); 0 = no place yet. */
  forced?: number;
}

async function activeMembers(db: D1Database): Promise<MemberRow[]> {
  return all<MemberRow>(
    db,
    `SELECT u.id, u.full_name, u.branch, u.rank, u.service_status, u.bankrupt_since,
       ${BALANCE_SQL} AS balance_cents, ${DUTIES_SQL} AS duties
     FROM users u WHERE u.status = 'active' ORDER BY u.full_name`,
  );
}

async function poolOf(db: D1Database, auctionId: string): Promise<MemberRow[]> {
  return all<MemberRow>(
    db,
    `SELECT u.id, u.full_name, u.branch, u.rank, u.service_status, u.bankrupt_since,
       ${BALANCE_SQL} AS balance_cents, ${DUTIES_SQL} AS duties, p.no_win, p.forced
     FROM auction_pool p JOIN users u ON u.id = p.user_id
     WHERE p.auction_id = ? AND u.status = 'active'`,
    auctionId,
  );
}

const toPoolMember = (m: MemberRow): PoolMember => ({
  userId: m.id,
  balanceCents: m.balance_cents,
  dutiesCount: m.duties,
  bankruptSince: m.bankrupt_since,
  canWin: m.no_win !== 1,
  forcedRank: m.forced || null,
});

async function approvedExemptUserIds(db: D1Database, dutyTypeId: number): Promise<Set<number>> {
  const rows = await all<{ user_id: number }>(
    db,
    `SELECT user_id FROM exemptions WHERE duty_type_id = ? AND status = 'approved'`,
    dutyTypeId,
  );
  return new Set(rows.map((r) => r.user_id));
}

/** The price with no bids (lottery, forced): from recent auctions of the type, and never above this auction's opening price. */
async function refPrice(db: D1Database, dutyTypeId: number, openingCents: number | null): Promise<number> {
  // One price per auction (every performer gets the same), and only from auctions the bids alone decided: with a
  // place drawn, the price may be the reference price itself.
  const rows = await all<{ price_cents: number }>(
    db,
    `SELECT MAX(s.price_cents) AS price_cents FROM auction_seats s JOIN auctions a ON a.id = s.auction_id
     WHERE a.duty_type_id = ? AND a.status = 'closed' AND s.method = 'auction'
       AND NOT EXISTS (SELECT 1 FROM auction_seats l WHERE l.auction_id = a.id AND l.method = 'lottery')
     GROUP BY a.id ORDER BY MAX(a.closed_at) DESC LIMIT 3`,
    dutyTypeId,
  );
  const ref = referencePriceCents(
    rows.map((r) => r.price_cents),
    openingCents ?? 0,
  );
  return openingCents === null ? ref : Math.min(ref, openingCents);
}

const transfersJson = (t: Transfer[]) => JSON.stringify(t.map((x) => ({ u: x.userId, a: x.amountCents, k: x.kind })));
const seatsJson = (seats: SeatResult[]) => JSON.stringify(seats.map((x) => ({ u: x.userId, p: x.priceCents, m: x.method })));

/** The places filled, seat 1 first, from seatsJson. ?1 auction, ?2 the seats. */
const SEATS_FROM_JSON = `INSERT INTO auction_seats (auction_id, seat, method, winner_id, price_cents)
  SELECT ?1, j.key + 1, json_extract(j.value, '$.m'), json_extract(j.value, '$.u'), json_extract(j.value, '$.p')
  FROM json_each(?2) AS j`;

/** How many winners: a whole number from 1 to MAX_SEATS; left out = 1. */
function seatCount(value: unknown): number {
  if (value === undefined || value === null || value === '') return 1;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > MAX_SEATS) throw bad(`מספר הזוכים: מספר שלם בין 1 ל-${MAX_SEATS}`);
  return n;
}

/** Enough people for `seats` winners, and someone to pay them. */
const poolTooSmall = (seats: number, size: number) => size < Math.max(MIN_POOL, seats + 1);
const POOL_TOO_SMALL = (seats: number, verb: 'להיות' | 'להישאר') =>
  seats === 1 ? `בפוטנציאל צריכים ${verb} לפחות שני אנשים` : `בפוטנציאל צריכים ${verb} לפחות ${seats + 1} אנשים: ${seats} זוכים, ומי שמשלם להם`;
const TOO_FEW_ABLE = (seats: number, verb: 'להיות' | 'להישאר') =>
  seats === 1 ? `בפוטנציאל צריך ${verb} לפחות מי שיכול לזכות` : `בפוטנציאל צריכים ${verb} לפחות ${seats} שיכולים לזכות`;

const LEDGER_FROM_JSON = `INSERT INTO ledger (user_id, amount_cents, kind, auction_id, note, created_by, created_at)
  SELECT json_extract(j.value, '$.u'), json_extract(j.value, '$.a'), json_extract(j.value, '$.k'), ?1, ?2, ?3, ?4
  FROM json_each(?5) AS j`;

// ---------------------------------------------------------------- auctions: create

function parseDate(value: unknown, field: string, required: boolean): string | null {
  if (value === null || value === undefined || value === '') {
    if (required) throw bad(`חסר: ${field}`);
    return null;
  }
  const t = Date.parse(String(value));
  if (Number.isNaN(t)) throw bad(`${field}: תאריך לא תקין`);
  return new Date(t).toISOString();
}

/**
 * The branch a new auction belongs to. A duty officer opens auctions in their own branch only. An admin picks a branch,
 * or the whole organization (null), which is also what an admin gets when leaving it out.
 */
async function auctionBranch(db: D1Database, actor: UserRow, input: unknown): Promise<string | null> {
  if (!isAdmin(actor)) {
    const mine = ownBranch(actor);
    if (!mine) throw new HttpError(403, 'לא רשום לך ענף, ולכן אי אפשר לפתוח מכרז. מנהל יכול לעדכן את הענף שלך.');
    if (input === null) throw new HttpError(403, 'רק מנהל יכול לפתוח מכרז של כלל הארגון');
    if (input !== undefined && input !== '' && input !== mine) throw new HttpError(403, 'אפשר לפתוח מכרז רק בענף שלך');
    return mine;
  }
  if (input === undefined || input === null || input === '') return null;
  const branch = cleanText(input, 'ענף', 80);
  // A branch taken off the list still counts while people belong to it.
  const known =
    (await getLists(db)).branches.some((b) => b.value === branch) ||
    (await first(db, `SELECT 1 FROM users WHERE status = 'active' AND branch = ?`, branch)) !== null;
  if (!known) throw bad('ענף: ערך לא ברשימה');
  return branch;
}

/** An auction of a branch is for people of that branch; people of several branches go in an auction of the whole organization. */
function assertPoolInBranch(actor: UserRow, branch: string | null, people: { full_name: string; branch: string | null }[]): void {
  if (branch === null) return;
  const outside = people.filter((m) => m.branch !== branch).map((m) => m.full_name);
  if (!outside.length) return;
  if (!isAdmin(actor)) throw new HttpError(403, `אפשר לצרף רק אנשים מהענף שלך. לא מהענף: ${outside.join(', ')}`);
  throw bad(`במכרז של ענף ${branch} אפשר לצרף רק אנשים מהענף. לא מהענף: ${outside.join(', ')}. מכרז לכמה ענפים פותחים לכלל הארגון.`);
}

/**
 * Publishing approves the pool. If someone in it is bankrupt, there is no auction: the bankrupt take the places at
 * once, longest bankrupt first, and any place left is drawn among the rest (forced allocation).
 * Otherwise the auction opens and enabled auto-bids enter immediately as regular bids.
 */
export async function createAuction(
  db: D1Database,
  actor: UserRow,
  input: CreateAuctionInput,
  now: string,
  rng: Rng,
): Promise<{ id: string; forced: boolean }> {
  const title = cleanText(input.title, 'כותרת', 120);
  const description = cleanText(input.description, 'תיאור', 2000, false);
  const deadline = parseDate(input.deadline, 'מועד אחרון', true) as string;
  const dutyStart = parseDate(input.dutyStart, 'מועד ביצוע', false);
  const dutyEnd = parseDate(input.dutyEnd, 'סיום ביצוע', false);
  if (deadline <= now) throw bad('המועד האחרון חייב להיות בעתיד');
  if (dutyStart && dutyEnd && dutyEnd < dutyStart) throw bad('סיום הביצוע לפני ההתחלה');

  const type = await first<{ id: number; opening_price_cents: number | null; active: number }>(
    db,
    `SELECT id, opening_price_cents, active FROM duty_types WHERE id = ?`,
    Number(input.dutyTypeId),
  );
  if (!type || type.active !== 1) throw bad('סוג התורנות לא קיים');
  // The type's price is the default; staff may set another one for this auction only.
  const openingCents = priceCents(input.openingPrice) ?? type.opening_price_cents;
  if (openingCents === null) throw bad('צריך לקבוע מחיר פתיחה למכרז');

  const seats = seatCount(input.seats);
  const poolIds = idList(input.poolUserIds);
  if (poolTooSmall(seats, poolIds.length)) throw bad(POOL_TOO_SMALL(seats, 'להיות'));
  const members = new Map((await activeMembers(db)).map((m) => [m.id, m]));
  const missing = poolIds.filter((id) => !members.has(id));
  if (missing.length) throw bad('בפוטנציאל יש מי שאינו משתמש פעיל');
  const branch = await auctionBranch(db, actor, input.branch);
  assertPoolInBranch(actor, branch, poolIds.map((id) => members.get(id)!));
  const exempt = await approvedExemptUserIds(db, type.id);
  const exemptIds = poolIds.filter((id) => exempt.has(id));
  // Exemptions are not always total: staff may include someone exempt, but only after seeing the warning.
  if (exemptIds.length && input.allowExempt !== true)
    throw conflict(`פטורים מסוג התורנות הזה: ${exemptIds.map((id) => members.get(id)!.full_name).join(', ')}. כדי לכלול אותם צריך לאשר.`);

  // Marked unable to win: in the pool and paying, but no bid, draw or forced assignment.
  const noWinIds = idList(input.noWinUserIds).filter((id) => poolIds.includes(id));
  if (poolIds.length - noWinIds.length < seats) throw bad(TOO_FEW_ABLE(seats, 'להיות'));
  const pool = poolIds.map((id) => ({ ...toPoolMember(members.get(id)!), canWin: !noWinIds.includes(id) }));
  const ref = await refPrice(db, type.id, openingCents);
  const pub = resolvePublish(pool, ref, rng, seats);
  const forced = pub.outcome;
  const id = crypto.randomUUID();
  const poolJson = JSON.stringify(poolIds);
  const noWinJson = JSON.stringify(noWinIds);
  // Bankrupt members who take a place now, in order: [user, order] pairs. They do not bid.
  const preJson = JSON.stringify(pub.forced.map((u, i) => [u, i + 1]));

  const insertAuction = db
    .prepare(
      `INSERT INTO auctions (id, duty_type_id, title, description, duty_start, duty_end, deadline, status, method, seats,
         created_by, created_at, closed_at, opening_price_cents, branch)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)`,
    )
    .bind(
      id,
      type.id,
      title,
      description,
      dutyStart,
      dutyEnd,
      deadline,
      forced ? 'closed' : 'open',
      forced ? 'forced' : null,
      seats,
      actor.id,
      now,
      forced ? now : null,
      openingCents,
      branch,
    );
  const insertPool = db
    .prepare(
      `INSERT INTO auction_pool (auction_id, user_id, exempt_ok, no_win, no_win_by, no_win_at, forced)
       SELECT ?1, value, CASE WHEN value IN (SELECT value FROM json_each(?3)) THEN 1 ELSE 0 END,
         CASE WHEN value IN (SELECT value FROM json_each(?4)) THEN 1 ELSE 0 END,
         CASE WHEN value IN (SELECT value FROM json_each(?4)) THEN ?5 END,
         CASE WHEN value IN (SELECT value FROM json_each(?4)) THEN ?6 END,
         COALESCE((SELECT json_extract(f.value, '$[1]') FROM json_each(?7) f WHERE json_extract(f.value, '$[0]') = j.value), 0)
       FROM json_each(?2) j`,
    )
    .bind(id, poolJson, JSON.stringify(exemptIds), noWinJson, actor.id, now, preJson);

  if (forced) {
    await db.batch([
      insertAuction,
      insertPool,
      db.prepare(SEATS_FROM_JSON).bind(id, seatsJson(forced.seats)),
      db.prepare(LEDGER_FROM_JSON).bind(id, null, actor.id, now, transfersJson(forced.transfers)),
      db.prepare(BANKRUPTCY_REFRESH).bind(now),
      enqueueNotice(db, 'closed', id, now),
    ]);
  } else {
    await db.batch([
      insertAuction,
      insertPool,
      enqueueNotice(db, 'open', id, now),
      db
        .prepare(
          // An automatic bid above the opening price is not placed, nor one of someone marked unable to win, nor of
          // someone who took a place at publish.
          `INSERT OR IGNORE INTO bids (auction_id, user_id, amount, source, updated_at)
           SELECT ?1, ab.user_id, ab.amount, 'auto', ?2 FROM auto_bids ab
           WHERE ab.duty_type_id = ?3 AND ab.enabled = 1 AND ab.user_id IN (SELECT value FROM json_each(?4))
             AND ab.user_id NOT IN (SELECT value FROM json_each(?6)) AND ab.user_id NOT IN (SELECT value FROM json_each(?7))
             AND ab.amount * 100 <= ?5`,
        )
        .bind(id, now, type.id, poolJson, openingCents, noWinJson, JSON.stringify(pub.forced)),
      db
        .prepare(`INSERT INTO bid_events (auction_id, user_id, amount, source, created_at) SELECT auction_id, user_id, amount, source, updated_at FROM bids WHERE auction_id = ?`)
        .bind(id),
    ]);
  }
  return { id, forced: forced !== null };
}

// ---------------------------------------------------------------- auctions: change

/** Pool edits after publishing: removed people lose their bid, added people can bid. No forced allocation. */
export async function editPool(
  db: D1Database,
  actor: UserRow,
  auctionId: string,
  addInput: unknown,
  removeInput: unknown,
  now: string,
  allowExempt = false,
) {
  const a = await first<{ status: string; duty_type_id: number; opening_price_cents: number | null; seats: number; branch: string | null }>(
    db,
    `SELECT status, duty_type_id, opening_price_cents, seats, branch FROM auctions WHERE id = ?`,
    auctionId,
  );
  if (!a) throw notFound('המכרז לא נמצא');
  if (a.status !== 'open') throw conflict('אפשר לערוך פוטנציאל רק במכרז פתוח');
  const rows = await all<{ user_id: number; no_win: number }>(db, `SELECT user_id, no_win FROM auction_pool WHERE auction_id = ?`, auctionId);
  const current = new Set(rows.map((r) => r.user_id));
  const members = new Map((await activeMembers(db)).map((m) => [m.id, m]));
  const exempt = await approvedExemptUserIds(db, a.duty_type_id);
  const add = idList(addInput).filter((id) => !current.has(id));
  const remove = idList(removeInput).filter((id) => current.has(id));
  for (const id of add) if (!members.has(id)) throw bad('אפשר להוסיף רק משתמשים פעילים');
  assertPoolInBranch(actor, a.branch, add.map((id) => members.get(id)!));
  const exemptIds = add.filter((id) => exempt.has(id));
  if (exemptIds.length && !allowExempt)
    throw conflict(`פטורים מסוג התורנות הזה: ${exemptIds.map((id) => members.get(id)!.full_name).join(', ')}. כדי להוסיף אותם צריך לאשר.`);
  if (poolTooSmall(a.seats, current.size - remove.length + add.length)) throw bad(POOL_TOO_SMALL(a.seats, 'להישאר'));
  if (rows.filter((r) => r.no_win === 0 && !remove.includes(r.user_id)).length + add.length < a.seats) throw bad(TOO_FEW_ABLE(a.seats, 'להישאר'));
  const guard = `EXISTS (SELECT 1 FROM auctions WHERE id = ?1 AND status = 'open')`;
  await db.batch([
    db
      .prepare(
        `INSERT INTO bid_events (auction_id, user_id, amount, source, created_at)
         SELECT auction_id, user_id, NULL, 'removed', ?3 FROM bids WHERE auction_id = ?1 AND user_id IN (SELECT value FROM json_each(?2)) AND ${guard}`,
      )
      .bind(auctionId, JSON.stringify(remove), now),
    db.prepare(`DELETE FROM bids WHERE auction_id = ?1 AND user_id IN (SELECT value FROM json_each(?2)) AND ${guard}`).bind(auctionId, JSON.stringify(remove)),
    db.prepare(`DELETE FROM auction_pool WHERE auction_id = ?1 AND user_id IN (SELECT value FROM json_each(?2)) AND ${guard}`).bind(auctionId, JSON.stringify(remove)),
    db
      .prepare(
        `INSERT OR IGNORE INTO auction_pool (auction_id, user_id, exempt_ok)
         SELECT ?1, value, CASE WHEN value IN (SELECT value FROM json_each(?3)) THEN 1 ELSE 0 END FROM json_each(?2) WHERE ${guard}`,
      )
      .bind(auctionId, JSON.stringify(add), JSON.stringify(exemptIds)),
    db
      .prepare(
        `INSERT OR IGNORE INTO bids (auction_id, user_id, amount, source, updated_at)
         SELECT ?1, ab.user_id, ab.amount, 'auto', ?3 FROM auto_bids ab
         WHERE ab.duty_type_id = ?4 AND ab.enabled = 1 AND ab.user_id IN (SELECT value FROM json_each(?2)) AND ${guard}
           AND (?5 IS NULL OR ab.amount * 100 <= ?5)`,
      )
      .bind(auctionId, JSON.stringify(add), now, a.duty_type_id, a.opening_price_cents),
    db
      .prepare(
        `INSERT INTO bid_events (auction_id, user_id, amount, source, created_at)
         SELECT auction_id, user_id, amount, 'auto', updated_at FROM bids
         WHERE auction_id = ?1 AND user_id IN (SELECT value FROM json_each(?2)) AND source = 'auto' AND updated_at = ?3`,
      )
      .bind(auctionId, JSON.stringify(add), now),
    ...(add.length ? [enqueueNotice(db, 'added', auctionId, now, WHEN_OPEN, [], add)] : []),
  ]);
}

/** What the bidder sees as the reason when their bid goes because staff marked them unable to win. */
export const NO_WIN_REASON = 'סומנת כמי שלא יכול לזכות במכרז הזה';

/**
 * Staff mark someone in an open auction's pool as unable to win it (a personal constraint, a deadline at work), or clear
 * the mark. Marked, they stay in the pool and pay their share when it closes, but they cannot bid, are never drawn, and
 * cannot take the duty over later; a bid of theirs is removed, and the removal is kept with the other staff changes.
 * The note is for staff only. Cleared, they may bid again, and their enabled automatic bid for the type goes in.
 */
export async function setNoWin(
  db: D1Database,
  actor: UserRow,
  auctionId: string,
  userId: number,
  input: { noWin?: unknown; note?: unknown },
  now: string,
): Promise<void> {
  if (typeof input.noWin !== 'boolean') throw bad('חסר: האם לסמן');
  const noWin = input.noWin;
  const note = noWin ? cleanText(input.note, 'סיבה', 300, false) || null : null;
  const a = await first<{ status: string; deadline: string; duty_type_id: number; opening_price_cents: number | null; seats: number }>(
    db,
    `SELECT status, deadline, duty_type_id, opening_price_cents, seats FROM auctions WHERE id = ?`,
    auctionId,
  );
  if (!a) throw notFound('המכרז לא נמצא');
  if (a.status !== 'open' || a.deadline <= now) throw conflict('אפשר לסמן רק במכרז פתוח');
  const rows = await all<{ user_id: number; no_win: number }>(db, `SELECT user_id, no_win FROM auction_pool WHERE auction_id = ?`, auctionId);
  const row = rows.find((r) => r.user_id === userId);
  if (!row) throw bad('הוא לא בפוטנציאל של המכרז הזה');
  if ((row.no_win === 1) === noWin) throw conflict(noWin ? 'הוא כבר מסומן כמי שלא יכול לזכות' : 'הוא לא מסומן');
  if (noWin && rows.filter((r) => r.no_win === 0 && r.user_id !== userId).length < a.seats) throw bad(TOO_FEW_ABLE(a.seats, 'להישאר'));

  // Every statement tests that the auction is still open, in one transaction: all apply, or none.
  const open = `EXISTS (SELECT 1 FROM auctions WHERE id = ?1 AND status = 'open' AND deadline > ?3)`;
  const results = noWin
    ? await db.batch([
        db
          // Unable to win outranks a place taken at publish: that place goes back to the auction.
          .prepare(
            `UPDATE auction_pool SET no_win = 1, no_win_note = ?4, no_win_by = ?5, no_win_at = ?3, forced = 0
             WHERE auction_id = ?1 AND user_id = ?2 AND no_win = 0 AND ${open}`,
          )
          .bind(auctionId, userId, now, note, actor.id),
        db
          .prepare(
            `INSERT INTO bid_changes (auction_id, user_id, old_amount, old_source, new_amount, reason, created_by, created_at)
             SELECT auction_id, user_id, amount, source, NULL, ?4, ?5, ?3 FROM bids WHERE auction_id = ?1 AND user_id = ?2 AND ${open}`,
          )
          .bind(auctionId, userId, now, NO_WIN_REASON, actor.id),
        db
          .prepare(
            `INSERT INTO bid_events (auction_id, user_id, amount, source, created_at)
             SELECT auction_id, user_id, NULL, 'removed', ?3 FROM bids WHERE auction_id = ?1 AND user_id = ?2 AND ${open}`,
          )
          .bind(auctionId, userId, now),
        db.prepare(`DELETE FROM bids WHERE auction_id = ?1 AND user_id = ?2 AND ${open}`).bind(auctionId, userId, now),
      ])
    : await db.batch([
        db
          .prepare(
            `UPDATE auction_pool SET no_win = 0, no_win_note = NULL, no_win_by = NULL, no_win_at = NULL
             WHERE auction_id = ?1 AND user_id = ?2 AND no_win = 1 AND ${open}`,
          )
          .bind(auctionId, userId, now),
        db
          .prepare(
            `INSERT OR IGNORE INTO bids (auction_id, user_id, amount, source, updated_at)
             SELECT ?1, ab.user_id, ab.amount, 'auto', ?3 FROM auto_bids ab
             WHERE ab.duty_type_id = ?4 AND ab.enabled = 1 AND ab.user_id = ?2 AND (?5 IS NULL OR ab.amount * 100 <= ?5) AND ${open}
               AND EXISTS (SELECT 1 FROM auction_pool WHERE auction_id = ?1 AND user_id = ?2 AND no_win = 0)`,
          )
          .bind(auctionId, userId, now, a.duty_type_id, a.opening_price_cents),
        db
          .prepare(
            `INSERT INTO bid_events (auction_id, user_id, amount, source, created_at)
             SELECT auction_id, user_id, amount, 'auto', updated_at FROM bids
             WHERE auction_id = ?1 AND user_id = ?2 AND source = 'auto' AND updated_at = ?3`,
          )
          .bind(auctionId, userId, now),
      ]);
  if ((results[0].meta?.changes ?? 0) !== 1) throw conflict('המכרז או הפוטנציאל השתנו בינתיים. כדאי לרענן ולנסות שוב.');
}

export async function cancelAuction(db: D1Database, auctionId: string, now: string): Promise<void> {
  const [, update] = await db.batch([
    enqueueNotice(db, 'cancelled', auctionId, now, WHEN_OPEN),
    db.prepare(`UPDATE auctions SET status = 'cancelled', closed_at = ?, note = 'בוטל' WHERE id = ? AND status = 'open'`).bind(now, auctionId),
  ]);
  if (update.meta.changes !== 1) throw conflict('אפשר לבטל רק מכרז פתוח');
}

/**
 * Closes one auction. `early` lets staff close before the deadline, but only once everyone in the pool has bid.
 * The lock token makes sure that only one closer ever pays out.
 */
export async function closeAuction(
  db: D1Database,
  auctionId: string,
  now: string,
  rng: Rng,
  opts: { early: boolean; actorId: number | null },
): Promise<'closed' | 'cancelled' | 'skipped'> {
  if (opts.early) {
    const missing = await first<{ n: number }>(
      db,
      `SELECT COUNT(*) AS n FROM auction_pool p
       WHERE p.auction_id = ? AND p.no_win = 0 AND p.forced = 0
         AND NOT EXISTS (SELECT 1 FROM bids b WHERE b.auction_id = p.auction_id AND b.user_id = p.user_id)`,
      auctionId,
    );
    if ((missing?.n ?? 0) > 0) throw conflict('אפשר לסגור מוקדם רק אחרי שכל מי שיכול לזכות הגיש הצעה');
  }
  const token = crypto.randomUUID();
  const claimed = opts.early
    ? await run(db, `UPDATE auctions SET status = 'closing', lock = ?, locked_at = ? WHERE id = ? AND status = 'open'`, token, now, auctionId)
    : await run(
        db,
        `UPDATE auctions SET status = 'closing', lock = ?, locked_at = ? WHERE id = ? AND status = 'open' AND deadline <= ?`,
        token,
        now,
        auctionId,
        now,
      );
  if (claimed !== 1) {
    if (opts.early) throw conflict('המכרז כבר לא פתוח');
    return 'skipped';
  }

  const a = await first<{ duty_type_id: number; opening_price_cents: number | null; seats: number }>(
    db,
    `SELECT a.duty_type_id, a.seats, COALESCE(a.opening_price_cents, d.opening_price_cents) AS opening_price_cents
     FROM auctions a JOIN duty_types d ON d.id = a.duty_type_id WHERE a.id = ?`,
    auctionId,
  );
  const cap = (amount: number) => (a?.opening_price_cents == null ? amount : Math.min(amount, a.opening_price_cents / 100));
  const pool = (await poolOf(db, auctionId)).map(toPoolMember);
  if (!a || pool.length < MIN_POOL || ableToWin(pool).length === 0) {
    const why = !a || pool.length < MIN_POOL ? 'בוטל אוטומטית: פחות משני אנשים בפוטנציאל' : 'בוטל אוטומטית: אין בפוטנציאל מי שיכול לזכות';
    await db.batch([
      enqueueNotice(db, 'cancelled', auctionId, now, WHEN_LOCKED, [token]),
      db.prepare(`UPDATE auctions SET status = 'cancelled', closed_at = ?, note = ?, lock = NULL WHERE id = ? AND lock = ?`).bind(now, why, auctionId, token),
    ]);
    return 'cancelled';
  }
  const bids = await all<{ user_id: number; amount: number }>(db, `SELECT user_id, amount FROM bids WHERE auction_id = ?`, auctionId);
  const ref = await refPrice(db, a.duty_type_id, a.opening_price_cents);
  const outcome = resolveClose(
    pool,
    bids.map((b) => ({ userId: b.user_id, amount: cap(b.amount) })),
    ref,
    rng,
    a.seats,
  );
  // Fewer places than asked: people left the pool, or were marked unable to win, after it opened.
  const short =
    outcome.seats.length < a.seats ? `אוישו ${outcome.seats.length} מתוך ${a.seats} מקומות: לא היו בפוטנציאל מספיק אנשים שיכולים לזכות` : null;
  await db.batch([
    db
      .prepare(`${LEDGER_FROM_JSON} WHERE EXISTS (SELECT 1 FROM auctions WHERE id = ?1 AND lock = ?6)`)
      .bind(auctionId, null, opts.actorId, now, transfersJson(outcome.transfers), token),
    db.prepare(`${SEATS_FROM_JSON} WHERE EXISTS (SELECT 1 FROM auctions WHERE id = ?1 AND lock = ?3)`).bind(auctionId, seatsJson(outcome.seats), token),
    enqueueNotice(db, 'closed', auctionId, now, WHEN_LOCKED, [token]),
    db
      .prepare(`UPDATE auctions SET status = 'closed', method = ?, closed_at = ?, note = COALESCE(?, note), lock = NULL WHERE id = ? AND lock = ?`)
      .bind(outcome.method, now, short, auctionId, token),
    db.prepare(BANKRUPTCY_REFRESH).bind(now),
  ]);
  return 'closed';
}

/** Reverses every transfer of a closed auction. */
export async function voidAuction(db: D1Database, actor: UserRow, auctionId: string, noteInput: unknown, now: string): Promise<void> {
  const note = cleanText(noteInput, 'סיבה', 300, false) || 'ביטול תוצאה';
  const token = crypto.randomUUID();
  const claimed = await run(
    db,
    `UPDATE auctions SET status = 'voiding', lock = ?, locked_at = ? WHERE id = ? AND status = 'closed'`,
    token,
    now,
    auctionId,
  );
  if (claimed !== 1) throw conflict('אפשר לבטל תוצאה רק של מכרז סגור');
  await db.batch([
    db
      .prepare(
        `INSERT INTO ledger (user_id, amount_cents, kind, auction_id, note, created_by, created_at)
         SELECT user_id, -amount_cents, 'void', auction_id, ?1, ?2, ?3 FROM ledger
         WHERE auction_id = ?4 AND kind IN ('win', 'share', 'handover', 'bonus') AND EXISTS (SELECT 1 FROM auctions WHERE id = ?4 AND lock = ?5)`,
      )
      .bind(note, actor.id, now, auctionId, token),
    db
      .prepare(
        `UPDATE handovers SET status = 'cancelled', decided_at = ?1, decided_by = ?2
         WHERE auction_id = ?3 AND status = 'open' AND EXISTS (SELECT 1 FROM auctions WHERE id = ?3 AND lock = ?4)`,
      )
      .bind(now, actor.id, auctionId, token),
    enqueueNotice(db, 'void', auctionId, now, WHEN_LOCKED, [token]),
    db.prepare(`UPDATE auctions SET status = 'void', note = ?, lock = NULL WHERE id = ? AND lock = ?`).bind(note, auctionId, token),
    db.prepare(BANKRUPTCY_REFRESH).bind(now),
  ]);
}

/** Cron: frees locks left by a crashed closer, then closes every auction whose deadline passed. */
export async function closeDueAuctions(db: D1Database, now: string, rng: Rng): Promise<number> {
  const stale = new Date(Date.parse(now) - STALE_LOCK_MS).toISOString();
  await run(db, `UPDATE auctions SET status = 'open', lock = NULL WHERE status = 'closing' AND locked_at < ?`, stale);
  await run(db, `UPDATE auctions SET status = 'closed', lock = NULL WHERE status = 'voiding' AND locked_at < ?`, stale);
  const due = await all<{ id: string }>(db, `SELECT id FROM auctions WHERE status = 'open' AND deadline <= ? ORDER BY deadline`, now);
  let closed = 0;
  for (const { id } of due) {
    const r = await closeAuction(db, id, now, rng, { early: false, actorId: null });
    if (r === 'closed') closed++;
  }
  return closed;
}

// ---------------------------------------------------------------- auctions: staff view

/**
 * The auctions staff see. An admin: every auction. A duty officer: their branch's, which they manage, and any other with
 * people of their branch in it, to read only: of those, only their own people are listed, with their bids, handovers
 * and staff changes. The places and the lowest bid stay whole, as everyone in the pool sees them.
 */
export async function adminAuctions(db: D1Database, actor: UserRow): Promise<AdminAuction[]> {
  const [everyone, branch] = scopeParams(actor);
  const rows = await all<{
    id: string;
    title: string;
    description: string;
    duty_type_id: number;
    duty_type_name: string;
    duty_start: string | null;
    duty_end: string | null;
    deadline: string;
    opening_cents: number | null;
    status: AdminAuction['status'] | 'closing' | 'voiding';
    method: AdminAuction['method'];
    seats: number;
    branch: string | null;
    created_by_name: string | null;
    created_at: string;
    closed_at: string | null;
    note: string | null;
  }>(
    db,
    `SELECT a.id, a.title, a.description, a.duty_type_id, d.name AS duty_type_name, a.duty_start, a.duty_end, a.deadline,
       COALESCE(a.opening_price_cents, d.opening_price_cents) AS opening_cents,
       a.status, a.method, a.seats, a.branch, c.full_name AS created_by_name, a.created_at, a.closed_at, a.note
     FROM auctions a JOIN duty_types d ON d.id = a.duty_type_id LEFT JOIN users c ON c.id = a.created_by
     WHERE ?1 OR a.branch = ?2 OR ${HAS_MY_PEOPLE(2)}
     ORDER BY a.created_at DESC LIMIT 100`,
    everyone,
    branch,
  );
  const ids = JSON.stringify(rows.map((a) => a.id));
  const handovers = await handoversOf(db, rows.map((a) => a.id));
  const seats = await seatsOf(db, rows.map((a) => a.id));
  // An officer's own people, for the auctions they only read.
  const mine = everyone
    ? new Set<number>()
    : new Set((await all<{ id: number }>(db, `SELECT id FROM users WHERE branch = ?`, branch)).map((r) => r.id));
  const poolRows = await all<{
    auction_id: string;
    user_id: number;
    name: string;
    branch: string | null;
    amount: number | null;
    source: 'manual' | 'auto' | null;
    exempt_ok: number;
    no_win: number;
    no_win_note: string | null;
    no_win_by_name: string | null;
    no_win_at: string | null;
    forced: number;
  }>(
    db,
    `SELECT p.auction_id, u.id AS user_id, u.full_name AS name, u.branch, b.amount, b.source, p.exempt_ok,
       p.no_win, p.no_win_note, nb.full_name AS no_win_by_name, p.no_win_at, p.forced
     FROM auction_pool p JOIN users u ON u.id = p.user_id
     LEFT JOIN bids b ON b.auction_id = p.auction_id AND b.user_id = p.user_id
     LEFT JOIN users nb ON nb.id = p.no_win_by
     WHERE p.auction_id IN (SELECT value FROM json_each(?))
     ORDER BY u.full_name`,
    ids,
  );
  const changeRows = await all<{
    auction_id: string;
    user_id: number;
    user_name: string;
    old_amount: number;
    old_source: 'manual' | 'auto';
    new_amount: number | null;
    reason: string;
    by_name: string;
    created_at: string;
  }>(
    db,
    `SELECT bc.auction_id, bc.user_id, u.full_name AS user_name, bc.old_amount, bc.old_source, bc.new_amount, bc.reason,
       s.full_name AS by_name, bc.created_at
     FROM bid_changes bc JOIN users u ON u.id = bc.user_id JOIN users s ON s.id = bc.created_by
     WHERE bc.auction_id IN (SELECT value FROM json_each(?))
     ORDER BY bc.id`,
    ids,
  );
  return rows.map((a) => {
    const canManage = managesBranch(actor, a.branch);
    // In an auction they only read, an officer sees their own people and no one else.
    const shows = (userId: number | null) => canManage || (userId !== null && mine.has(userId));
    const pool = poolRows.filter((p) => p.auction_id === a.id);
    const bidChanges: BidChange[] = changeRows
      .filter((r) => r.auction_id === a.id && shows(r.user_id))
      .map((r) => ({
        userName: r.user_name,
        oldAmount: r.old_amount,
        oldSource: r.old_source,
        newAmount: r.new_amount,
        reason: r.reason,
        byName: r.by_name,
        at: r.created_at,
      }));
    const amounts = pool.filter((p) => p.amount !== null).map((p) => p.amount as number);
    const status = a.status === 'closing' ? 'open' : a.status === 'voiding' ? 'closed' : a.status;
    return {
      id: a.id,
      title: a.title,
      description: a.description,
      dutyTypeId: a.duty_type_id,
      dutyTypeName: a.duty_type_name,
      dutyStart: a.duty_start,
      dutyEnd: a.duty_end,
      deadline: a.deadline,
      openingPrice: fromCentsOrNull(a.opening_cents),
      status,
      method: a.method,
      branch: a.branch,
      canManage,
      ...legacyResult(seats.get(a.id) ?? []),
      seatsWanted: a.seats,
      seats: seats.get(a.id) ?? [],
      handovers: (handovers.get(a.id) ?? []).filter((h) => shows(h.fromId) || shows(h.toId) || shows(h.targetId)),
      lowest: amounts.length ? Math.min(...amounts) : null,
      bidCount: amounts.length,
      poolSize: pool.length,
      pool: pool.filter((p) => shows(p.user_id)).map((p) => ({
        userId: p.user_id,
        name: p.name,
        branch: p.branch,
        hasBid: p.amount !== null,
        bid: p.amount,
        source: p.source,
        exemptOk: p.exempt_ok === 1,
        noWin: p.no_win === 1,
        noWinNote: p.no_win === 1 ? p.no_win_note : null,
        noWinByName: p.no_win === 1 ? p.no_win_by_name : null,
        noWinAt: p.no_win === 1 ? p.no_win_at : null,
        forced: p.forced > 0,
      })),
      bidChanges,
      createdByName: a.created_by_name,
      createdAt: a.created_at,
      closedAt: a.closed_at,
      note: a.note,
    };
  });
}

// ---------------------------------------------------------------- users: staff actions

/** Everyone who registered, for an admin; for a duty officer, the people of their branch (those waiting for approval too). */
export async function adminUsers(db: D1Database, actor: UserRow): Promise<AdminUser[]> {
  const rows = await all<UserRow & { balance_cents: number; duties: number }>(
    db,
    `SELECT u.*, ${BALANCE_SQL} AS balance_cents, ${DUTIES_SQL} AS duties FROM users u
     WHERE u.status != 'new' AND (?1 OR u.branch = ?2) ORDER BY CASE u.status WHEN 'pending' THEN 0 ELSE 1 END, u.full_name`,
    ...scopeParams(actor),
  );
  const ex = await all<{ user_id: number; duty_type_id: number; status: 'requested' | 'approved' }>(
    db,
    `SELECT user_id, duty_type_id, status FROM exemptions`,
  );
  return rows.map((u) => ({
    id: u.id,
    email: u.email,
    fullName: u.full_name,
    branch: u.branch,
    rank: u.rank,
    serviceStatus: u.service_status,
    role: u.role,
    status: u.status,
    balance: fromCents(u.balance_cents),
    bankruptSince: u.bankrupt_since,
    duties: u.duties,
    exemptions: ex.filter((e) => e.user_id === u.id).map((e) => ({ dutyTypeId: e.duty_type_id, status: e.status })),
    exemptionNote: u.exemption_note ?? '',
    createdAt: u.created_at,
  }));
}

export async function getUser(db: D1Database, id: number): Promise<UserRow> {
  const u = await first<UserRow>(db, `SELECT * FROM users WHERE id = ?`, id);
  if (!u) throw notFound('המשתמש לא נמצא');
  return u;
}

/** Approval activates the user, sets the approved exemptions and grants 100 shibolim, once. */
/** What staff may change about someone: their details and exemptions. A field left out keeps its value. */
export interface UserDetailsInput {
  fullName?: unknown;
  branch?: unknown;
  rank?: unknown;
  serviceStatus?: unknown;
  exemptionNote?: unknown;
  exemptionDutyTypeIds?: unknown;
}

async function detailsFrom(db: D1Database, u: UserRow, input: UserDetailsInput) {
  const fullName = input.fullName === undefined ? u.full_name : cleanText(input.fullName, 'שם מלא', 80);
  const exemptionNote = input.exemptionNote === undefined ? u.exemption_note : cleanText(input.exemptionNote, 'פטורים', 500, false);
  const details = await validateDetails(db, {
    branch: input.branch ?? u.branch,
    rank: input.rank ?? u.rank,
    serviceStatus: input.serviceStatus ?? u.service_status,
  });
  return { fullName, exemptionNote, ...details };
}

/**
 * Approval, with whatever the approver corrected: name, rank, service status, exemptions, and (an admin) the branch.
 * One step.
 */
export async function approveUser(db: D1Database, actor: UserRow, userId: number, input: UserDetailsInput, now: string): Promise<void> {
  const u = await getUser(db, userId);
  if (u.status !== 'pending') throw conflict('המשתמש לא ממתין לאישור');
  assertKeepsBranch(actor, u.branch, input.branch);
  const ids = idList(input.exemptionDutyTypeIds);
  const d = await detailsFrom(db, u, input);
  await db.batch([
    db
      .prepare(
        `UPDATE users SET status = 'active', approved_at = ?, full_name = ?, branch = ?, rank = ?, service_status = ?, exemption_note = ?
         WHERE id = ? AND status = 'pending'`,
      )
      .bind(now, d.fullName, d.branch, d.rank, d.serviceStatus, d.exemptionNote, userId),
    db
      .prepare(
        `INSERT INTO ledger (user_id, amount_cents, kind, note, created_at)
         SELECT ?1, ?2, 'grant', 'מענק נחיתה', ?3
         WHERE EXISTS (SELECT 1 FROM users WHERE id = ?1 AND status = 'active' AND approved_at = ?3)
           AND NOT EXISTS (SELECT 1 FROM ledger WHERE user_id = ?1 AND kind = 'grant')`,
      )
      .bind(userId, GRANT_CENTS, now),
    db.prepare(`DELETE FROM exemptions WHERE user_id = ?`).bind(userId),
    db
      .prepare(`INSERT INTO exemptions (user_id, duty_type_id, status) SELECT ?, value, 'approved' FROM json_each(?) WHERE value IN (SELECT id FROM duty_types)`)
      .bind(userId, JSON.stringify(ids)),
  ]);
}

export async function rejectUser(db: D1Database, userId: number): Promise<void> {
  const changed = await run(db, `UPDATE users SET status = 'rejected' WHERE id = ? AND status = 'pending'`, userId);
  if (changed !== 1) throw conflict('המשתמש לא ממתין לאישור');
}

export async function updateUser(db: D1Database, actor: UserRow, userId: number, input: UserDetailsInput): Promise<void> {
  const u = await getUser(db, userId);
  assertKeepsBranch(actor, u.branch, input.branch);
  const d = await detailsFrom(db, u, input);
  const stmts = [
    db
      .prepare(`UPDATE users SET full_name = ?, branch = ?, rank = ?, service_status = ?, exemption_note = ? WHERE id = ?`)
      .bind(d.fullName, d.branch, d.rank, d.serviceStatus, d.exemptionNote, userId),
  ];
  if (input.exemptionDutyTypeIds !== undefined) {
    const ids = idList(input.exemptionDutyTypeIds);
    stmts.push(
      db.prepare(`DELETE FROM exemptions WHERE user_id = ?`).bind(userId),
      db
        .prepare(`INSERT INTO exemptions (user_id, duty_type_id, status) SELECT ?, value, 'approved' FROM json_each(?) WHERE value IN (SELECT id FROM duty_types)`)
        .bind(userId, JSON.stringify(ids)),
    );
  }
  await db.batch(stmts);
}

async function activeAdminCount(db: D1Database): Promise<number> {
  const r = await first<{ n: number }>(db, `SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND status = 'active'`);
  return r?.n ?? 0;
}

/** Decision 16: only an admin grants or removes roles. */
export async function setRole(db: D1Database, userId: number, roleInput: unknown): Promise<void> {
  const role = String(roleInput) as Role;
  if (!['user', 'officer', 'admin'].includes(role)) throw bad('תפקיד לא תקין');
  const u = await getUser(db, userId);
  if (u.status !== 'active') throw conflict('אפשר לתת תפקיד רק למשתמש פעיל');
  if (u.role === 'admin' && role !== 'admin' && (await activeAdminCount(db)) <= 1) throw conflict('חייב להישאר לפחות מנהל אחד');
  await run(db, `UPDATE users SET role = ? WHERE id = ?`, role, userId);
}

/** Leaving returns the balance to the bank (also a negative one) and removes the person from open auctions. */
export async function leaveUser(db: D1Database, actor: UserRow, userId: number, now: string): Promise<void> {
  const u = await getUser(db, userId);
  if (u.status !== 'active') throw conflict('אפשר לסמן עזיבה רק למשתמש פעיל');
  if (u.role === 'admin' && (await activeAdminCount(db)) <= 1) throw conflict('המנהל האחרון לא יכול לעזוב');
  await db.batch([
    db
      .prepare(
        `INSERT INTO ledger (user_id, amount_cents, kind, note, created_by, created_at)
         SELECT ?1, -SUM(amount_cents), 'leave', 'עזיבה: היתרה חוזרת לבנק', ?2, ?3 FROM ledger WHERE user_id = ?1
         HAVING SUM(amount_cents) != 0 AND EXISTS (SELECT 1 FROM users WHERE id = ?1 AND status = 'active')`,
      )
      .bind(userId, actor.id, now),
    db.prepare(`UPDATE users SET status = 'left', left_at = ?, bankrupt_since = NULL WHERE id = ? AND status = 'active'`).bind(now, userId),
    db
      .prepare(
        `INSERT INTO bid_events (auction_id, user_id, amount, source, created_at)
         SELECT auction_id, user_id, NULL, 'removed', ?2 FROM bids WHERE user_id = ?1 AND auction_id IN (SELECT id FROM auctions WHERE status = 'open')`,
      )
      .bind(userId, now),
    db.prepare(`DELETE FROM bids WHERE user_id = ? AND auction_id IN (SELECT id FROM auctions WHERE status = 'open')`).bind(userId),
    db.prepare(`DELETE FROM auction_pool WHERE user_id = ? AND auction_id IN (SELECT id FROM auctions WHERE status = 'open')`).bind(userId),
    db
      .prepare(`UPDATE handovers SET status = 'cancelled', decided_at = ?1, decided_by = ?2 WHERE status = 'open' AND (from_user = ?3 OR target_user = ?3)`)
      .bind(now, actor.id, userId),
  ]);
}

export async function adjustBalance(db: D1Database, actor: UserRow, userId: number, amountInput: unknown, noteInput: unknown, now: string) {
  const amount = Number(amountInput);
  if (!Number.isFinite(amount) || amount === 0 || Math.abs(amount) > MAX_BID) throw bad('סכום לא תקין');
  const note = cleanText(noteInput, 'סיבה', 300);
  const u = await getUser(db, userId);
  if (u.status !== 'active') throw conflict('אפשר לתקן יתרה רק למשתמש פעיל');
  await db.batch([
    db
      .prepare(`INSERT INTO ledger (user_id, amount_cents, kind, note, created_by, created_at) VALUES (?, ?, 'adjust', ?, ?, ?)`)
      .bind(userId, toCents(amount), note, actor.id, now),
    db.prepare(BANKRUPTCY_REFRESH).bind(now),
  ]);
}

// ---------------------------------------------------------------- settings

export async function addListValue(db: D1Database, kindInput: unknown, valueInput: unknown): Promise<void> {
  const kind = String(kindInput) as ListKind;
  if (!['branch', 'rank', 'service_status'].includes(kind)) throw bad('רשימה לא מוכרת');
  const value = cleanText(valueInput, 'ערך', 80);
  const changed = await run(
    db,
    `INSERT OR IGNORE INTO lists (kind, value, sort) VALUES (?, ?, (SELECT COALESCE(MAX(sort), 0) + 1 FROM lists WHERE kind = ?))`,
    kind,
    value,
    kind,
  );
  if (changed !== 1) throw conflict('הערך כבר קיים');
}

export async function deleteListValue(db: D1Database, id: number): Promise<void> {
  await run(db, `DELETE FROM lists WHERE id = ?`, id);
}

export function priceCents(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n > MAX_BID) throw bad('מחיר פתיחה: מספר שלם, 0 ומעלה');
  return n * 100;
}

export async function addDutyType(db: D1Database, input: { name?: unknown; openingPrice?: unknown }): Promise<void> {
  const name = cleanText(input.name, 'שם', 80);
  const changed = await run(
    db,
    `INSERT OR IGNORE INTO duty_types (name, opening_price_cents, sort) VALUES (?, ?, (SELECT COALESCE(MAX(sort), 0) + 1 FROM duty_types))`,
    name,
    priceCents(input.openingPrice),
  );
  if (changed !== 1) throw conflict('סוג תורנות בשם הזה כבר קיים');
}

export async function updateDutyType(
  db: D1Database,
  id: number,
  input: { name?: unknown; openingPrice?: unknown; active?: unknown },
): Promise<void> {
  const t = await first<{ name: string; opening_price_cents: number | null; active: number }>(
    db,
    `SELECT name, opening_price_cents, active FROM duty_types WHERE id = ?`,
    id,
  );
  if (!t) throw notFound('סוג התורנות לא נמצא');
  await run(
    db,
    `UPDATE duty_types SET name = ?, opening_price_cents = ?, active = ? WHERE id = ?`,
    input.name === undefined ? t.name : cleanText(input.name, 'שם', 80),
    input.openingPrice === undefined ? t.opening_price_cents : priceCents(input.openingPrice),
    input.active === undefined ? t.active : input.active ? 1 : 0,
    id,
  );
}

// ---------------------------------------------------------------- pool lists

/** Pools each duty manager saves for themselves. Only the owner sees, changes or deletes them. */
const MAX_POOL_LISTS = 50;
const POOL_LIST_NAME_MAX = 60;

interface PoolListRow {
  id: number;
  name: string;
  duty_type_id: number | null;
  user_ids: string;
  updated_at: string;
}

function toPoolList(r: PoolListRow): PoolList {
  let ids: unknown = [];
  try {
    ids = JSON.parse(r.user_ids);
  } catch {
    ids = [];
  }
  return { id: r.id, name: r.name, dutyTypeId: r.duty_type_id, userIds: idList(ids), updatedAt: r.updated_at };
}

export async function myPoolLists(db: D1Database, actor: UserRow): Promise<PoolList[]> {
  const rows = await all<PoolListRow>(
    db,
    `SELECT id, name, duty_type_id, user_ids, updated_at FROM pool_lists WHERE owner_id = ? ORDER BY name`,
    actor.id,
  );
  return rows.map(toPoolList);
}

/**
 * Name, duty type and members, checked. Members are kept only while active and, for a duty officer, in their branch:
 * whoever left, or moved to another branch, is dropped on save.
 */
async function poolListValues(db: D1Database, actor: UserRow, input: { name?: unknown; dutyTypeId?: unknown; userIds?: unknown }) {
  const name = cleanText(input.name, 'שם הרשימה', POOL_LIST_NAME_MAX);
  let dutyTypeId: number | null = null;
  if (input.dutyTypeId !== null && input.dutyTypeId !== undefined && input.dutyTypeId !== '') {
    const id = Number(input.dutyTypeId);
    if (!Number.isInteger(id) || !(await first(db, `SELECT 1 FROM duty_types WHERE id = ?`, id))) throw bad('סוג התורנות לא נמצא');
    dutyTypeId = id;
  }
  const requested = idList(input.userIds);
  const active = requested.length
    ? new Set(
        (
          await all<{ id: number }>(
            db,
            `SELECT id FROM users WHERE status = 'active' AND id IN (SELECT value FROM json_each(?1)) AND (?2 OR branch = ?3)`,
            JSON.stringify(requested),
            ...scopeParams(actor),
          )
        ).map((r) => r.id),
      )
    : new Set<number>();
  const userIds = requested.filter((id) => active.has(id));
  if (!userIds.length) throw bad(isAdmin(actor) ? 'ברשימה צריך להיות לפחות אדם אחד פעיל' : 'ברשימה צריך להיות לפחות אדם אחד פעיל מהענף שלך');
  return { name, dutyTypeId, userIds };
}

const sameName = (e: unknown) => String(e).includes('UNIQUE');
const NAME_TAKEN = 'כבר יש לך רשימה בשם הזה';

export async function createPoolList(
  db: D1Database,
  actor: UserRow,
  input: { name?: unknown; dutyTypeId?: unknown; userIds?: unknown },
  now: string,
): Promise<PoolList> {
  const v = await poolListValues(db, actor, input);
  const count = await first<{ n: number }>(db, `SELECT COUNT(*) AS n FROM pool_lists WHERE owner_id = ?`, actor.id);
  if ((count?.n ?? 0) >= MAX_POOL_LISTS) throw conflict(`אפשר לשמור עד ${MAX_POOL_LISTS} רשימות. כדאי למחוק רשימה שכבר לא בשימוש.`);
  try {
    await run(
      db,
      `INSERT INTO pool_lists (owner_id, name, duty_type_id, user_ids, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
      actor.id,
      v.name,
      v.dutyTypeId,
      JSON.stringify(v.userIds),
      now,
      now,
    );
  } catch (e) {
    if (sameName(e)) throw conflict(NAME_TAKEN);
    throw e;
  }
  const row = await first<PoolListRow>(
    db,
    `SELECT id, name, duty_type_id, user_ids, updated_at FROM pool_lists WHERE owner_id = ? AND name = ?`,
    actor.id,
    v.name,
  );
  return toPoolList(row!);
}

export async function updatePoolList(
  db: D1Database,
  actor: UserRow,
  id: number,
  input: { name?: unknown; dutyTypeId?: unknown; userIds?: unknown },
  now: string,
): Promise<PoolList> {
  if (!(await first(db, `SELECT 1 FROM pool_lists WHERE id = ? AND owner_id = ?`, id, actor.id))) throw notFound('הרשימה לא נמצאה');
  const v = await poolListValues(db, actor, input);
  try {
    const changed = await run(
      db,
      `UPDATE pool_lists SET name = ?, duty_type_id = ?, user_ids = ?, updated_at = ? WHERE id = ? AND owner_id = ?`,
      v.name,
      v.dutyTypeId,
      JSON.stringify(v.userIds),
      now,
      id,
      actor.id,
    );
    if (changed !== 1) throw notFound('הרשימה לא נמצאה');
  } catch (e) {
    if (sameName(e)) throw conflict(NAME_TAKEN);
    throw e;
  }
  return { id, name: v.name, dutyTypeId: v.dutyTypeId, userIds: v.userIds, updatedAt: now };
}

export async function deletePoolList(db: D1Database, actor: UserRow, id: number): Promise<void> {
  const changed = await run(db, `DELETE FROM pool_lists WHERE id = ? AND owner_id = ?`, id, actor.id);
  if (changed !== 1) throw notFound('הרשימה לא נמצאה');
}

// ---------------------------------------------------------------- analytics

/** The whole organization for an admin; for a duty officer, the people of their branch and its auctions. */
export async function analytics(db: D1Database, actor: UserRow): Promise<Analytics> {
  const scope = scopeParams(actor);
  const members = await all<{ id: number; full_name: string; branch: string | null; email: string; bankrupt_since: string | null; balance_cents: number; duties: number }>(
    db,
    `SELECT u.id, u.full_name, u.branch, u.email, u.bankrupt_since, ${BALANCE_SQL} AS balance_cents, ${DUTIES_SQL} AS duties
     FROM users u WHERE u.status = 'active' AND (?1 OR u.branch = ?2)`,
    ...scope,
  );
  const trends = await all<{ month: string; duty_type_name: string; avg_cents: number }>(
    db,
    `SELECT substr(a.closed_at, 1, 7) AS month, d.name AS duty_type_name, AVG(s.price_cents) AS avg_cents
     FROM auction_seats s JOIN auctions a ON a.id = s.auction_id JOIN duty_types d ON d.id = a.duty_type_id
     WHERE a.status = 'closed' AND (?1 OR a.branch = ?2) GROUP BY month, d.name ORDER BY month`,
    ...scope,
  );
  const balances = members.map((m) => ({ userId: m.id, name: m.full_name, balance: fromCents(m.balance_cents) }));
  const duties = members.map((m) => ({ userId: m.id, name: m.full_name, count: m.duties }));
  const overloaded = highOutliers(duties.map((d) => ({ ...d, value: d.count })));
  const hoarding = highOutliers(balances.map((b) => ({ ...b, value: b.balance })));
  return {
    balances: [...balances].sort((a, b) => b.balance - a.balance),
    duties: [...duties].sort((a, b) => b.count - a.count),
    trends: trends.map((t) => ({ month: t.month, dutyTypeName: t.duty_type_name, avgPrice: Math.round(t.avg_cents) / 100 })),
    anomalies: [
      ...overloaded.map((o) => ({ userId: o.userId, name: o.name, kind: 'overloaded' as const, value: o.count })),
      ...hoarding.map((h) => ({ userId: h.userId, name: h.name, kind: 'hoarding' as const, value: h.balance })),
    ],
    leaderboard: members
      .map((m) => ({
        userId: m.id,
        name: m.full_name,
        branch: m.branch,
        email: m.email,
        balance: fromCents(m.balance_cents),
        bankrupt: m.bankrupt_since !== null,
      }))
      .sort((a, b) => b.balance - a.balance),
  };
}

/** The ledger of everyone, for an admin; for a duty officer, of the people of their branch. */
export async function allLedger(db: D1Database, actor: UserRow): Promise<LedgerRow[]> {
  return ledgerRows(db, `WHERE (?1 OR u.branch = ?2)`, scopeParams(actor), 2000);
}

// ---------------------------------------------------------------- CSV

function csv(rows: (string | number | null)[][]): string {
  const cell = (v: string | number | null) => {
    const s = v === null ? '' : String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  // BOM so Excel opens Hebrew correctly.
  return '﻿' + rows.map((r) => r.map(cell).join(',')).join('\n');
}

const KIND_HE: Record<LedgerRow['kind'], string> = {
  grant: 'מענק',
  win: 'זכייה',
  share: 'תשלום',
  leave: 'עזיבה',
  adjust: 'תיקון',
  void: 'ביטול',
  handover: 'העברת תורנות',
  bonus: 'בונוס החלפה',
};

export async function ledgerCsv(db: D1Database, actor: UserRow): Promise<string> {
  const rows = await ledgerRows(db, `WHERE (?1 OR u.branch = ?2)`, scopeParams(actor), 100_000);
  return csv([
    ['תאריך', 'משתמש', 'סכום', 'סוג', 'מכרז', 'הערה', 'בוצע על ידי'],
    ...rows.map((r) => [r.createdAt, r.userName, r.amount, KIND_HE[r.kind], r.auctionTitle, r.note, r.createdByName]),
  ]);
}

export async function usersCsv(db: D1Database, actor: UserRow): Promise<string> {
  const users = await adminUsers(db, actor);
  return csv([
    ['שם', 'אימייל', 'ענף', 'דרגה', 'סטטוס שירות', 'פטורים (כפי שנכתבו)', 'הרשאה', 'מצב', 'יתרה', 'תורנויות'],
    ...users.map((u) => [u.fullName, u.email, u.branch, u.rank, u.serviceStatus, u.exemptionNote, u.role, u.status, u.balance, u.duties]),
  ]);
}
