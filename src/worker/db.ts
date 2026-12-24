import type { Role, UserStatus } from '../shared/types';

export interface UserRow {
  id: number;
  auth_uid: string;
  email: string;
  full_name: string;
  branch: string | null;
  rank: string | null;
  service_status: string | null;
  exemption_note: string;
  notify_email: number;
  role: Role;
  status: UserStatus;
  bankrupt_since: string | null;
  created_at: string;
  approved_at: string | null;
  left_at: string | null;
}

export async function all<T>(db: D1Database, sql: string, ...params: unknown[]): Promise<T[]> {
  const res = await db.prepare(sql).bind(...params).all<T>();
  return res.results ?? [];
}

export async function first<T>(db: D1Database, sql: string, ...params: unknown[]): Promise<T | null> {
  return db.prepare(sql).bind(...params).first<T>();
}

/** Runs one statement and returns how many rows it changed. */
export async function run(db: D1Database, sql: string, ...params: unknown[]): Promise<number> {
  const res = await db.prepare(sql).bind(...params).run();
  return res.meta?.changes ?? 0;
}

export const toCents = (shibolim: number) => Math.round(shibolim * 100);
export const fromCents = (cents: number) => Math.round(cents) / 100;
export const fromCentsOrNull = (cents: number | null | undefined) => (cents === null || cents === undefined ? null : fromCents(cents));

/** Marks people bankrupt when their balance is 0 or below, and clears it when it is positive again. */
export const BANKRUPTCY_REFRESH = `UPDATE users SET bankrupt_since = CASE
    WHEN (SELECT COALESCE(SUM(amount_cents), 0) FROM ledger WHERE ledger.user_id = users.id) <= 0
      THEN COALESCE(bankrupt_since, ?1)
    ELSE NULL END
  WHERE status = 'active'`;

export const BALANCE_SQL = `COALESCE((SELECT SUM(l.amount_cents) FROM ledger l WHERE l.user_id = u.id), 0)`;
/** Duties a person holds: places they won, or took over in a handover, in auctions that closed. */
export const DUTIES_SQL = `(SELECT COUNT(*) FROM auction_seats s JOIN auctions w ON w.id = s.auction_id
  WHERE COALESCE(s.assignee_id, s.winner_id) = u.id AND w.status = 'closed')`;
