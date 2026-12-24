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

export interface Outcome {
  method: 'auction' | 'forced' | 'lottery';
  winnerId: number;
  priceCents: number;
  transfers: Transfer[];
}

export const GRANT_CENTS = 10_000; // landing grant: 100 shibolim
export const MIN_POOL = 2;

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
 * Forced allocation, checked when an auction is published.
 * If anyone in the pool who may win is bankrupt, the longest-bankrupt of them is assigned
 * (ties: fewest duties, then random) at the reference price. Otherwise null. Everyone in the pool pays.
 */
export function resolveForced(pool: PoolMember[], refPriceCents: number, rng: Rng): Outcome | null {
  const bankrupt = ableToWin(pool).filter((p) => p.bankruptSince !== null);
  if (bankrupt.length === 0) return null;
  const earliest = bankrupt.map((p) => p.bankruptSince as string).sort()[0];
  const oldest = bankrupt.filter((p) => p.bankruptSince === earliest);
  const chosen = breakTie(oldest, rng);
  return {
    method: 'forced',
    winnerId: chosen.userId,
    priceCents: refPriceCents,
    transfers: splitPayment(refPriceCents, chosen.userId, pool),
  };
}

/**
 * Closing an auction. Lowest bid wins (ties: fewest duties, then random).
 * No bids: a random pool member is assigned at the reference price.
 * Only members who may win count: bids from people outside the pool, or marked unable to win, are ignored, and the
 * draw is among those who may win. Everyone else in the pool, marked or not, pays an equal share.
 */
export function resolveClose(pool: PoolMember[], bids: BidEntry[], refPriceCents: number, rng: Rng): Outcome {
  if (pool.length < MIN_POOL) throw new Error('A pool needs at least two members.');
  const able = ableToWin(pool);
  if (able.length === 0) throw new Error('Nobody in the pool may win.');
  const members = new Map(able.map((p) => [p.userId, p]));
  const valid = bids.filter((b) => members.has(b.userId));
  if (valid.length > 0) {
    const lowest = Math.min(...valid.map((b) => b.amount));
    const candidates = valid.filter((b) => b.amount === lowest).map((b) => members.get(b.userId) as PoolMember);
    const winner = breakTie(candidates, rng);
    const priceCents = lowest * 100;
    return { method: 'auction', winnerId: winner.userId, priceCents, transfers: splitPayment(priceCents, winner.userId, pool) };
  }
  const sorted = [...able].sort((a, b) => a.userId - b.userId);
  const winner = pickOne(sorted, rng);
  return {
    method: 'lottery',
    winnerId: winner.userId,
    priceCents: refPriceCents,
    transfers: splitPayment(refPriceCents, winner.userId, pool),
  };
}

/** What one user sees in an open auction: the lowest bid, their own bid, and whether they lead. */
export function standing(bids: BidEntry[], userId: number) {
  const lowest = bids.length ? Math.min(...bids.map((b) => b.amount)) : null;
  const mine = bids.find((b) => b.userId === userId) ?? null;
  const atLowest = lowest === null ? 0 : bids.filter((b) => b.amount === lowest).length;
  const leading = mine !== null && mine.amount === lowest;
  return { lowest, myBid: mine ? mine.amount : null, leading, tied: leading && atLowest > 1 };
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
