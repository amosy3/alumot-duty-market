// Who manages what. An admin sees and manages the whole organization. A duty officer sees the people of their own
// branch and manages that branch's auctions; an auction of another branch, or of the whole organization, they see only
// when people of theirs are in it, and only to read. Settings everyone shares (the lists, duty types, opening prices)
// and the site's own tools are for admins.
import { first, type UserRow } from './db';
import { HttpError } from './env';

export const isAdmin = (u: UserRow) => u.role === 'admin';

/** The branch a duty officer manages: their own. Null when they have none: then they manage nothing. */
export const ownBranch = (u: UserRow): string | null => u.branch || null;

/** Manages the people and auctions of this branch. An auction of the whole organization (null) is for admins only. */
export function managesBranch(u: UserRow, branch: string | null): boolean {
  if (isAdmin(u)) return true;
  const mine = ownBranch(u);
  return mine !== null && branch === mine;
}

/**
 * Parameters for a filter written `(?A OR <column> = ?B)`: (1, …) lets an admin see every row; (0, branch) keeps an
 * officer to their branch (a null branch matches no row).
 */
export const scopeParams = (u: UserRow): [number, string | null] => [isAdmin(u) ? 1 : 0, ownBranch(u)];

const forbidden = (msg: string) => new HttpError(403, msg);

/** For staff actions on an auction: only an admin, or the duty officer of its branch. */
export async function assertManagesAuction(db: D1Database, u: UserRow, auctionId: string): Promise<void> {
  if (isAdmin(u)) return;
  const a = await first<{ branch: string | null }>(db, `SELECT branch FROM auctions WHERE id = ?`, auctionId);
  if (!a) throw new HttpError(404, 'המכרז לא נמצא');
  if (!managesBranch(u, a.branch)) throw forbidden(a.branch === null ? 'רק מנהל מנהל מכרז של כלל הארגון' : 'אפשר לנהל רק מכרזים של הענף שלך');
}

/** For staff actions on a person: only an admin, or the duty officer of their branch. */
export async function assertManagesUser(db: D1Database, u: UserRow, userId: number): Promise<void> {
  if (isAdmin(u)) return;
  const target = await first<{ branch: string | null }>(db, `SELECT branch FROM users WHERE id = ?`, userId);
  if (!target) throw new HttpError(404, 'המשתמש לא נמצא');
  if (!managesBranch(u, target.branch)) throw forbidden('אפשר לטפל רק באנשים מהענף שלך');
}

/** Moving someone to another branch is for admins: a duty officer keeps a person's branch as it is. */
export function assertKeepsBranch(u: UserRow, current: string | null, requested: unknown): void {
  if (isAdmin(u) || requested === undefined || requested === null || requested === current) return;
  throw forbidden('רק מנהל יכול להעביר אדם לענף אחר');
}

/**
 * The auctions a person sees results of: of their branch, and any they took part in (in the pool, or holding a place).
 * ?{id} is the user's id and ?{branch} their branch; an admin's view adds `OR 1` around it.
 */
export const IN_MY_RESULTS = (id: number, branch: number) => `(a.branch = ?${branch}
  OR EXISTS (SELECT 1 FROM auction_pool mp WHERE mp.auction_id = a.id AND mp.user_id = ?${id})
  OR EXISTS (SELECT 1 FROM auction_seats ms2 WHERE ms2.auction_id = a.id AND COALESCE(ms2.assignee_id, ms2.winner_id) = ?${id}))`;

/** People of this branch are in the auction's pool. ?{branch} is the branch. */
export const HAS_MY_PEOPLE = (branch: number) =>
  `EXISTS (SELECT 1 FROM auction_pool bp JOIN users bu ON bu.id = bp.user_id WHERE bp.auction_id = a.id AND bu.branch = ?${branch})`;
