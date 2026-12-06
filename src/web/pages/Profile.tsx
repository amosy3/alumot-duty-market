import { useEffect, useState } from 'react';
import type { AutoBid, Lists, Me } from '../../shared/types';
import { api } from '../api';
import { mailFrom } from '../auth';
import { Badge, Button, Card, ErrorBox, Input, Loading, PageTitle, Section, Switch, useAction } from '../ui';

export function Profile({ me }: { me: Me }) {
  const [lists, setLists] = useState<Lists | null>(null);
  const [bids, setBids] = useState<AutoBid[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notify, setNotify] = useState(me.notifyEmail);
  const { busy, run } = useAction();

  useEffect(() => {
    Promise.all([api<Lists>('GET', '/api/lists'), api<AutoBid[]>('GET', '/api/auto-bids')])
      .then(([l, b]) => {
        setLists(l);
        setBids(b);
      })
      .catch((e) => setError(e.message));
  }, []);

  if (!lists || !bids) return error ? <ErrorBox error={error} /> : <Loading />;
  const typeName = (id: number) => lists.dutyTypes.find((d) => d.id === id)?.name ?? '';
  const openingOf = (id: number) => lists?.dutyTypes.find((d) => d.id === id)?.openingPrice ?? null;
  const update = (id: number, patch: Partial<AutoBid>) => setBids((bs) => bs!.map((b) => (b.dutyTypeId === id ? { ...b, ...patch } : b)));

  return (
    <div className="space-y-8">
      <PageTitle>הפרופיל שלי</PageTitle>

      <Section title="פרטים">
        <Card>
          <dl className="grid grid-cols-2 gap-x-4 gap-y-3 text-sm sm:grid-cols-4">
            <Item label="שם" value={me.fullName} />
            <Item label="ענף" value={me.branch} />
            <Item label="דרגה" value={me.rank} />
            <Item label="סטטוס שירות" value={me.serviceStatus} />
          </dl>
          <div className="mt-4 space-y-2 border-t border-gray-100 pt-4">
            <p className="text-sm text-gray-500">פטורים</p>
            {me.exemptionNote && <p className="whitespace-pre-line text-sm">{me.exemptionNote}</p>}
            <div className="flex flex-wrap gap-2">
              {me.exemptions.length === 0 && !me.exemptionNote && <span className="text-sm text-gray-400">אין</span>}
              {me.exemptions.map((e) => (
                <Badge key={e.dutyTypeId} tone={e.status === 'approved' ? 'green' : 'amber'}>
                  {typeName(e.dutyTypeId)}
                  {e.status === 'requested' && ' (ממתין לאישור)'}
                </Badge>
              ))}
            </div>
          </div>
          <p className="mt-4 text-xs text-gray-500">שינוי פרטים או פטורים נעשה דרך מנהל או אחראי תורנויות, כי הם קובעים באילו מכרזים אתה משתתף.</p>
        </Card>
      </Section>

      <Section title="התראות">
        <Card className="flex flex-wrap items-center justify-between gap-3">
          <div className="space-y-1">
            <p className="text-sm text-gray-600">
              מייל לכתובת <span dir="ltr">{me.email}</span> כשנפתח מכרז שאתה בפוטנציאל שלו, וכשהוא נסגר.
            </p>
            {notify && mailFrom() && (
              <p className="text-xs text-gray-500">
                כדי שההתראות לא יגיעו לספאם, הוסף את <span dir="ltr">{mailFrom()}</span> לאנשי הקשר שלך.
              </p>
            )}
          </div>
          <Switch
            checked={notify}
            label={notify ? 'פעיל' : 'כבוי'}
            disabled={busy === 'notify'}
            onChange={(v) =>
              void run(
                'notify',
                async () => {
                  await api('PUT', '/api/me/notifications', { email: v });
                  setNotify(v);
                },
                v ? 'התראות במייל הופעלו' : 'התראות במייל כובו',
              )
            }
          />
        </Card>
      </Section>

      <Section title="הצעות ברירת מחדל">
        <Card className="space-y-4">
          <p className="text-sm text-gray-600">
            כשההגשה האוטומטית פעילה, ההצעה נכנסת לבד ברגע שנפתח מכרז מהסוג הזה שאתה בפוטנציאל שלו. היא גלויה כמו כל הצעה, ואפשר רק להוריד
            אותה. כשהמתג כבוי, לא נשלחת הצעה.
          </p>
          <div className="divide-y divide-gray-100">
            {bids.map((b) => (
              <div key={b.dutyTypeId} className="flex flex-wrap items-center justify-between gap-3 py-3">
                <span className="min-w-40">
                  <span className="block font-medium">{typeName(b.dutyTypeId)}</span>
                  {openingOf(b.dutyTypeId) !== null && (
                    <span className={`block text-xs ${b.amount !== null && b.amount > openingOf(b.dutyTypeId)! ? 'text-amber-700' : 'text-gray-500'}`}>
                      {b.amount !== null && b.amount > openingOf(b.dutyTypeId)!
                        ? `גבוה ממחיר הפתיחה (${openingOf(b.dutyTypeId)}): לא תוגש במכרז שהמקסימום שלו נמוך ממנה`
                        : `מחיר פתיחה: ${openingOf(b.dutyTypeId)}`}
                    </span>
                  )}
                </span>
                <div className="flex items-center gap-3">
                  <Input
                    type="number"
                    min={0}
                    step={1}
                    placeholder="סכום"
                    className="w-28"
                    value={b.amount ?? ''}
                    onChange={(e) => update(b.dutyTypeId, { amount: e.target.value === '' ? null : Number(e.target.value), enabled: e.target.value === '' ? false : b.enabled })}
                  />
                  <Switch
                    checked={b.enabled}
                    disabled={b.amount === null}
                    onChange={(v) => update(b.dutyTypeId, { enabled: v })}
                    label={b.enabled ? 'הגשה אוטומטית' : 'אוטומטית כבויה'}
                  />
                </div>
              </div>
            ))}
          </div>
          <Button busy={busy === 'save'} onClick={() => void run('save', async () => setBids(await api<AutoBid[]>('PUT', '/api/auto-bids', bids)), 'נשמר')}>
            שמירה
          </Button>
        </Card>
      </Section>
    </div>
  );
}

function Item({ label, value }: { label: string; value: string | null }) {
  return (
    <div>
      <dt className="text-gray-500">{label}</dt>
      <dd className="font-medium">{value || '—'}</dd>
    </div>
  );
}
