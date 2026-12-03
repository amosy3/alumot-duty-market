import { useEffect, useState } from 'react';
import type { Lists, Me } from '../../shared/types';
import { api } from '../api';
import { authClient } from '../auth';
import { Button, Card, Chip, ErrorBox, Field, Input, Loading, Select } from '../ui';

function Frame({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="mx-auto max-w-lg px-4 py-10">
      <div className="mb-6 flex items-center justify-between">
        <h1 className="text-2xl font-bold text-gray-900">{title}</h1>
        <Button kind="ghost" onClick={() => void authClient().signOut()}>
          יציאה
        </Button>
      </div>
      {children}
    </div>
  );
}

export function Onboarding({ me, onDone }: { me: Me | null; onDone: () => Promise<void> }) {
  if (me?.status === 'pending')
    return (
      <Frame title="הבקשה נשלחה">
        <Card className="space-y-3">
          <p>מנהל או אחראי תורנויות צריך לאשר את ההצטרפות שלך. עם האישור תקבל מענק נחיתה של 100 שיבולים.</p>
          <dl className="grid grid-cols-2 gap-2 rounded-xl bg-gray-50 p-3 text-sm">
            <dt className="text-gray-500">שם</dt>
            <dd>{me.fullName}</dd>
            <dt className="text-gray-500">ענף</dt>
            <dd>{me.branch}</dd>
            <dt className="text-gray-500">דרגה</dt>
            <dd>{me.rank}</dd>
            <dt className="text-gray-500">סטטוס שירות</dt>
            <dd>{me.serviceStatus}</dd>
          </dl>
          <Button kind="secondary" onClick={() => void onDone()}>
            בדוק שוב
          </Button>
        </Card>
      </Frame>
    );
  if (me?.status === 'left')
    return (
      <Frame title="החשבון לא פעיל">
        <Card>החשבון שלך סומן כעוזב. אם זו טעות, פנה למנהל.</Card>
      </Frame>
    );
  return <RegisterForm me={me} onDone={onDone} />;
}

function RegisterForm({ me, onDone }: { me: Me | null; onDone: () => Promise<void> }) {
  const [lists, setLists] = useState<Lists | null>(null);
  const [fullName, setFullName] = useState(me?.fullName ?? '');
  const [branch, setBranch] = useState(me?.branch ?? '');
  const [rank, setRank] = useState(me?.rank ?? '');
  const [serviceStatus, setServiceStatus] = useState(me?.serviceStatus ?? '');
  const [exemptions, setExemptions] = useState<number[]>(me?.exemptions.map((e) => e.dutyTypeId) ?? []);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api<Lists>('GET', '/api/lists')
      .then(setLists)
      .catch((e) => setError(e.message));
  }, []);

  if (!lists) return error ? <ErrorBox error={error} /> : <Loading />;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api('POST', '/api/register', { fullName, branch, rank, serviceStatus, exemptionDutyTypeIds: exemptions });
      await onDone();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'משהו השתבש');
    } finally {
      setBusy(false);
    }
  };
  const opts = (items: { value: string }[]) => items.map((i) => ({ value: i.value, label: i.value }));

  return (
    <Frame title="הצטרפות לשוק התורנויות">
      {me?.status === 'rejected' && (
        <p className="mb-4 rounded-xl bg-amber-50 px-3 py-2 text-sm text-amber-800">הבקשה הקודמת נדחתה. אפשר לתקן את הפרטים ולשלוח שוב.</p>
      )}
      <Card>
        <form onSubmit={(e) => void submit(e)} className="space-y-4">
          <Field label="שם מלא">
            <Input required maxLength={80} value={fullName} onChange={(e) => setFullName(e.target.value)} />
          </Field>
          <div className="grid gap-4 sm:grid-cols-3">
            <Field label="ענף">
              <Select required placeholder="בחר" options={opts(lists.branches)} value={branch} onChange={(e) => setBranch(e.target.value)} />
            </Field>
            <Field label="דרגה">
              <Select required placeholder="בחר" options={opts(lists.ranks)} value={rank} onChange={(e) => setRank(e.target.value)} />
            </Field>
            <Field label="סטטוס שירות">
              <Select required placeholder="בחר" options={opts(lists.statuses)} value={serviceStatus} onChange={(e) => setServiceStatus(e.target.value)} />
            </Field>
          </div>
          <div className="space-y-2">
            <p className="text-sm font-medium text-gray-700">יש לי פטור מ: (רשות)</p>
            <div className="flex flex-wrap gap-2">
              {lists.dutyTypes
                .filter((d) => d.active)
                .map((d) => (
                  <Chip
                    key={d.id}
                    selected={exemptions.includes(d.id)}
                    onClick={() => setExemptions((x) => (x.includes(d.id) ? x.filter((i) => i !== d.id) : [...x, d.id]))}
                  >
                    {d.name}
                  </Chip>
                ))}
            </div>
            <p className="text-xs text-gray-500">בלי לכתוב סיבה. את הסיבה מבררים מול המנהל, מחוץ למערכת. כל פטור מאושר בנפרד.</p>
          </div>
          <ErrorBox error={error} />
          <Button type="submit" busy={busy} className="w-full">
            שליחה לאישור
          </Button>
        </form>
      </Card>
    </Frame>
  );
}
