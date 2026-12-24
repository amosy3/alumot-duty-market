// Pure auction rules. No database access here, so every rule is unit-tested.
// Money is in cents (hundredths of a shibol). Bids are whole shibolim.

export type Rng = () => number;

export interface PoolMember {
  userId: number;
  balanceCents: number;
  dutiesCount: number;
  bankruptSince: string | null; // ISO-8601 UTC; compares correctly as a string
  /** False when staff marked them unable to win this duty: they still pay their share. Left out = true. */
  canWin?: boolean;
  /**
   * They took a place when the auction was published, because they were bankrupt: their order, 1 first. They do not
   * bid; at closing they are paid like every other performer. Unset or 0 = not.
   */
  forcedRank?: number | null;
}

export interface BidEntry {
  userId: number;
  amount: number; // whole shibolim
}

export interface Transfer {
  userId: number;
  amountCents: number;
  kind: 'win' | 'share';
}

export type Method = 'auction' | 'forced' | 'lottery';

/** One place filled: who got it, at what price, and how. */
export interface SeatResult {
  userId: number;
  priceCents: number;
  method: Method;
}

export interface Outcome {
  /** How the auction as a whole was decided: by bids when any place went to a bid, else by draw, or forced. */
  method: Method;
  /** The places filled, in order: seat 1 first. Fewer than asked for only when the pool could not fill them all. */
  seats: SeatResult[];
  /** Seat 1, for the common case of one winner. */
  winnerId: number;
  priceCents: number;
  transfers: Transfer[];
}

export const GRANT_CENTS = 10_000; // landing grant: 100 shibolim
export const MIN_POOL = 2;
/** The most winners one auction can have. */
export const MAX_SEATS = 10;

/** The members who may win: everyone but those staff marked unable to. */
export const ableToWin = (pool: PoolMember[]) => pool.filter((p) => p.canWin !== false);

function pickOne<T>(items: T[], rng: Rng): T {
  const i = Math.min(items.length - 1, Math.floor(rng() * items.length));
  return items[i];
}

/** Tie-break: fewest duties done so far, then random. */
export function breakTie(candidates: PoolMember[], rng: Rng): PoolMember {
  const fewestDuties = Math.min(...candidates.map((c) => c.dutiesCount));
  const fewest = candidates
    .filter((c) => c.dutiesCount === fewestDuties)
    .sort((a, b) => a.userId - b.userId);
  return fewest.length === 1 ? fewest[0] : pickOne(fewest, rng);
}

/**
 * Reference price for forced allocation and for auctions with no bids:
 * the lowest of the last three auctions of the same duty type that closed with bids.
 * With fewer than three such auctions, the duty type's opening price.
 * @param recentPricesCents most recent first, auctions that closed with bids only
 */
export function referencePriceCents(recentPricesCents: number[], openingPriceCents: number): number {
  if (recentPricesCents.length < 3) return openingPriceCents;
  return Math.min(...recentPricesCents.slice(0, 3));
}

/**
 * The winner gets the price; everyone else in the pool pays an equal share.
 * When the price does not divide evenly, the payers with the highest balances
 * pay one extra cent each, so the transfers always sum to exactly zero.
 */
export function splitPayment(priceCents: number, winnerId: number, pool: PoolMember[]): Transfer[] {
  const payers = pool.filter((p) => p.userId !== winnerId);
  if (payers.length === 0) throw new Error('A pool needs at least two members.');
  const base = Math.floor(priceCents / payers.length);
  let remainder = priceCents - base * payers.length;
  const ordered = [...payers].sort((a, b) => b.balanceCents - a.balanceCents || a.userId - b.userId);
  const transfers: Transfer[] = [{ userId: winnerId, amountCents: priceCents, kind: 'win' }];
  for (const p of ordered) {
    const extra = remainder > 0 ? 1 : 0;
    remainder -= extra;
    const pay = base + extra;
    if (pay > 0) transfers.push({ userId: p.userId, amountCents: -pay, kind: 'share' });
  }
  return transfers;
}

/**
 * Who pays for the places filled. Every performer is paid their price, and every place is paid for by everyone else in
 * the pool, in equal shares: other performers too. So each member pays (the total of the places but their own) / (N-1).
 * With one winner this is splitPayment. Cents that do not divide go, one each, to the members whose share had a
 * fraction, highest balance first (ties: lowest id), so the total is exact.
 */
export function splitShared(seats: SeatResult[], pool: PoolMember[]): Transfer[] {
  const n = pool.length;
  if (n < 2) throw new Error('A pool needs at least two members.');
  const total = seats.reduce((sum, s) => sum + s.priceCents, 0);
  const own = new Map(seats.map((s) => [s.userId, s.priceCents]));
  const owed = pool.map((p) => {
    const scaled = total - (own.get(p.userId) ?? 0); // their share, times n - 1
    return { p, cents: Math.floor(scaled / (n - 1)), fraction: scaled % (n - 1) };
  });
  let remainder = total - owed.reduce((sum, o) => sum + o.cents, 0);
  const ordered = [...owed].sort((a, b) => b.p.balanceCents - a.p.balanceCents || a.p.userId - b.p.userId);
  const transfers: Transfer[] = seats.map((s) => ({ userId: s.userId, amountCents: s.priceCents, kind: 'win' as const }));
  for (const o of ordered) {
    const extra = remainder > 0 && o.fraction > 0 ? 1 : 0;
    remainder -= extra;
    const pay = o.cents + extra;
    if (pay > 0) transfers.push({ userId: o.p.userId, amountCents: -pay, kind: 'share' });
  }
  return transfers;
}

/** How many places a pool can fill: no more than asked, than may win, and leaving at least one person who does not. */
export const fillable = (pool: PoolMember[], seats: number) => Math.max(0, Math.min(seats, ableToWin(pool).length, pool.length - 1));

/** Members who took a place at publish, in their order. */
export const preassigned = (pool: PoolMember[]) => pool.filter((p) => !!p.forcedRank).sort((a, b) => (a.forcedRank ?? 0) - (b.forcedRank ?? 0));

/** Members who may still win a place: may win, and hold none yet. */
export const openToWin = (pool: PoolMember[]) => ableToWin(pool).filter((p) => !p.forcedRank);

/** The bankrupt members who may win, in the order they take places: longest bankrupt first (ties: fewest duties, then random). */
function bankruptFirst(pool: PoolMember[], count: number, rng: Rng): PoolMember[] {
  let left = ableToWin(pool).filter((p) => p.bankruptSince !== null);
  const order: PoolMember[] = [];
  while (order.length < count && left.length > 0) {
    const earliest = left.map((p) => p.bankruptSince as string).sort()[0];
    const chosen = breakTie(
      left.filter((p) => p.bankruptSince === earliest),
      rng,
    );
    order.push(chosen);
    left = left.filter((p) => p.userId !== chosen.userId);
  }
  return order;
}

/** Draws people for the places left: from those who may still win and have no place yet. */
function drawRest(open: PoolMember[], taken: SeatResult[], count: number, rng: Rng): SeatResult[] {
  const drawn: SeatResult[] = [];
  let left = open.filter((p) => !taken.some((s) => s.userId === p.userId)).sort((a, b) => a.userId - b.userId);
  while (drawn.length < count && left.length > 0) {
    const p = pickOne(left, rng);
    drawn.push({ userId: p.userId, priceCents: 0, method: 'lottery' });
    left = left.filter((x) => x.userId !== p.userId);
  }
  return drawn;
}

function outcomeOf(method: Method, seats: SeatResult[], pool: PoolMember[]): Outcome {
  return { method, seats, winnerId: seats[0].userId, priceCents: seats[0].priceCents, transfers: splitShared(seats, pool) };
}

/** What publishing does: close at once (every place went to someone bankrupt), or open, with some places already taken. */
export interface Publish {
  /** Every place went to a bankrupt member: no auction. */
  outcome: Outcome | null;
  /** Bankrupt members who take places now, in order; the auction is for the rest. Empty with an outcome. */
  forced: number[];
}

/**
 * Publishing an auction for `seats` places. Bankrupt members who may win take places first, longest bankrupt first.
 * If they fill every place, there is no auction and nobody else to set a price, so they get the reference price. If
 * places are left, the auction opens for those, and the bankrupt are paid at closing like every other performer.
 */
export function resolvePublish(pool: PoolMember[], refPriceCents: number, rng: Rng, seats = 1): Publish {
  const room = fillable(pool, seats);
  const bankrupt = ableToWin(pool).filter((p) => p.bankruptSince !== null).length;
  if (bankrupt === 0) return { outcome: null, forced: [] };
  if (bankrupt < room) return { outcome: null, forced: bankruptFirst(pool, bankrupt, rng).map((p) => p.userId) };
  const taken = bankruptFirst(pool, room, rng).map((p) => ({ userId: p.userId, priceCents: refPriceCents, method: 'forced' as const }));
  return { outcome: outcomeOf('forced', taken, pool), forced: [] };
}

/** One place: the outcome when publishing closes the auction at once, else null. */
export const resolveForced = (pool: PoolMember[], refPriceCents: number, rng: Rng, seats = 1) =>
  resolvePublish(pool, refPriceCents, rng, seats).outcome;

/**
 * Closing an auction for `seats` places. Members who took a place at publish keep it. The lowest bids win the places
 * left, one each (ties: fewest duties, then random); places still left are drawn among those who may still win.
 * Every performer gets the same price: the highest winning bid, or the reference price when a place was drawn and it is
 * higher (with no winning bid at all, the reference price). Only members who may win count: bids from people outside
 * the pool, or marked unable to win, are ignored. Payment: see splitShared.
 */
export function resolveClose(pool: PoolMember[], bids: BidEntry[], refPriceCents: number, rng: Rng, seats = 1): Outcome {
  if (pool.length < MIN_POOL) throw new Error('A pool needs at least two members.');
  const pre = preassigned(pool);
  const open = openToWin(pool);
  if (open.length === 0 && pre.length === 0) throw new Error('Nobody in the pool may win.');
  const room = fillable(pool, seats);
  const taken: SeatResult[] = pre.slice(0, room).map((p) => ({ userId: p.userId, priceCents: 0, method: 'forced' as const }));
  const members = new Map(open.map((p) => [p.userId, p]));
  let left = bids.filter((b) => members.has(b.userId));
  const won: SeatResult[] = [];
  while (taken.length + won.length < room && left.length > 0) {
    const lowest = Math.min(...left.map((b) => b.amount));
    const winner = breakTie(
      left.filter((b) => b.amount === lowest).map((b) => members.get(b.userId) as PoolMember),
      rng,
    );
    won.push({ userId: winner.userId, priceCents: lowest * 100, method: 'auction' });
    left = left.filter((b) => b.userId !== winner.userId);
  }
  const drawn = drawRest(open, won, room - taken.length - won.length, rng);
  const prices = won.map((w) => w.priceCents);
  if (drawn.length > 0 || won.length === 0) prices.push(refPriceCents);
  const price = Math.max(...prices);
  const all = [...taken, ...won, ...drawn].map((x) => ({ ...x, priceCents: price }));
  return outcomeOf(won.length > 0 ? 'auction' : drawn.length > 0 ? 'lottery' : 'forced', all, pool);
}

/**
 * What one user sees in an open auction for `seats` places: the lowest bid, the bids that would win now, their own
 * bid, whether it would win now, and whether it shares the last winning amount with more people than places left.
 */
export function standing(bids: BidEntry[], userId: number, seats = 1) {
  const sorted = bids.map((b) => b.amount).sort((a, b) => a - b);
  const winning = sorted.slice(0, seats);
  const lowest = sorted.length ? sorted[0] : null;
  const mine = bids.find((b) => b.userId === userId) ?? null;
  const cutoff = sorted.length >= seats ? sorted[seats - 1] : null;
  const leading = mine !== null && (cutoff === null || mine.amount <= cutoff);
  const below = cutoff === null ? 0 : sorted.filter((a) => a < cutoff).length;
  const atCutoff = cutoff === null ? 0 : sorted.filter((a) => a === cutoff).length;
  const tied = leading && cutoff !== null && mine.amount === cutoff && atCutoff > seats - below;
  return { lowest, winning, myBid: mine ? mine.amount : null, leading, tied };
}

/** Values above mean + k standard deviations (population SD). Empty when everyone is equal. */
export function highOutliers<T extends { value: number }>(rows: T[], k = 2): T[] {
  if (rows.length < 3) return [];
  const mean = rows.reduce((s, r) => s + r.value, 0) / rows.length;
  const variance = rows.reduce((s, r) => s + (r.value - mean) ** 2, 0) / rows.length;
  const sd = Math.sqrt(variance);
  if (sd === 0) return [];
  return rows.filter((r) => r.value > mean + k * sd);
}

/** Seeded RNG (mulberry32) for tests and reproducible draws. */
export function seededRng(seed: number): Rng {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Crypto-backed RNG for real draws. */
export const cryptoRng: Rng = () => {
  const buf = new Uint32Array(1);
  crypto.getRandomValues(buf);
  return buf[0] / 4294967296;
};
