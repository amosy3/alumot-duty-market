import { describe, expect, it } from 'vitest';
import {
  breakTie,
  highOutliers,
  referencePriceCents,
  resolveClose,
  resolveForced,
  seededRng,
  resolvePublish,
  splitPayment,
  splitShared,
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
    expect(standing(bids, 1)).toEqual({ lowest: 5, winning: [5], myBid: 8, leading: false, tied: false });
    expect(standing(bids, 2)).toEqual({ lowest: 5, winning: [5], myBid: 5, leading: true, tied: true });
    expect(standing([], 1)).toEqual({ lowest: null, winning: [], myBid: null, leading: false, tied: false });
  });
  it('with two places: the two lowest win now, and a tie counts only on the last winning amount', () => {
    expect(standing(bids, 2, 2)).toEqual({ lowest: 5, winning: [5, 5], myBid: 5, leading: true, tied: false });
    expect(standing(bids, 1, 2)).toMatchObject({ leading: false, tied: false });
    const three = [...bids, { userId: 4, amount: 3 }];
    expect(standing(three, 2, 2)).toMatchObject({ winning: [3, 5], leading: true, tied: true });
    expect(standing(three, 4, 2)).toMatchObject({ leading: true, tied: false });
    // Fewer bids than places: every bid wins for now.
    expect(standing([{ userId: 1, amount: 9 }], 1, 3)).toMatchObject({ winning: [9], leading: true, tied: false });
  });
});

describe('several winners', () => {
  it('the lowest bids win, everyone gets the highest of them, and each place is paid by everyone else', () => {
    const p = pool(6);
    const o = resolveClose(p, [{ userId: 2, amount: 9 }, { userId: 4, amount: 3 }, { userId: 5, amount: 7 }], 1000, always(0), 2);
    expect(o.method).toBe('auction');
    expect(o.seats).toEqual([
      { userId: 4, priceCents: 700, method: 'auction' },
      { userId: 5, priceCents: 700, method: 'auction' },
    ]);
    // 14 in all, over the 5 others of each place: performers pay 7/5 for the other place, the rest 14/5.
    expect(o.transfers).toEqual([
      { userId: 4, amountCents: 700, kind: 'win' },
      { userId: 5, amountCents: 700, kind: 'win' },
      { userId: 1, amountCents: -280, kind: 'share' },
      { userId: 2, amountCents: -280, kind: 'share' },
      { userId: 3, amountCents: -280, kind: 'share' },
      { userId: 4, amountCents: -140, kind: 'share' },
      { userId: 5, amountCents: -140, kind: 'share' },
      { userId: 6, amountCents: -280, kind: 'share' },
    ]);
    expect(sum(o.transfers)).toBe(0);
  });

  it('a tie on the last place goes to whoever did fewer duties', () => {
    const p = [member(1, { dutiesCount: 3 }), member(2, { dutiesCount: 1 }), member(3), member(4), member(5)];
    const o = resolveClose(p, [{ userId: 3, amount: 2 }, { userId: 1, amount: 6 }, { userId: 2, amount: 6 }], 1000, always(0), 2);
    expect(o.seats.map((s) => s.userId)).toEqual([3, 2]);
    expect(o.seats.every((s) => s.priceCents === 600)).toBe(true);
  });

  it('places without a bid are drawn; then everyone gets the reference price if it is higher than the winning bids', () => {
    const one = resolveClose(pool(5), [{ userId: 2, amount: 4 }], 1100, always(0), 3);
    expect(one.method).toBe('auction');
    expect(one.seats).toEqual([
      { userId: 2, priceCents: 1100, method: 'auction' },
      { userId: 1, priceCents: 1100, method: 'lottery' },
      { userId: 3, priceCents: 1100, method: 'lottery' },
    ]);
    // A winning bid above the reference price sets the price for the drawn place too.
    const high = resolveClose(pool(5), [{ userId: 2, amount: 15 }], 1100, always(0), 2);
    expect(high.seats.map((s) => [s.userId, s.priceCents, s.method])).toEqual([
      [2, 1500, 'auction'],
      [1, 1500, 'lottery'],
    ]);
    const none = resolveClose(pool(4), [], 1100, always(0.99), 2);
    expect(none.method).toBe('lottery');
    expect(none.seats.map((s) => [s.userId, s.priceCents])).toEqual([
      [4, 1100],
      [3, 1100],
    ]);
    expect(sum(none.transfers)).toBe(0);
  });

  it('never fills more places than leave someone who does not perform, or than may win', () => {
    expect(resolveClose(pool(3), [], 500, always(0), 3).seats).toHaveLength(2);
    const marked = [member(1), member(2, { canWin: false }), member(3, { canWin: false }), member(4)];
    const o = resolveClose(marked, [{ userId: 2, amount: 0 }], 500, always(0), 3);
    expect(o.seats.map((s) => s.userId).sort()).toEqual([1, 4]);
    // Everyone pays for the places that are not theirs: 1000 over three each, the two extra cents to the lowest ids.
    expect(o.transfers.filter((t) => t.kind === 'share')).toEqual([
      { userId: 1, amountCents: -167, kind: 'share' },
      { userId: 2, amountCents: -334, kind: 'share' },
      { userId: 3, amountCents: -333, kind: 'share' },
      { userId: 4, amountCents: -166, kind: 'share' },
    ]);
  });

  it('publishing: the bankrupt take places, oldest first; if they fill them all there is no auction, at the reference price', () => {
    const p = [member(1), member(2, { bankruptSince: '2026-11-05T00:00:00.000Z' }), member(3), member(4, { bankruptSince: '2026-11-01T00:00:00.000Z' }), member(5)];
    const two = resolvePublish(p, 800, always(0), 2);
    expect(two.forced).toEqual([]);
    expect(two.outcome?.method).toBe('forced');
    expect(two.outcome?.seats).toEqual([
      { userId: 4, priceCents: 800, method: 'forced' },
      { userId: 2, priceCents: 800, method: 'forced' },
    ]);
    expect(sum(two.outcome!.transfers)).toBe(0);
    expect(resolvePublish(p, 800, always(0), 1).outcome?.seats.map((s) => s.userId)).toEqual([4]);
    // Three places, two bankrupt: they take two now, and the auction is for the third.
    expect(resolvePublish(p, 800, always(0), 3)).toEqual({ outcome: null, forced: [4, 2] });
    expect(resolvePublish(pool(5), 800, always(0), 3)).toEqual({ outcome: null, forced: [] });
  });

  it('closing with places taken at publish: the bankrupt get the same price as the winners, set by the bids', () => {
    const p = [member(1), member(2, { forcedRank: 2 }), member(3), member(4, { forcedRank: 1 }), member(5)];
    const o = resolveClose(p, [{ userId: 1, amount: 9 }, { userId: 3, amount: 6 }, { userId: 5, amount: 12 }, { userId: 2, amount: 1 }], 800, always(0), 3);
    expect(o.method).toBe('auction');
    expect(o.seats).toEqual([
      { userId: 4, priceCents: 600, method: 'forced' },
      { userId: 2, priceCents: 600, method: 'forced' },
      { userId: 3, priceCents: 600, method: 'auction' },
    ]);
    // 18 in all over four others: performers pay 12/4, the two others 18/4.
    expect(o.transfers.filter((t) => t.kind === 'share').map((t) => [t.userId, t.amountCents])).toEqual([
      [1, -450],
      [2, -300],
      [3, -300],
      [4, -300],
      [5, -450],
    ]);
    // No bids: the open place is drawn, and everyone gets the reference price.
    const drawn = resolveClose(p, [], 800, always(0), 3);
    expect(drawn.seats.map((s) => [s.userId, s.priceCents, s.method])).toEqual([
      [4, 800, 'forced'],
      [2, 800, 'forced'],
      [1, 800, 'lottery'],
    ]);
    // Everyone else left: the bankrupt keep their places at the reference price.
    const alone = resolveClose([member(2, { forcedRank: 1 }), member(5, { canWin: false })], [], 800, always(0), 2);
    expect(alone.method).toBe('forced');
    expect(alone.seats).toEqual([{ userId: 2, priceCents: 800, method: 'forced' }]);
  });

  it('splitShared: one winner is splitPayment; extra cents go to the highest balances whose share had a fraction', () => {
    const p = [member(1, { balanceCents: 1 }), member(2, { balanceCents: 50_000 }), member(3, { balanceCents: 9_000 }), member(4, { balanceCents: 100 })];
    expect(splitShared([{ userId: 1, priceCents: 500, method: 'auction' }], p)).toEqual(splitPayment(500, 1, p));
    const t = splitShared(
      [
        { userId: 1, priceCents: 500, method: 'auction' },
        { userId: 2, priceCents: 500, method: 'auction' },
      ],
      p,
    );
    expect(t.filter((x) => x.kind === 'share').map((x) => [x.userId, x.amountCents])).toEqual([
      [2, -167],
      [3, -334],
      [4, -333],
      [1, -166],
    ]);
    expect(sum(t)).toBe(0);
  });

  it('one place behaves exactly as before', () => {
    const rng = seededRng(42);
    for (let i = 0; i < 200; i++) {
      const p = pool(2 + Math.floor(rng() * 12));
      const bids = p.filter(() => rng() < 0.6).map((m) => ({ userId: m.userId, amount: Math.floor(rng() * 30) }));
      const seed = Math.floor(rng() * 1e9);
      const a = resolveClose(p, bids, 900, seededRng(seed));
      const b = resolveClose(p, bids, 900, seededRng(seed), 1);
      expect(a).toEqual(b);
      expect(a.seats).toHaveLength(1);
      expect(a.transfers).toEqual(splitPayment(a.priceCents, a.winnerId, p));
    }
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
