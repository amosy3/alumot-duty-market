// API contract shared by the Worker and the web app.
// Amounts the API returns are in shibolim (numbers with up to 2 decimals).

export type Role = 'user' | 'officer' | 'admin';
export type UserStatus = 'new' | 'pending' | 'active' | 'rejected' | 'left';
export type AuctionStatus = 'open' | 'closed' | 'cancelled' | 'void';
export type Method = 'auction' | 'forced' | 'lottery';
export type LedgerKind = 'grant' | 'win' | 'share' | 'leave' | 'adjust' | 'void' | 'handover' | 'bonus';
export type HandoverStatus = 'open' | 'done' | 'declined' | 'cancelled' | 'expired' | 'undone';
export type ListKind = 'branch' | 'rank' | 'service_status';

export interface ListItem {
  id: number;
  value: string;
}

export interface DutyType {
  id: number;
  name: string;
  openingPrice: number | null;
  active: boolean;
}

export interface Lists {
  branches: ListItem[];
  ranks: ListItem[];
  statuses: ListItem[];
  dutyTypes: DutyType[];
}

export interface Exemption {
  dutyTypeId: number;
  status: 'requested' | 'approved';
}

export interface Me {
  id: number;
  email: string;
  fullName: string;
  branch: string | null;
  rank: string | null;
  serviceStatus: string | null;
  role: Role;
  status: UserStatus;
  balance: number;
  bankruptSince: string | null;
  exemptions: Exemption[];
  /** What the person wrote about their exemptions when joining. */
  exemptionNote: string;
  /** Email when an auction they are in opens or closes. */
  notifyEmail: boolean;
}

/** Someone who signed up with email and has not verified the address yet (staff view). */
export interface PendingVerification {
  authUid: string;
  email: string;
  firstAt: string | null;
  lastSentAt: string | null;
  attempts: number;
  lastResult: 'sent' | 'failed' | 'refused' | null;
  lastError: string | null;
}

/** The site's own check of the settings a new member depends on. */
export type HealthCheckId = 'firebase_domain' | 'google_signin' | 'email_signup' | 'smtp' | 'verify_mail' | 'cron' | 'results';

export const HEALTH_LABEL: Record<HealthCheckId, string> = {
  firebase_domain: 'כתובת האתר מאושרת ב-Firebase',
  google_signin: 'כניסה עם Google',
  email_signup: 'הרשמה עם אימייל וסיסמה',
  smtp: 'שליחת מיילים',
  verify_mail: 'מייל האימות',
  cron: 'המשימה המתוזמנת (סגירת מכרזים)',
  results: 'הזוכים של מכרזים שנסגרו',
};

export interface HealthCheck {
  id: HealthCheckId;
  /** skip: could not tell this time (a passing limit), not a failure. */
  status: 'ok' | 'fail' | 'skip';
  detail: string;
  /** When this check actually ran, if earlier than the report (the email sample runs at most hourly). */
  at?: string;
}

export interface HealthReport {
  checkedAt: string;
  ok: boolean;
  checks: HealthCheck[];
}

export interface MailStatus {
  configured: boolean;
  from: string | null;
  pending: number;
  failed: number;
  lastSentAt: string | null;
  lastError: string | null;
}

export interface OpenAuctionView {
  id: string;
  title: string;
  description: string;
  dutyTypeId: number;
  dutyTypeName: string;
  dutyStart: string | null;
  dutyEnd: string | null;
  deadline: string;
  openingPrice: number | null;
  poolSize: number;
  bidCount: number;
  /** How many winners this auction has. */
  seats: number;
  /** Places taken at publish by bankrupt members: the bids compete for the rest. */
  forcedSeats: number;
  /** I took one of those places: I do not bid, and at closing I am paid like every other performer. */
  preassigned: boolean;
  lowest: number | null;
  /** The bids that would win now, lowest first: one for each place nobody took at publish. */
  winning: number[];
  myBid: number | null;
  mySource: 'manual' | 'auto' | null;
  /** My bid would win now (with several winners: it is among the winning bids). */
  leading: boolean;
  /** My bid shares the last winning amount with more people than places left: ties go to fewer duties done. */
  tied: boolean;
  /** False when staff marked me unable to win this one: I stay in the pool and pay my share, but cannot bid. */
  canWin: boolean;
  /** The last change staff made to my bid here, if any. */
  staffChange: { byName: string; reason: string; at: string; newAmount: number | null } | null;
}

/** The lowest bid over an auction's time: a step at each change. lowest null = no bids at that point. */
export interface PriceHistory {
  title: string;
  openedAt: string;
  /** Null while the auction is open. */
  closedAt: string | null;
  deadline: string;
  openingPrice: number | null;
  /** The prices of the places won by bids, lowest first. Empty while open, and when no place went to a bid. */
  finalPrices: number[];
  /** @deprecated The highest of finalPrices, for tabs still running the version before several winners. */
  finalPrice?: number | null;
  method: Method | null;
  points: { at: string; lowest: number | null }[];
  /** Part of the auction ran before every bid was kept: before then, only each person's latest bid is known. */
  partial: boolean;
}

/** A change staff made to someone's bid in an open auction. newAmount null = removed. */
export interface BidChange {
  userName: string;
  oldAmount: number;
  oldSource: 'manual' | 'auto';
  newAmount: number | null;
  reason: string;
  byName: string;
  at: string;
}

/**
 * @deprecated The result fields as they were before several winners (my place, or else place 1). Sent only for tabs
 * still running that version until they reload; this app reads `seats`.
 */
export interface LegacyResult {
  winnerId?: number | null;
  winnerName?: string | null;
  holderId?: number | null;
  holderName?: string | null;
  price?: number | null;
}

/** One place in a closed auction: who won it, how and at what price, and who does it now. */
export interface SeatView {
  seat: number;
  method: Method;
  winnerId: number;
  winnerName: string;
  /** Who does the duty now: the winner, or whoever took it over. */
  holderId: number;
  holderName: string;
  price: number;
}

export interface ClosedAuctionView extends LegacyResult {
  id: string;
  title: string;
  description: string;
  dutyTypeName: string;
  dutyStart: string | null;
  dutyEnd: string | null;
  status: AuctionStatus;
  method: Method | null;
  /** How many winners the auction was for. */
  seatsWanted: number;
  /** The places filled, seat 1 first; none for a cancelled auction. */
  seats: SeatView[];
  /** In my duties: the place I hold. Null elsewhere. */
  mySeat: number | null;
  bidCount: number;
  closedAt: string | null;
  note: string | null;
}

/** A duty passed (or offered) from one person to another, with its price and an optional bonus. */
export interface HandoverView {
  id: number;
  auctionId: string;
  /** The place in the auction being passed on (1 when it had one winner). */
  seat: number;
  title: string;
  dutyTypeName: string;
  dutyStart: string | null;
  dutyEnd: string | null;
  /** The duty's price, which moves with it. */
  price: number;
  bonus: number;
  note: string;
  fromId: number;
  fromName: string;
  /** A personal request; null = the swap board (the whole pool). */
  targetId: number | null;
  targetName: string | null;
  toId: number | null;
  toName: string | null;
  status: HandoverStatus;
  byStaff: boolean;
  createdAt: string;
  decidedAt: string | null;
}

export interface Dashboard {
  me: Me;
  open: OpenAuctionView[];
  myDuties: ClosedAuctionView[];
  recent: ClosedAuctionView[];
  /** Open handovers: the ones I offered, and the ones I can take. */
  handovers: { mine: HandoverView[]; forMe: HandoverView[] };
  serverTime: string;
}

export interface LedgerRow {
  id: number;
  userId: number;
  userName: string;
  amount: number;
  kind: LedgerKind;
  auctionId: string | null;
  auctionTitle: string | null;
  note: string | null;
  createdByName: string | null;
  createdAt: string;
}

export interface AutoBid {
  dutyTypeId: number;
  amount: number | null;
  enabled: boolean;
}

export interface RegisterInput {
  fullName: string;
  branch: string;
  rank: string;
  serviceStatus: string;
  exemptionNote: string;
}

// ---- Admin / duty officer ----

export interface AdminUser {
  id: number;
  email: string;
  fullName: string;
  branch: string | null;
  rank: string | null;
  serviceStatus: string | null;
  role: Role;
  status: UserStatus;
  balance: number;
  bankruptSince: string | null;
  duties: number;
  exemptions: Exemption[];
  exemptionNote: string;
  createdAt: string;
}

export interface PoolEntry {
  userId: number;
  name: string;
  branch: string | null;
  hasBid: boolean;
  bid: number | null;
  source: 'manual' | 'auto' | null;
  /** Exempt from the duty type, and put in the pool on purpose. */
  exemptOk: boolean;
  /** Marked by staff as unable to win this auction: pays a share, but cannot bid, be drawn or take the duty over. */
  noWin: boolean;
  /** Why, for staff only; who marked them, and when. Null unless marked. */
  noWinNote: string | null;
  noWinByName: string | null;
  noWinAt: string | null;
  /** Took a place at publish because they were bankrupt: no bid, paid at closing like every performer. */
  forced: boolean;
}

export interface AdminAuction extends LegacyResult {
  id: string;
  title: string;
  description: string;
  dutyTypeId: number;
  dutyTypeName: string;
  dutyStart: string | null;
  dutyEnd: string | null;
  deadline: string;
  openingPrice: number | null;
  status: AuctionStatus;
  method: Method | null;
  /** The branch whose duty officer manages it; null = the whole organization, which only admins manage. */
  branch: string | null;
  /**
   * False: a duty officer sees it only because people of theirs are in it. Then nothing can be changed, and pool,
   * bidChanges and handovers hold only their own people.
   */
  canManage: boolean;
  /** Everyone in the pool, also those not listed in `pool`. */
  poolSize: number;
  /** How many winners it is for. */
  seatsWanted: number;
  /** The places filled, seat 1 first. */
  seats: SeatView[];
  /** Handovers of this duty, newest first. */
  handovers: HandoverView[];
  lowest: number | null;
  bidCount: number;
  pool: PoolEntry[];
  bidChanges: BidChange[];
  createdByName: string | null;
  createdAt: string;
  closedAt: string | null;
  note: string | null;
}

/** A pool a duty manager saved for themselves, to load into a new auction in one click. Only its owner sees it. */
export interface PoolList {
  id: number;
  name: string;
  /** The duty type it is meant for, listed first when an auction of that type opens; null = any type. */
  dutyTypeId: number | null;
  /** As saved; whoever is no longer active is skipped when the list is loaded. */
  userIds: number[];
  updatedAt: string;
}

export interface PoolListInput {
  name: string;
  dutyTypeId: number | null;
  userIds: number[];
}

export interface CreateAuctionInput {
  /**
   * The branch it belongs to; null = the whole organization (admins only). Left out: a duty officer's own branch, or the
   * whole organization for an admin. An auction of a branch is for people of that branch only.
   */
  branch?: string | null;
  dutyTypeId: number;
  title: string;
  description: string;
  dutyStart: string | null;
  dutyEnd: string | null;
  deadline: string;
  /** Shibolim. Leave out to use the duty type's opening price. It is also the highest bid allowed. */
  openingPrice?: number | null;
  poolUserIds: number[];
  /** How many winners: the lowest bids win, one place each. Left out = 1. */
  seats?: number;
  /** Staff saw the warning and include people exempt from this duty type anyway. */
  allowExempt?: boolean;
  /** People in the pool who cannot win this auction: they pay their share, but cannot bid, be drawn or be forced. */
  noWinUserIds?: number[];
}

export interface Analytics {
  balances: { userId: number; name: string; balance: number }[];
  duties: { userId: number; name: string; count: number }[];
  trends: { month: string; dutyTypeName: string; avgPrice: number }[];
  anomalies: { userId: number; name: string; kind: 'overloaded' | 'hoarding'; value: number }[];
  leaderboard: {
    userId: number;
    name: string;
    branch: string | null;
    email: string;
    balance: number;
    bankrupt: boolean;
  }[];
}

export interface ApiError {
  error: string;
}

/** One line of the connection check, as the browser saw it. */
export interface CheckItem {
  id: string;
  ok: boolean;
  /** What was found, in Hebrew. */
  note: string;
}

/** What a browser reported: an error the app ran into, the connection check, or a note the person added. */
export interface ClientReport {
  id: number;
  at: string;
  kind: 'error' | 'check' | 'note';
  code: string;
  message: string;
  route: string;
  /** Browser and system, short: "Chrome 131 · Windows". */
  browser: string;
  /** Staff view only: who was signed in, if anyone. */
  email?: string | null;
  signedIn: boolean;
  details: Record<string, unknown>;
}
