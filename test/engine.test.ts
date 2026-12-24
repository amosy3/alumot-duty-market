import { describe, expect, it } from 'vitest';
import {
  breakTie,
  highOutliers,
  referencePriceCents,
  resolveClose,
  resolveForced,
  seededRng,
  splitPayment,
  standing,
  type PoolMember,
} from '../src/worker/engine';

const member = (userId: number, over: Partial<PoolMember> = {}): PoolMember => ({
  userId,
  balanceCents: 10_000,
  dutiesCount: 0,
  bankruptSince: null,
  ...over,
});

const pool = (n: number) => Array.from({ length: n }, (_, i) => member(i + 1));
const sum = (xs: { amountCents: number }[]) => xs.reduce((s, x) => s + x.amountCents, 0);
const always = (v: number) => () => v;

describe('reference price', () => {
  it('uses the opening price with fewer than three auctions', () => {
    expect(referencePriceCents([], 1500)).toBe(1500);
    expect(referencePriceCents([200, 300], 1500)).toBe(1500);
  });
  it('takes the lowest of the last three', () => {
    expect(referencePriceCents([700, 400, 900], 1500)).toBe(400);
  });
  it('ignores auctions older than the last three', () => {
    expect(referencePriceCents([700, 800, 900, 100], 1500)).toBe(700);
  });
});

describe('splitPayment', () => {
  it('splits evenly: 15 shibolim over 15 payers is 1 each', () => {
    const t = splitPayment(1500, 1, pool(16));
    expect(t[0]).toEqual({ userId: 1, amountCents: 1500, kind: 'win' });
    expect(t.slice(1).every((x) => x.amountCents === -100)).toBe(true);
    expect(sum(t)).toBe(0);
  });

  it('gives leftover cents to the highest balances, one each, and stays zero-sum', () => {
    const p = pool(16).map((m, i) => ({ ...m, balanceCents: 10_000 + i })); // user 16 richest
    const t = splitPayment(500, 1, p); // 500 / 15 = 33 rem 5
    expect(sum(t)).toBe(0);
    const extra = t.filter((x) => x.amountCents === -34).map((x) => x.userId);
    expect(extra).toEqual([16, 15, 14, 13, 12]);
    expect(t.filter((x) => x.amountCents === -33)).toHaveLength(10);
  });

  it('breaks equal balances by user id', () => {
    const t = splitPayment(1, 1, pool(4)); // one cent, three payers
    expect(t.filter((x) => x.kind === 'share')).toEqual([{ userId: 2, amountCents: -1, kind: 'share' }]);
  });

  it('a zero price records the win and no payments', () => {
    expect(splitPayment(0, 3, pool(5))).toEqual([{ userId: 3, amountCents: 0, kind: 'win' }]);
  });

  it('refuses a pool of one', () => {
    expect(() => splitPayment(100, 1, pool(1))).toThrow();
  });
});

describe('resolveClose', () => {
  it('lowest bid wins and sets the price', () => {
    const o = resolveClose(pool(5), [{ userId: 2, amount: 9 }, { userId: 4, amount: 3 }, { userId: 5, amount: 7 }], 1000, always(0));
    expect(o).toMatchObject({ method: 'auction', winnerId: 4, priceCents: 300 });
    expect(sum(o.transfers)).toBe(0);
    expect(o.transfers.filter((t) => t.kind === 'share')).toHaveLength(4); // non-bidders pay too
  });

  it('on a tie, the one with fewer duties wins', () => {
    const p = [member(1, { dutiesCount: 3 }), member(2, { dutiesCount: 1 }), member(3)];
    const o = resolveClose(p, [{ userId: 1, amount: 5 }, { userId: 2, amount: 5 }], 1000, always(0));
    expect(o.winnerId).toBe(2);
  });

  it('on a full tie, draws at random', () => {
    const p = [member(1), member(2), member(3)];
    const bids = [{ userId: 1, amount: 5 }, { userId: 2, amount: 5 }];
    expect(resolveClose(p, bids, 1000, always(0)).winnerId).toBe(1);
    expect(resolveClose(p, bids, 1000, always(0.99)).winnerId).toBe(2);
  });

  it('no bids: lottery at the reference price', () => {
    const o = resolveClose(pool(4), [], 1200, always(0.6));
    expect(o).toMatchObject({ method: 'lottery', winnerId: 3, priceCents: 1200 });
    expect(sum(o.transfers)).toBe(0);
  });

  it('ignores bids from people outside the pool', () => {
    const o = resolveClose(pool(3), [{ userId: 99, amount: 0 }, { userId: 2, amount: 4 }], 1000, always(0));
    expect(o.winnerId).toBe(2);
  });

  it('a bid of 0 is valid', () => {
    const o = resolveClose(pool(3), [{ userId: 3, amount: 0 }], 1000, always(0));
    expect(o).toMatchObject({ winnerId: 3, priceCents: 0 });
  });

  it('stays zero-sum on random inputs', () => {
    const rng = seededRng(42);
    for (let run = 0; run < 500; run++) {
      const n = 2 + Math.floor(rng() * 40);
      const p = Array.from({ length: n }, (_, i) => member(i + 1, { balanceCents: Math.floor(rng() * 20_000) - 5000 }));
      const bids = p.filter(() => rng() < 0.5).map((m) => ({ userId: m.userId, amount: Math.floor(rng() * 50) }));
      const o = resolveClose(p, bids, Math.floor(rng() * 5000), rng);
      expect(sum(o.transfers)).toBe(0);
      expect(o.transfers.filter((t) => t.kind === 'win')).toHaveLength(1);
    }
  });
});

describe('resolveForced', () => {
  it('returns null when nobody in the pool is bankrupt', () => {
    expect(resolveForced(pool(4), 1000, always(0))).toBeNull();
  });

  it('assigns the longest-bankrupt member at the reference price', () => {
    const p = [
      member(1),
      member(2, { bankruptSince: '2026-11-02T10:00:00.000Z', balanceCents: -50 }),
      member(3, { bankruptSince: '2026-10-01T10:00:00.000Z', balanceCents: 0 }),
    ];
    const o = resolveForced(p, 700, always(0));
    expect(o).toMatchObject({ method: 'forced', winnerId: 3, priceCents: 700 });
    expect(sum(o!.transfers)).toBe(0);
  });

  it('same bankruptcy date: fewer duties first', () => {
    const since = '2026-10-01T10:00:00.000Z';
    const p = [member(1, { bankruptSince: since, dutiesCount: 4 }), member(2, { bankruptSince: since, dutiesCount: 2 }), member(3)];
    expect(resolveForced(p, 700, always(0))!.winnerId).toBe(2);
  });
});

describe('members marked unable to win', () => {
  const marked = (userId: number, over: Partial<PoolMember> = {}) => member(userId, { canWin: false, ...over });

  it('their bid does not count, even the lowest, and they still pay a share', () => {
    const p = [member(1), marked(2), member(3)];
    const o = resolveClose(p, [{ userId: 2, amount: 1 }, { userId: 3, amount: 6 }], 1000, always(0));
    expect(o).toMatchObject({ method: 'auction', winnerId: 3, priceCents: 600 });
    expect(o.transfers.find((t) => t.userId === 2)).toMatchObject({ kind: 'share', amountCents: -300 });
    expect(sum(o.transfers)).toBe(0);
  });

  it('with no bids, the draw is only among those who may win', () => {
    const p = [marked(1), marked(2), member(3), marked(4)];
    for (const v of [0, 0.3, 0.6, 0.99]) expect(resolveClose(p, [], 1200, always(v))).toMatchObject({ method: 'lottery', winnerId: 3 });
  });

  it('a pool where nobody may win cannot close', () => {
    expect(() => resolveClose([marked(1), marked(2)], [], 1000, always(0))).toThrow();
  });

  it('are never forced, even when bankrupt; a bankrupt who may win is', () => {
    const since = '2026-10-01T10:00:00.000Z';
    expect(resolveForced([marked(1, { bankruptSince: since }), member(2), member(3)], 700, always(0))).toBeNull();
    const o = resolveForced([marked(1, { bankruptSince: since }), member(2, { bankruptSince: '2026-11-01T10:00:00.000Z' }), member(3)], 700, always(0));
    expect(o).toMatchObject({ method: 'forced', winnerId: 2 });
    expect(o!.transfers.find((t) => t.userId === 1)?.kind).toBe('share');
  });
});

describe('standing', () => {
  const bids = [{ userId: 1, amount: 8 }, { userId: 2, amount: 5 }, { userId: 3, amount: 5 }];
  it('shows the lowest bid and whether I lead', () => {
    expect(standing(bids, 1)).toEqual({ lowest: 5, myBid: 8, leading: false, tied: false });
    expect(standing(bids, 2)).toEqual({ lowest: 5, myBid: 5, leading: true, tied: true });
    expect(standing([], 1)).toEqual({ lowest: null, myBid: null, leading: false, tied: false });
  });
});

describe('breakTie', () => {
  it('is stable for a single candidate', () => {
    expect(breakTie([member(7)], always(0.5)).userId).toBe(7);
  });
});

describe('highOutliers', () => {
  it('flags values above mean + 2 SD', () => {
    const rows = [...Array.from({ length: 15 }, (_, i) => ({ id: i, value: 99 })), { id: 99, value: 115 }];
    expect(highOutliers(rows).map((r) => r.id)).toEqual([99]);
  });
  it('flags nothing when everyone is equal', () => {
    expect(highOutliers([{ value: 1 }, { value: 1 }, { value: 1 }])).toEqual([]);
  });
});
