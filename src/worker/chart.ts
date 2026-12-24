// The price graph as a PNG, drawn in the Worker for the closing email (email clients do not show SVG). Everything in
// it runs along the axes (the price only moves in steps), so it is drawn straight into a palette bitmap: no canvas,
// no fonts. Its only text is numbers, in a small built-in pixel font; the words go in the email around it.
import type { PriceHistory } from '../shared/types';

const W = 600; // the picture's size: kept small, since the Worker has 10 ms of CPU per run, sending included
const H = 240;
const S = 1;
const PAD = { l: 44, r: 44, t: 14, b: 30 };

// Palette: index 0 is the background.
const PALETTE: [number, number, number][] = [
  [255, 255, 255], // 0 background
  [229, 231, 235], // 1 grid
  [107, 114, 128], // 2 labels
  [5, 150, 105], // 3 the price
  [217, 119, 6], // 4 the opening price
  [17, 24, 39], // 5 the final price
];
const [GRID, LABEL, PRICE, CAP, FINAL] = [1, 2, 3, 4, 5];

// 7 rows per glyph, '#' = ink.
const GLYPHS: Record<string, string[]> = {
  '0': ['.###.', '#...#', '#...#', '#...#', '#...#', '#...#', '.###.'],
  '1': ['..#..', '.##..', '..#..', '..#..', '..#..', '..#..', '.###.'],
  '2': ['.###.', '#...#', '....#', '...#.', '..#..', '.#...', '#####'],
  '3': ['####.', '....#', '....#', '.###.', '....#', '....#', '####.'],
  '4': ['...#.', '..##.', '.#.#.', '#..#.', '#####', '...#.', '...#.'],
  '5': ['#####', '#....', '####.', '....#', '....#', '#...#', '.###.'],
  '6': ['..##.', '.#...', '#....', '####.', '#...#', '#...#', '.###.'],
  '7': ['#####', '....#', '...#.', '..#..', '.#...', '.#...', '.#...'],
  '8': ['.###.', '#...#', '#...#', '.###.', '#...#', '#...#', '.###.'],
  '9': ['.###.', '#...#', '#...#', '.####', '....#', '...#.', '.##..'],
  '.': ['..', '..', '..', '..', '..', '##', '##'],
  ':': ['..', '##', '##', '..', '##', '##', '..'],
  ' ': ['...', '...', '...', '...', '...', '...', '...'],
};
const FONT = 2; // logical pixels per font pixel

class Raster {
  readonly px = new Uint8Array(W * S * H * S);

  /** Fills [x0,x1) × [y0,y1), in device pixels. */
  fill(x0: number, y0: number, x1: number, y1: number, c: number) {
    const w = W * S;
    const [ax, bx] = [Math.max(0, Math.round(x0)), Math.min(w, Math.round(x1))];
    const [ay, by] = [Math.max(0, Math.round(y0)), Math.min(H * S, Math.round(y1))];
    if (ax >= bx) return;
    for (let y = ay; y < by; y++) this.px.fill(c, y * w + ax, y * w + bx);
  }
  /** A horizontal line of the given thickness, logical units. */
  hline(x0: number, x1: number, y: number, t: number, c: number) {
    this.fill(Math.min(x0, x1) * S, (y - t / 2) * S, Math.max(x0, x1) * S, (y + t / 2) * S, c);
  }
  vline(x: number, y0: number, y1: number, t: number, c: number) {
    this.fill((x - t / 2) * S, Math.min(y0, y1) * S - (t / 2) * S, (x + t / 2) * S, Math.max(y0, y1) * S + (t / 2) * S, c);
  }
  dashed(x0: number, x1: number, y: number, t: number, c: number, on = 6, off = 4) {
    for (let x = x0; x < x1; x += on + off) this.hline(x, Math.min(x + on, x1), y, t, c);
  }
  disc(cx: number, cy: number, r: number, c: number) {
    const [px, py, pr] = [cx * S, cy * S, r * S];
    for (let dy = -pr; dy <= pr; dy++) {
      const half = Math.sqrt(pr * pr - dy * dy);
      this.fill(px - half, py + dy, px + half, py + dy + 1, c);
    }
  }
  textWidth(s: string) {
    let w = 0;
    for (const ch of s) w += ((GLYPHS[ch]?.[0].length ?? 3) + 1) * FONT;
    return Math.max(0, w - FONT);
  }
  /** Numbers only. align: where x is, on the text. yMid: the text's vertical middle. */
  text(s: string, x: number, yMid: number, align: 'left' | 'right', c: number) {
    let cx = align === 'left' ? x : x - this.textWidth(s);
    const top = yMid - (7 * FONT) / 2;
    for (const ch of s) {
      const g = GLYPHS[ch] ?? GLYPHS[' '];
      g.forEach((row, ry) => {
        for (let rx = 0; rx < row.length; rx++)
          if (row[rx] === '#') this.fill((cx + rx * FONT) * S, (top + ry * FONT) * S, (cx + (rx + 1) * FONT) * S, (top + (ry + 1) * FONT) * S, c);
      });
      cx += (g[0].length + 1) * FONT;
    }
  }
}

const NICE = [1, 2, 5, 10, 20, 25, 50, 100, 200, 250, 500, 1000, 2000, 5000];
function scale(max: number) {
  const step = NICE.find((s) => s * 5 >= max * 1.1) ?? 10_000;
  return { top: Math.max(step, Math.ceil((max * 1.1) / step) * step), step };
}

const timeParts = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Jerusalem',
  day: '2-digit',
  month: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});
function shortTime(ms: number) {
  const p = Object.fromEntries(timeParts.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return `${p.day}.${p.month} ${p.hour}:${p.minute}`;
}
const number = (v: number) => (Number.isInteger(v) ? String(v) : v.toFixed(2).replace(/0+$/, '').replace(/\.$/, ''));

/** Draws the graph; the email says what it shows. */
export function drawPriceChart(h: PriceHistory): Raster {
  const r = new Raster();
  const start = Date.parse(h.openedAt);
  const end = Math.max(Date.parse(h.closedAt ?? h.deadline), start + 60_000);
  const { top, step } = scale(Math.max(1, h.openingPrice ?? 0, ...h.finalPrices, ...h.points.map((p) => p.lowest ?? 0)));
  const x = (t: number) => PAD.l + ((t - start) / (end - start)) * (W - PAD.l - PAD.r);
  const y = (v: number) => H - PAD.b - (v / top) * (H - PAD.t - PAD.b);

  for (let v = 0; v <= top + 1e-9; v += step) {
    r.hline(PAD.l, W - PAD.r, y(v), 1, GRID);
    r.text(number(v), PAD.l - 8, y(v), 'right', LABEL);
  }
  if (h.openingPrice !== null) {
    r.dashed(PAD.l, W - PAD.r, y(h.openingPrice), 2, CAP);
    r.text(number(h.openingPrice), W - PAD.r + 8, y(h.openingPrice), 'left', CAP);
  }
  h.points.forEach((p, i) => {
    if (p.lowest === null) return;
    const next = h.points[i + 1];
    const x1 = x(next ? Date.parse(next.at) : end);
    r.hline(x(Date.parse(p.at)), x1, y(p.lowest), 3, PRICE);
    if (next && next.lowest !== null) r.vline(x1, y(p.lowest), y(next.lowest), 3, PRICE);
  });
  // A dot for each winning price. With several, the highest is labelled above its dot and the rest below theirs,
  // pushed apart when two prices are close.
  let lastBelow = -Infinity;
  [...new Set(h.finalPrices)]
    .sort((a, b) => b - a)
    .forEach((v, i, all) => {
      r.disc(x(end), y(v), 5, FINAL);
      if (i === 0 && all.length > 1) return r.text(number(v), x(end) - 10, y(v) - 12, 'right', FINAL);
      lastBelow = Math.max(y(v) + 14, lastBelow + 14);
      r.text(number(v), x(end) - 10, lastBelow, 'right', FINAL);
    });
  r.text(shortTime(start), PAD.l, H - 12, 'left', LABEL);
  r.text(shortTime(end), W - PAD.r, H - 12, 'right', LABEL);
  return r;
}

// ---------------------------------------------------------------- PNG

const CRC = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(b: Uint8Array, from: number, to: number) {
  let c = 0xffffffff;
  for (let i = from; i < to; i++) c = CRC[(c ^ b[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type: string, data: Uint8Array) {
  const out = new Uint8Array(12 + data.length);
  const v = new DataView(out.buffer);
  v.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  v.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}
async function zlib(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([data]).stream().pipeThrough(new CompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export async function encodePng(r: Raster): Promise<Uint8Array> {
  const [w, h] = [W * S, H * S];
  const raw = new Uint8Array((w + 1) * h); // each row: filter 0, then the palette indices
  for (let row = 0; row < h; row++) raw.set(r.px.subarray(row * w, (row + 1) * w), row * (w + 1) + 1);
  const ihdr = new Uint8Array(13);
  const v = new DataView(ihdr.buffer);
  v.setUint32(0, w);
  v.setUint32(4, h);
  ihdr.set([8, 3, 0, 0, 0], 8); // 8 bits, palette, deflate, no filter, not interlaced
  const plte = new Uint8Array(PALETTE.flat());
  const parts = [
    new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('PLTE', plte),
    chunk('IDAT', await zlib(raw)),
    chunk('IEND', new Uint8Array(0)),
  ];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

export const priceChartPng = async (h: PriceHistory) => encodePng(drawPriceChart(h));
export const CHART_SIZE = { width: W, height: H };
