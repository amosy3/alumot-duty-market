import { useEffect, useMemo, useState } from 'react';
import type { Analytics, LedgerRow, Me } from '../../../shared/types';
import { api, download } from '../../api';
import { BarList, LineChart } from '../../charts';
import { fmtDateTime, fmtNum, fmtSigned, LEDGER_LABEL } from '../../format';
import { Badge, Button, Card, ErrorBox, Loading, PageTitle, Section, useAction } from '../../ui';

export function AdminAnalytics({ me }: { me: Me }) {
  const [data, setData] = useState<Analytics | null>(null);
  const [ledger, setLedger] = useState<LedgerRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { busy, run } = useAction();

  useEffect(() => {
    Promise.all([api<Analytics>('GET', '/api/admin/analytics'), api<LedgerRow[]>('GET', '/api/admin/ledger')])
      .then(([a, l]) => {
        setData(a);
        setLedger(l);
      })
      .catch((e) => setError(e.message));
  }, []);

  const trend = useMemo(() => {
    if (!data) return { xs: [], series: [] };
    const xs = [...new Set(data.trends.map((t) => t.month))].sort();
    const names = [...new Set(data.trends.map((t) => t.dutyTypeName))];
    return {
      xs,
      series: names.map((n) => ({ name: n, values: xs.map((m) => data.trends.find((t) => t.month === m && t.dutyTypeName === n)?.avgPrice ?? null) })),
    };
  }, [data]);

  if (!data || !ledger) return error ? <ErrorBox error={error} /> : <Loading />;

  return (
    <div className="space-y-8">
      <PageTitle subtitle={me.role === 'officer' ? `האנשים של ענף ${me.branch ?? '—'}. מחיר הזכייה הממוצע הוא של כל הארגון.` : undefined}>
        אנליטיקה ודוחות
      </PageTitle>

      <Card className={data.anomalies.length ? 'border-amber-300' : ''}>
        <h2 className="mb-2 font-semibold">חריגים (מעל שתי סטיות תקן)</h2>
        {data.anomalies.length === 0 ? (
          <p className="text-sm text-gray-500">אין חריגים כרגע.</p>
        ) : (
          <ul className="space-y-1.5">
            {data.anomalies.map((a) => (
              <li key={`${a.kind}-${a.userId}`} className="flex items-center gap-2 text-sm">
                <span className="font-medium">{a.name}</span>
                {a.kind === 'overloaded' ? <Badge tone="amber">עמוס: {a.value} תורנויות</Badge> : <Badge tone="blue">צובר: {fmtNum(a.value)} שיבולים</Badge>}
              </li>
            ))}
          </ul>
        )}
        <p className="mt-3 text-xs text-gray-500">בקבוצה קטנה ועם מעט תורנויות, תורנות אחת מעל האחרים כבר מסמנת חריג. זו אינדיקציה, לא אזהרה.</p>
      </Card>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <h2 className="mb-3 font-semibold">יתרות</h2>
          <BarList rows={data.balances.map((b) => ({ label: b.name, value: b.balance }))} />
        </Card>
        <Card>
          <h2 className="mb-3 font-semibold">תורנויות לכל משתמש</h2>
          <BarList rows={data.duties.map((d) => ({ label: d.name, value: d.count }))} />
        </Card>
      </div>

      <Card>
        <h2 className="mb-3 font-semibold">מחיר זכייה ממוצע לפי סוג, לפי חודש</h2>
        <LineChart xs={trend.xs} series={trend.series} />
      </Card>

      <Section title="טבלת דירוג">
        <Card className="overflow-x-auto p-0 sm:p-0">
          <table className="w-full min-w-[560px] text-sm">
            <thead className="bg-gray-50 text-gray-500">
              <tr>
                {['#', 'שם', 'ענף', 'אימייל', 'יתרה', 'מצב'].map((h) => (
                  <th key={h} className="px-3 py-2 text-start font-medium">
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {data.leaderboard.map((r, i) => (
                <tr key={r.userId}>
                  <td className="px-3 py-2 text-gray-400">{i + 1}</td>
                  <td className="px-3 py-2 font-medium">{r.name}</td>
                  <td className="px-3 py-2">{r.branch}</td>
                  <td className="px-3 py-2 text-gray-500" dir="ltr">
                    {r.email}
                  </td>
                  <td className="px-3 py-2 font-semibold">{fmtNum(r.balance)}</td>
                  <td className="px-3 py-2">{r.bankrupt ? <Badge tone="red">פושט רגל</Badge> : <Badge tone="green">תקין</Badge>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      </Section>

      <Section
        title="יומן תנועות"
        action={
          <Button kind="secondary" busy={busy === 'csv'} onClick={() => void run('csv', () => download('/api/admin/export/ledger.csv', 'ledger.csv'))}>
            ייצוא ל-CSV
          </Button>
        }
      >
        <Card className="overflow-x-auto p-0 sm:p-0">
          <table className="w-full min-w-[720px] text-sm">
            <thead className="bg-gray-50 text-gray-500">
              <tr>
                {['תאריך', 'משתמש', 'סוג', 'סכום', 'מכרז / הערה', 'בוצע על ידי'].map((h) => (
                  <th key={h} className="px-3 py-2 text-start font-medium">
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {ledger.slice(0, 300).map((r) => (
                <tr key={r.id}>
                  <td className="px-3 py-2 text-gray-500">{fmtDateTime(r.createdAt)}</td>
                  <td className="px-3 py-2">{r.userName}</td>
                  <td className="px-3 py-2">{LEDGER_LABEL[r.kind]}</td>
                  <td className={`px-3 py-2 font-medium ${r.amount < 0 ? 'text-red-600' : 'text-emerald-700'}`} dir="ltr">
                    {fmtSigned(r.amount)}
                  </td>
                  <td className="px-3 py-2 text-gray-600">{[r.auctionTitle, r.note].filter(Boolean).join(' · ')}</td>
                  <td className="px-3 py-2 text-gray-500">{r.createdByName ?? 'מערכת'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
        {ledger.length > 300 && <p className="text-xs text-gray-500">מוצגות 300 התנועות האחרונות. הקובץ המלא בייצוא.</p>}
      </Section>
    </div>
  );
}
