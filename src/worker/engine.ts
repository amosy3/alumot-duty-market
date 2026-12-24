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
 * Several winners: each gets their own price, and everyone in the pool who did not win pays an equal share of the
 * total. Winners do not pay for each other. Extra cents fall on the payers with the highest balances, as above.
 */
export function splitPayments(seats: SeatResult[], pool: PoolMember[]): Transfer[] {
  const winners = new Set(seats.map((s) => s.userId));
  const payers = pool.filter((p) => !winners.has(p.userId));
  if (payers.length === 0) throw new Error('Someone in the pool has to pay.');
  const total = seats.reduce((sum, s) => sum + s.priceCents, 0);
  const base = Math.floor(total / payers.length);
  let remainder = total - base * payers.length;
  const ordered = [...payers].sort((a, b) => b.balanceCents - a.balanceCents || a.userId - b.userId);
  const transfers: Transfer[] = seats.map((s) => ({ userId: s.userId, amountCents: s.priceCents, kind: 'win' as const }));
  for (const p of ordered) {
    const extra = remainder > 0 ? 1 : 0;
    remainder -= extra;
    const pay = base + extra;
    if (pay > 0) transfers.push({ userId: p.userId, amountCents: -pay, kind: 'share' });
  }
  return transfers;
}

/** How many places a pool can fill: no more than asked, than may win, and leaving at least one person to pay. */
export const fillable = (pool: PoolMember[], seats: number) => Math.max(0, Math.min(seats, ableToWin(pool).length, pool.length - 1));

function outcomeOf(method: Method, seats: SeatResult[], pool: PoolMember[]): Outcome {
  return { method, seats, winnerId: seats[0].userId, priceCents: seats[0].priceCents, transfers: splitPayments(seats, pool) };
}

/** Draws people for the places left, at the reference price: from those who may win and have no place yet. */
function drawRest(able: PoolMember[], taken: SeatResult[], count: number, refPriceCents: number, rng: Rng): SeatResult[] {
  const drawn: SeatResult[] = [];
  let left = able.filter((p) => !taken.some((s) => s.userId === p.userId)).sort((a, b) => a.userId - b.userId);
  while (drawn.length < count && left.length > 0) {
    const p = pickOne(left, rng);
    drawn.push({ userId: p.userId, priceCents: refPriceCents, method: 'lottery' });
    left = left.filter((x) => x.userId !== p.userId);
  }
  return drawn;
}

/**
 * Forced allocation, checked when an auction is published.
 * If anyone in the pool who may win is bankrupt, there is no auction: the bankrupt take the places first, longest
 * bankrupt first (ties: fewest duties, then random), at the reference price. Places still open are drawn among the
 * others who may win, at the same price. With nobody bankrupt, null. Everyone who did not get a place pays.
 */
export function resolveForced(pool: PoolMember[], refPriceCents: number, rng: Rng, seats = 1): Outcome | null {
  const able = ableToWin(pool);
  let bankrupt = able.filter((p) => p.bankruptSince !== null);
  if (bankrupt.length === 0) return null;
  const room = fillable(pool, seats);
  const taken: SeatResult[] = [];
  while (taken.length < room && bankrupt.length > 0) {
    const earliest = bankrupt.map((p) => p.bankruptSince as string).sort()[0];
    const chosen = breakTie(
      bankrupt.filter((p) => p.bankruptSince === earliest),
      rng,
    );
    taken.push({ userId: chosen.userId, priceCents: refPriceCents, method: 'forced' });
    bankrupt = bankrupt.filter((p) => p.userId !== chosen.userId);
  }
  return outcomeOf('forced', [...taken, ...drawRest(able, taken, room - taken.length, refPriceCents, rng)], pool);
}

/**
 * Closing an auction for `seats` places. The lowest bids win, one place each (ties: fewest duties, then random), and
 * each winner gets their own bid. Places left without a bid are drawn among the rest at the reference price; with no
 * bids at all, every place is drawn. Only members who may win count: bids from people outside the pool, or marked
 * unable to win, are ignored, and draws are among those who may win. Everyone in the pool who did not win, marked or
 * not, pays an equal share of the winners' total.
 */
export function resolveClose(pool: PoolMember[], bids: BidEntry[], refPriceCents: number, rng: Rng, seats = 1): Outcome {
  if (pool.length < MIN_POOL) throw new Error('A pool needs at least two members.');
  const able = ableToWin(pool);
  if (able.length === 0) throw new Error('Nobody in the pool may win.');
  const room = fillable(pool, seats);
  const members = new Map(able.map((p) => [p.userId, p]));
  let left = bids.filter((b) => members.has(b.userId));
  const won: SeatResult[] = [];
  while (won.length < room && left.length > 0) {
    const lowest = Math.min(...left.map((b) => b.amount));
    const winner = breakTie(
      left.filter((b) => b.amount === lowest).map((b) => members.get(b.userId) as PoolMember),
      rng,
    );
    won.push({ userId: winner.userId, priceCents: lowest * 100, method: 'auction' });
    left = left.filter((b) => b.userId !== winner.userId);
  }
  const all = [...won, ...drawRest(able, won, room - won.length, refPriceCents, rng)];
  return outcomeOf(won.length > 0 ? 'auction' : 'lottery', all, pool);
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
