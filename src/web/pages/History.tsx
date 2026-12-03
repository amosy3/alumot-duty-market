import { useEffect, useState } from 'react';
import type { LedgerRow } from '../../shared/types';
import { api } from '../api';
import { fmtDateTime, fmtSigned, LEDGER_LABEL } from '../format';
import { Card, Empty, ErrorBox, Loading, PageTitle } from '../ui';

export function History() {
  const [rows, setRows] = useState<LedgerRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api<LedgerRow[]>('GET', '/api/history')
      .then(setRows)
      .catch((e) => setError(e.message));
  }, []);
  if (!rows) return error ? <ErrorBox error={error} /> : <Loading />;
  return (
    <div>
      <PageTitle>היסטוריית שיבולים</PageTitle>
      {rows.length === 0 ? (
        <Empty>עוד אין תנועות.</Empty>
      ) : (
        <Card className="p-0 sm:p-0">
          <ul className="divide-y divide-gray-100">
            {rows.map((r) => (
              <li key={r.id} className="flex items-center justify-between gap-4 px-4 py-3">
                <div className="min-w-0">
                  <p className="font-medium">{LEDGER_LABEL[r.kind]}</p>
                  <p className="truncate text-sm text-gray-500">
                    {[r.auctionTitle, r.note].filter(Boolean).join(' · ')}
                    {r.kind === 'adjust' && r.createdByName && ` · ${r.createdByName}`}
                  </p>
                  <p className="text-xs text-gray-400">{fmtDateTime(r.createdAt)}</p>
                </div>
                <span dir="ltr" className={`shrink-0 font-semibold ${r.amount > 0 ? 'text-emerald-700' : r.amount < 0 ? 'text-red-600' : 'text-gray-500'}`}>
                  {fmtSigned(r.amount)}
                </span>
              </li>
            ))}
          </ul>
        </Card>
      )}
    </div>
  );
}
