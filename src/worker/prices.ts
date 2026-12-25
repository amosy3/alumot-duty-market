// The lowest bid over an auction's time, from every bid event: one step at each change. Shared by the site (the graph
// on a card) and the closing email (the graph as a picture).
import type { PriceHistory } from '../shared/types';
import { all, first, fromCents, fromCentsOrNull } from './db';

/** The auction's price history, and whether it is still running; null if there is no such auction. */
export async function loadPriceHistory(db: D1Database, auctionId: string): Promise<{ running: boolean; history: PriceHistory } | null> {
  const a = await first<{
    title: string;
    status: string;
    created_at: string;
    closed_at: string | null;
    deadline: string;
    opening_cents: number | null;
    method: PriceHistory['method'];
  }>(
    db,
    `SELECT a.title, a.status, a.created_at, a.closed_at, a.deadline, COALESCE(a.opening_price_cents, d.opening_price_cents) AS opening_cents,
       a.method
     FROM auctions a JOIN duty_types d ON d.id = a.duty_type_id WHERE a.id = ?`,
    auctionId,
  );
  if (!a) return null;
  const running = a.status === 'open' || a.status === 'closing';
  // The places won by bids; a place drawn or forced has no bid to show.
  const won = running
    ? []
    : await all<{ price_cents: number }>(
        db,
        `SELECT DISTINCT price_cents FROM auction_seats WHERE auction_id = ? AND method = 'auction' ORDER BY price_cents`,
        auctionId,
      );
  const events = await all<{ user_id: number; amount: number | null; created_at: string; partial: number }>(
    db,
    `SELECT user_id, amount, created_at, partial FROM bid_events WHERE auction_id = ? ORDER BY created_at, id`,
    auctionId,
  );
  const current = new Map<number, number>();
  const points: PriceHistory['points'] = [{ at: a.created_at, lowest: null }];
  for (const e of events) {
    if (e.amount === null) current.delete(e.user_id);
    else current.set(e.user_id, e.amount);
    const lowest = current.size ? Math.min(...current.values()) : null;
    const last = points[points.length - 1];
    if (e.created_at <= last.at) last.lowest = lowest;
    else if (lowest !== last.lowest) points.push({ at: e.created_at, lowest });
  }
  return {
    running,
    history: {
      title: a.title,
      openedAt: a.created_at,
      closedAt: running ? null : a.closed_at,
      deadline: a.deadline,
      openingPrice: fromCentsOrNull(a.opening_cents),
      finalPrices: won.map((w) => fromCents(w.price_cents)),
      finalPrice: won.length ? fromCents(won[won.length - 1].price_cents) : null,
      method: a.method,
      points,
      partial: events.some((e) => e.partial === 1),
    },
  };
}
