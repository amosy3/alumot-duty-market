// API contract shared by the Worker and the web app.
// Amounts the API returns are in shibolim (numbers with up to 2 decimals).

export type Role = 'user' | 'officer' | 'admin';
export type UserStatus = 'new' | 'pending' | 'active' | 'rejected' | 'left';
export type AuctionStatus = 'open' | 'closed' | 'cancelled' | 'void';
export type Method = 'auction' | 'forced' | 'lottery';
export type LedgerKind = 'grant' | 'win' | 'share' | 'leave' | 'adjust' | 'void';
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
  lowest: number | null;
  myBid: number | null;
  mySource: 'manual' | 'auto' | null;
  leading: boolean;
  tied: boolean;
}

export interface ClosedAuctionView {
  id: string;
  title: string;
  description: string;
  dutyTypeName: string;
  dutyStart: string | null;
  dutyEnd: string | null;
  status: AuctionStatus;
  method: Method | null;
  winnerId: number | null;
  winnerName: string | null;
  price: number | null;
  bidCount: number;
  closedAt: string | null;
  note: string | null;
}

export interface Dashboard {
  me: Me;
  open: OpenAuctionView[];
  myDuties: ClosedAuctionView[];
  recent: ClosedAuctionView[];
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
  // Only admins get bid amounts.
  bid: number | null;
  source: 'manual' | 'auto' | null;
}

export interface AdminAuction {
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
  winnerId: number | null;
  winnerName: string | null;
  price: number | null;
  lowest: number | null;
  bidCount: number;
  pool: PoolEntry[];
  createdByName: string | null;
  createdAt: string;
  closedAt: string | null;
  note: string | null;
}

export interface CreateAuctionInput {
  dutyTypeId: number;
  title: string;
  description: string;
  dutyStart: string | null;
  dutyEnd: string | null;
  deadline: string;
  /** Shibolim. Leave out to use the duty type's opening price. */
  openingPrice?: number | null;
  poolUserIds: number[];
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
