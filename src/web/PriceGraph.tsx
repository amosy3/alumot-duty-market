// The price over an auction's time: the lowest bid at each moment, as steps, with the opening price (the cap) and
// the final price. Opened on demand. The picture can be saved or shared (for the group's chat) as an image.
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { PriceHistory } from '../shared/types';
import { api } from './api';
import { fmtDateTime, fmtNum, METHOD_LABEL } from './format';
import { Button, ErrorBox, Loading, useToast } from './ui';

const H = 260;
const PAD = { l: 36, r: 16, t: 56, b: 36 };
const FONT = 'Arial, Helvetica, sans-serif';
const C = { line: '#059669', cap: '#d97706', axis: '#d1d5db', text: '#374151', muted: '#6b7280', final: '#111827' };

const NICE = [1, 2, 5, 10, 20, 25, 50, 100, 200, 250, 500, 1000, 2000, 5000];

/** A round top for the price axis, with room above the highest value, and the step between its lines. */
function scale(max: number) {
  const step = NICE.find((s) => s * 5 >= max * 1.1) ?? 10_000;
  return { top: Math.max(step, Math.ceil((max * 1.1) / step) * step), step };
}

function Chart({ h, width: W, svgRef }: { h: PriceHistory; width: number; svgRef: React.Ref<SVGSVGElement> }) {
  const start = Date.parse(h.openedAt);
  const end = Math.max(Date.parse(h.closedAt ?? new Date().toISOString()), start + 60_000);
  const { top, step } = scale(Math.max(1, h.openingPrice ?? 0, ...h.finalPrices, ...h.points.map((p) => p.lowest ?? 0)));
  const x = (t: number) => PAD.l + ((t - start) / (end - start)) * (W - PAD.l - PAD.r);
  const y = (v: number) => H - PAD.b - (v / top) * (H - PAD.t - PAD.b);

  let path = '';
  h.points.forEach((p, i) => {
    if (p.lowest === null) return;
    const next = h.points[i + 1];
    path += `M${x(Date.parse(p.at)).toFixed(1)},${y(p.lowest).toFixed(1)}H${x(next ? Date.parse(next.at) : end).toFixed(1)}`;
    if (next && next.lowest !== null) path += `V${y(next.lowest).toFixed(1)}`;
  });
  const ticks = Array.from({ length: Math.round(top / step) + 1 }, (_, i) => i * step);
  const result =
    h.closedAt === null
      ? `המכרז פתוח · נסגר ${fmtDateTime(h.deadline)}`
      : h.finalPrices.length === 0
        ? h.method && h.method !== 'auction'
          ? METHOD_LABEL[h.method]
          : 'המכרז בוטל'
        : `${h.finalPrices.length > 1 ? 'מחירי זכייה' : 'מחיר זכייה'}: ${h.finalPrices.map(fmtNum).join(', ')}`;
  // A dot for each winning price. With several, the highest is labelled above its dot and the rest below theirs,
  // pushed apart when two prices are close.
  const finals: { v: number; labelY: number }[] = [];
  let lastBelow = -Infinity;
  [...new Set(h.finalPrices)]
    .sort((a, b) => b - a)
    .forEach((v, i, all) => {
      if (i === 0 && all.length > 1) return finals.push({ v, labelY: y(v) - 9 });
      lastBelow = Math.max(y(v) + 16, lastBelow + 14);
      finals.push({ v, labelY: lastBelow });
    });

  return (
    <svg ref={svgRef} viewBox={`0 0 ${W} ${H}`} width="100%" role="img" aria-label="המחיר לאורך המכרז" fontFamily={FONT} style={{ direction: 'ltr' }}>
      <rect width={W} height={H} fill="#ffffff" />
      <text x={W - PAD.r} y={20} textAnchor="start" fontSize={15} fontWeight="bold" fill={C.final} direction="rtl">
        {h.title}
      </text>
      <text x={W - PAD.r} y={38} textAnchor="start" fontSize={12} fill={C.muted} direction="rtl">
        ההצעה הנמוכה לאורך המכרז · {result}
      </text>
      {ticks.map((t) => (
        <g key={t}>
          <line x1={PAD.l} x2={W - PAD.r} y1={y(t)} y2={y(t)} stroke={C.axis} strokeWidth={1} />
          <text x={PAD.l - 6} y={y(t) + 4} textAnchor="end" fontSize={11} fill={C.muted}>
            {fmtNum(t)}
          </text>
        </g>
      ))}
      {h.openingPrice !== null && (
        <g>
          <line x1={PAD.l} x2={W - PAD.r} y1={y(h.openingPrice)} y2={y(h.openingPrice)} stroke={C.cap} strokeWidth={1.5} strokeDasharray="5 4" />
          <text x={W - PAD.r} y={y(h.openingPrice) - 5} textAnchor="start" fontSize={11} fill={C.cap} direction="rtl">
            מחיר פתיחה {fmtNum(h.openingPrice)}
          </text>
        </g>
      )}
      <path d={path} fill="none" stroke={C.line} strokeWidth={2.5} strokeLinejoin="round" />
      {h.closedAt !== null &&
        finals.map((f) => (
          <g key={f.v}>
            <circle cx={x(end)} cy={y(f.v)} r={4.5} fill={C.final} />
            <text x={x(end) - 8} y={f.labelY} textAnchor="end" fontSize={12} fontWeight="bold" fill={C.final}>
              {fmtNum(f.v)}
            </text>
          </g>
        ))}
      <text x={PAD.l} y={H - 14} textAnchor="start" fontSize={11} fill={C.muted}>
        {fmtDateTime(h.openedAt)}
      </text>
      <text x={W - PAD.r} y={H - 14} textAnchor="end" fontSize={11} fill={C.muted}>
        {fmtDateTime(new Date(end).toISOString())}
      </text>
    </svg>
  );
}

/** The chart as a PNG, white background, twice the size for sharp text. */
async function toPng(svg: SVGSVGElement, W: number): Promise<Blob> {
  const clone = svg.cloneNode(true) as SVGSVGElement;
  clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
  clone.setAttribute('width', String(W));
  clone.setAttribute('height', String(H));
  const img = new Image();
  img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(new XMLSerializer().serializeToString(clone))}`;
  await img.decode();
  const k = W < 500 ? 3 : 2;
  const canvas = document.createElement('canvas');
  canvas.width = W * k;
  canvas.height = H * k;
  canvas.getContext('2d')!.drawImage(img, 0, 0, canvas.width, canvas.height);
  return new Promise((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('שמירת התמונה נכשלה'))), 'image/png'));
}

export function PriceGraph({ auctionId }: { auctionId: string }) {
  const [shown, setShown] = useState(false);
  const [data, setData] = useState<PriceHistory | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const svg = useRef<SVGSVGElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(640);
  const toast = useToast();

  // Drawn at its size on the screen, so the text stays readable on a phone.
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const fit = () => setWidth(Math.round(Math.min(760, Math.max(300, el.clientWidth))));
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    return () => ro.disconnect();
  }, [data]);

  useEffect(() => {
    if (!shown || data) return;
    api<PriceHistory>('GET', `/api/auctions/${auctionId}/prices`)
      .then(setData)
      .catch((e) => setError(e instanceof Error ? e.message : 'שגיאה'));
  }, [shown, data, auctionId]);

  const save = async () => {
    if (!svg.current || !data) return;
    setSaving(true);
    try {
      const blob = await toPng(svg.current, width);
      const name = `גרף מחיר - ${data.title}`.replace(/[\\/:*?"<>|]/g, '-') + '.png';
      const file = new File([blob], name, { type: 'image/png' });
      if (navigator.canShare?.({ files: [file] })) {
        await navigator.share({ files: [file], title: data.title });
      } else {
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = name;
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
    } catch (e) {
      if (!(e instanceof DOMException && e.name === 'AbortError')) toast(e instanceof Error ? e.message : 'שמירת התמונה נכשלה', 'error');
    } finally {
      setSaving(false);
    }
  };

  if (!shown)
    return (
      <button type="button" className="self-start text-sm text-emerald-700 underline" onClick={() => setShown(true)}>
        גרף המחיר
      </button>
    );
  return (
    <div className="space-y-2">
      {error && <ErrorBox error={error} />}
      {!data && !error && <Loading />}
      {data && (
        <>
          <div ref={box} className="overflow-hidden rounded-xl border border-gray-100">
            <Chart h={data} width={width} svgRef={svg} />
          </div>
          {data.partial && (
            <p className="text-xs text-gray-500">
              חלק מהמכרז הזה רץ לפני שהאתר שמר כל הצעה. מאותו זמן ידועה רק ההצעה האחרונה של כל אחד, אז הגרף חלקי.
            </p>
          )}
          <div className="flex gap-2">
            <Button size="sm" kind="secondary" busy={saving} onClick={() => void save()}>
              שמירה כתמונה
            </Button>
            <Button size="sm" kind="ghost" onClick={() => setShown(false)}>
              הסתרה
            </Button>
          </div>
        </>
      )}
    </div>
  );
}
