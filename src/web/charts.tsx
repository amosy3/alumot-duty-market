import { fmtNum } from './format';

/** Horizontal bars, one row per item. Negative values are drawn in red. */
export function BarList({ rows, unit, empty }: { rows: { label: string; value: number }[]; unit?: string; empty?: string }) {
  if (rows.length === 0) return <p className="py-6 text-center text-sm text-gray-500">{empty ?? 'אין נתונים'}</p>;
  const max = Math.max(...rows.map((r) => Math.abs(r.value)), 1);
  return (
    <ul className="space-y-1.5">
      {rows.map((r, i) => (
        <li key={i} className="grid grid-cols-[7rem_1fr_3.5rem] items-center gap-2 text-sm">
          <span className="truncate text-gray-700" title={r.label}>
            {r.label}
          </span>
          <span className="h-5 rounded-md bg-gray-100">
            <span
              className={`block h-5 rounded-md ${r.value < 0 ? 'bg-red-400' : 'bg-emerald-500'}`}
              style={{ width: `${Math.max((Math.abs(r.value) / max) * 100, r.value === 0 ? 0 : 2)}%` }}
            />
          </span>
          <span className="text-end font-medium tabular-nums" dir="ltr">
            {fmtNum(r.value)}
            {unit}
          </span>
        </li>
      ))}
    </ul>
  );
}

const COLORS = ['#059669', '#2563eb', '#d97706', '#db2777', '#7c3aed', '#0891b2', '#65a30d', '#dc2626'];

/** Line chart of several series over the same categorical x axis (months). */
export function LineChart({ xs, series }: { xs: string[]; series: { name: string; values: (number | null)[] }[] }) {
  if (xs.length === 0) return <p className="py-6 text-center text-sm text-gray-500">אין עדיין מכרזים סגורים</p>;
  const W = 640;
  const H = 240;
  const pad = { l: 40, r: 16, t: 12, b: 28 };
  const all = series.flatMap((s) => s.values.filter((v): v is number => v !== null));
  const maxY = Math.max(...all, 1);
  const step = niceStep(maxY / 4);
  const top = Math.ceil(maxY / step) * step;
  const ticks = Array.from({ length: Math.round(top / step) + 1 }, (_, i) => i * step);
  // Months run right-to-left, like the page.
  const x = (i: number) => (xs.length === 1 ? (W - pad.r + pad.l) / 2 : W - pad.r - (i * (W - pad.l - pad.r)) / (xs.length - 1));
  const y = (v: number) => pad.t + (1 - v / top) * (H - pad.t - pad.b);

  return (
    <div className="space-y-2">
      <svg viewBox={`0 0 ${W} ${H}`} className="w-full" role="img" aria-label="מחיר זכייה ממוצע לפי סוג">
        {ticks.map((t) => (
          <g key={t}>
            <line x1={pad.l} x2={W - pad.r} y1={y(t)} y2={y(t)} stroke="#e5e7eb" />
            <text x={pad.l - 6} y={y(t) + 4} fontSize="11" textAnchor="end" fill="#6b7280">
              {fmtNum(t)}
            </text>
          </g>
        ))}
        {xs.map((m, i) => (
          <text key={m} x={x(i)} y={H - 8} fontSize="11" textAnchor="middle" fill="#6b7280">
            {m}
          </text>
        ))}
        {series.map((s, si) => {
          const pts = s.values.map((v, i) => (v === null ? null : [x(i), y(v)] as const));
          const path = pts
            .filter((p): p is readonly [number, number] => p !== null)
            .map((p, i) => `${i === 0 ? 'M' : 'L'}${p[0]},${p[1]}`)
            .join(' ');
          return (
            <g key={s.name}>
              <path d={path} fill="none" stroke={COLORS[si % COLORS.length]} strokeWidth="2" />
              {pts.map((p, i) => p && <circle key={i} cx={p[0]} cy={p[1]} r="3.5" fill="white" stroke={COLORS[si % COLORS.length]} strokeWidth="2" />)}
            </g>
          );
        })}
      </svg>
      <div className="flex flex-wrap gap-3 text-sm">
        {series.map((s, si) => (
          <span key={s.name} className="inline-flex items-center gap-1.5">
            <span className="h-2.5 w-2.5 rounded-full" style={{ background: COLORS[si % COLORS.length] }} />
            {s.name}
          </span>
        ))}
      </div>
    </div>
  );
}

function niceStep(raw: number): number {
  if (raw <= 0) return 1;
  const p = 10 ** Math.floor(Math.log10(raw));
  const n = raw / p;
  return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10) * p;
}
