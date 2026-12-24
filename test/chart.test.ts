// The price graph as a PNG: a valid file, and the lines where they should be.
import { inflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { priceChartPng } from '../src/worker/chart';
import type { PriceHistory } from '../src/shared/types';

const t0 = Date.parse('2026-12-22T08:00:00.000Z');
const at = (h: number) => new Date(t0 + h * 3600_000).toISOString();
const history: PriceHistory = {
  title: 'שמירה',
  openedAt: at(0),
  closedAt: at(48),
  deadline: at(48),
  openingPrice: 20,
  finalPrices: [6],
  method: 'auction',
  points: [
    { at: at(0), lowest: null },
    { at: at(2), lowest: 15 },
    { at: at(5), lowest: 12 },
    { at: at(30), lowest: 8 },
    { at: at(44), lowest: 6 },
  ],
  partial: false,
};

/** The chunks of a PNG, by type. */
function chunks(png: Buffer) {
  const out: Record<string, Buffer[]> = {};
  for (let at = 8; at < png.length; ) {
    const len = png.readUInt32BE(at);
    const type = png.toString('latin1', at + 4, at + 8);
    (out[type] ??= []).push(png.subarray(at + 8, at + 8 + len));
    at += 12 + len;
  }
  return out;
}

describe('the price graph picture', () => {
  it('is a palette PNG of 600×240 whose pixels show the graph', async () => {
    const png = Buffer.from(await priceChartPng(history));
    expect([...png.subarray(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
    const c = chunks(png);
    const ihdr = c.IHDR[0];
    const [w, h] = [ihdr.readUInt32BE(0), ihdr.readUInt32BE(4)];
    expect([w, h, ihdr[8], ihdr[9]]).toEqual([600, 240, 8, 3]);
    expect(c.PLTE[0].length).toBe(6 * 3);
    expect(c.IEND).toHaveLength(1);

    const raw = inflateSync(Buffer.concat(c.IDAT));
    expect(raw.length).toBe((w + 1) * h);
    const px = (x: number, y: number) => raw[y * (w + 1) + 1 + x];
    // Price axis 0..25 over y 210..14: y(v) = 210 - v * 196 / 25. Time 0..48h over x 44..556.
    const y = (v: number) => Math.round(210 - (v * 196) / 25);
    const x = (hours: number) => Math.round(44 + (hours / 48) * 512);
    expect(px(300, 4)).toBe(0); // background
    expect(px(x(3), y(15))).toBe(3); // the price, 15 between hours 2 and 5
    expect(px(x(20), y(12))).toBe(3); // then 12
    expect(px(x(3), y(12))).toBe(0); // and not before it got there
    expect(px(46, y(20))).toBe(4); // the opening price, dashed
    expect(px(x(48), y(6))).toBe(5); // the final price
  });

  it('is small enough for an email', async () => {
    expect((await priceChartPng(history)).length).toBeLessThan(10_000);
  });
});
