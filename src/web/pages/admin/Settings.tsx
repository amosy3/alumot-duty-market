import { useEffect, useState } from 'react';
import {
  HEALTH_LABEL,
  type ClientReport,
  type DutyType,
  type HealthReport,
  type ListItem,
  type ListKind,
  type Lists,
  type MailStatus,
} from '../../../shared/types';
import { api } from '../../api';
import { fmtDateTime } from '../../format';
import { Badge, Button, Card, ErrorBox, Input, Loading, PageTitle, Section, Switch, useAction, useToast } from '../../ui';

export function AdminSettings() {
  const [lists, setLists] = useState<Lists | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api<Lists>('GET', '/api/lists')
      .then(setLists)
      .catch((e) => setError(e.message));
  }, []);
  if (!lists) return error ? <ErrorBox error={error} /> : <Loading />;

  return (
    <div className="space-y-8">
      <PageTitle>הגדרות</PageTitle>
      <Section title="רשימות מערכת">
        <p className="-mt-2 text-sm text-gray-500">הערכים המותרים לכל שדה. משתמשים בוחרים רק מתוכם.</p>
        <div className="grid gap-4 md:grid-cols-3">
          <ListCard title="ענף" kind="branch" items={lists.branches} onChange={setLists} />
          <ListCard title="דרגה" kind="rank" items={lists.ranks} onChange={setLists} />
          <ListCard title="סטטוס שירות" kind="service_status" items={lists.statuses} onChange={setLists} />
        </div>
      </Section>
      <Section title="סוגי תורנויות">
        <p className="-mt-2 text-sm text-gray-500">
          מחיר הפתיחה הוא המחיר המקסימלי של התורנות, תמיד: אי אפשר להציע יותר ממנו, וגם במכרז בלי הצעות או בשיבוץ כפוי המחיר לא עובר אותו. בלי
          הצעות ובשיבוץ כפוי המחיר הוא הנמוך מבין שלושת המכרזים האחרונים מהסוג שנסגרו עם הצעות, ועד שיש שלושה כאלה, מחיר הפתיחה עצמו. כאן נקבעת
          ברירת המחדל לכל סוג, ובפתיחת מכרז אפשר לשנות אותה למכרז הזה בלבד.
        </p>
        <DutyTypes types={lists.dutyTypes} onChange={setLists} />
      </Section>
      <MailSection />
      <HealthSection />
      <ReportsSection />
    </div>
  );
}

const REPORT_KIND: Record<ClientReport['kind'], { label: string; tone: 'blue' | 'red' | 'gray' }> = {
  check: { label: 'בדיקת חיבור', tone: 'blue' },
  error: { label: 'תקלה', tone: 'red' },
  note: { label: 'הערה', tone: 'gray' },
};

/** What browsers reported: the connection check people run, errors the app ran into, and their notes. */
function ReportsSection() {
  const [rows, setRows] = useState<ClientReport[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const toast = useToast();
  const load = () =>
    api<ClientReport[]>('GET', '/api/admin/reports')
      .then(setRows)
      .catch((e) => setError(e.message));
  useEffect(() => void load(), []);
  const link = `${window.location.origin}/check`;
  const failed = (r: ClientReport) =>
    ((r.details.results as { id: string; title?: string; ok: boolean; note: string }[] | undefined) ?? [])
      .filter((x) => !x.ok)
      .map((x) => (x.title ? `${x.title}: ${x.note}` : x.note));

  return (
    <Section
      title="דיווחים מדפדפנים"
      action={
        <Button size="sm" kind="ghost" onClick={() => void load()}>
          רענון
        </Button>
      }
    >
      <Card className="space-y-3 text-sm">
        <p className="text-gray-600">
          כשמשתמש כותב שהאתר לא עובד לו, אפשר לשלוח לו את הקישור לבדיקת החיבור. הבדיקה רצה בדפדפן שלו, אומרת לו מה כנראה הבעיה, והתוצאות מופיעות כאן.
          תקלות שהאתר נתקל בהן בדפדפנים מופיעות כאן מעצמן.
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <span dir="ltr" className="rounded-lg bg-gray-50 px-2 py-1 font-mono text-xs">
            {link}
          </span>
          <Button size="sm" kind="secondary" onClick={() => void navigator.clipboard.writeText(link).then(() => toast('הקישור הועתק'))}>
            העתקת הקישור
          </Button>
        </div>
        {error && <ErrorBox error={error} />}
        {rows === null && !error && <Loading />}
        {rows?.length === 0 && <p className="text-gray-500">אין דיווחים.</p>}
        {rows && rows.length > 0 && (
          <ul className="divide-y divide-gray-100">
            {rows.map((r) => (
              <li key={r.id} className="space-y-1 py-2">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge tone={REPORT_KIND[r.kind].tone}>{REPORT_KIND[r.kind].label}</Badge>
                  <span className="text-xs text-gray-400">
                    {fmtDateTime(r.at)} · דוח {r.id} · {r.browser}
                  </span>
                  <span dir="ltr" className="text-xs text-gray-600">
                    {r.email ?? 'לא מחובר'}
                  </span>
                </div>
                <p className={r.kind === 'error' ? 'text-red-700' : 'text-gray-800'}>
                  {r.message}
                  {r.kind === 'error' && r.code && <span className="text-xs text-gray-400"> ({r.code})</span>}
                </p>
                {r.kind === 'check' && failed(r).length > 0 && <p className="text-xs text-red-700">{failed(r).join(' · ')}</p>}
                <details>
                  <summary className="cursor-pointer text-xs text-gray-400">פרטים</summary>
                  <pre dir="ltr" className="mt-1 max-h-60 overflow-auto rounded-lg bg-gray-50 p-2 text-start text-[11px] leading-snug">
                    {JSON.stringify({ route: r.route, code: r.code, ...r.details }, null, 2)}
                  </pre>
                </details>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </Section>
  );
}

const MARK = { ok: { sign: '✓', tone: 'text-emerald-700' }, fail: { sign: '✗', tone: 'text-red-700' }, skip: { sign: '–', tone: 'text-gray-400' } };

/** The site's own check of the settings outside the code: Firebase, Google sign-in, Gmail, the 5-minute task. */
function HealthSection() {
  const [report, setReport] = useState<HealthReport | null | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const { busy, run } = useAction();
  useEffect(() => {
    api<HealthReport | null>('GET', '/api/admin/health')
      .then(setReport)
      .catch((e) => setError(e.message));
  }, []);
  const check = () => void run('check', async () => setReport(await api<HealthReport>('POST', '/api/admin/health')));

  return (
    <Section title="בדיקת מערכת">
      <Card className="space-y-3 text-sm">
        <p className="text-gray-600">
          האתר בודק בעצמו, פעם ביום, את ההגדרות שמשתמש חדש תלוי בהן: Firebase, כניסה עם Google, הרשמה, שליחת מיילים וסגירת המכרזים. כשמשהו
          מפסיק לעבוד, או חוזר לעבוד, נשלח מייל למנהלים.
        </p>
        {report === undefined ? (
          error ? (
            <ErrorBox error={error} />
          ) : (
            <Loading />
          )
        ) : report === null ? (
          <p className="text-gray-500">עוד לא בוצעה בדיקה.</p>
        ) : (
          <>
            <ul className="space-y-1.5">
              {report.checks.map((c) => (
                <li key={c.id} className="flex gap-2">
                  <span className={`w-4 shrink-0 font-bold ${MARK[c.status].tone}`}>{MARK[c.status].sign}</span>
                  <span>
                    <span className="font-medium">{HEALTH_LABEL[c.id]}</span>
                    <span className={c.status === 'fail' ? 'text-red-700' : 'text-gray-500'}> · {c.detail}</span>
                  </span>
                </li>
              ))}
            </ul>
            <p className="text-xs text-gray-400">נבדק: {fmtDateTime(report.checkedAt)}</p>
          </>
        )}
        <Button kind="secondary" busy={busy === 'check'} onClick={check}>
          בדיקה עכשיו
        </Button>
      </Card>
    </Section>
  );
}

function MailSection() {
  const [status, setStatus] = useState<MailStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);
  const [test, setTest] = useState<{ ok: boolean; msg: string } | null>(null);
  const load = () =>
    api<MailStatus>('GET', '/api/admin/mail')
      .then(setStatus)
      .catch((e) => setError(e.message));
  useEffect(() => {
    void load();
  }, []);
  const sendTest = async () => {
    setTesting(true);
    setTest(null);
    try {
      await api('POST', '/api/admin/mail/test');
      setTest({ ok: true, msg: 'נשלח מייל בדיקה לכתובת שלך. אם הוא לא הגיע תוך כמה דקות, בדוק גם בספאם.' });
    } catch (e) {
      setTest({ ok: false, msg: e instanceof Error ? e.message : 'השליחה נכשלה' });
    } finally {
      setTesting(false);
      void load();
    }
  };

  return (
    <Section title="התראות במייל">
      <Card className="space-y-3 text-sm">
        {!status ? (
          error ? (
            <ErrorBox error={error} />
          ) : (
            <Loading />
          )
        ) : status.configured ? (
          <>
            <p>
              המיילים נשלחים מהכתובת <span dir="ltr" className="font-medium">{status.from}</span> לכל מי שבפוטנציאל: כשמכרז נפתח, וכשהוא נסגר, מתבטל או שתוצאתו
              מבוטלת. כל משתמש יכול לכבות אותם בפרופיל.
            </p>
            <p className="text-gray-600">
              {status.lastSentAt ? `נשלח לאחרונה: ${fmtDateTime(status.lastSentAt)}` : 'עוד לא נשלחו התראות.'}
              {status.pending > 0 && ` · ממתינים לשליחה: ${status.pending}`}
              {status.failed > 0 && ` · נכשלו בשבוע האחרון: ${status.failed}`}
            </p>
            {status.lastError && (status.pending > 0 || status.failed > 0) && (
              <p className="rounded-xl bg-amber-50 px-3 py-2 text-amber-800">שגיאה אחרונה: {status.lastError}</p>
            )}
            <Button kind="secondary" busy={testing} onClick={() => void sendTest()}>
              שליחת מייל בדיקה אליי
            </Button>
            {test && <p className={`rounded-xl px-3 py-2 ${test.ok ? 'bg-emerald-50 text-emerald-800' : 'bg-red-50 text-red-700'}`}>{test.msg}</p>}
          </>
        ) : (
          <>
            <p className="font-medium">שליחת מיילים עוד לא מוגדרת.</p>
            <p className="text-gray-600">
              כדי להפעיל: ב-Cloudflare, בהגדרות ה-Worker תחת Variables and Secrets, מוסיפים שני משתנים מסוג Secret:{' '}
              <code dir="ltr">SMTP_USER</code> עם כתובת ה-Gmail ששולחת, ו-<code dir="ltr">SMTP_PASSWORD</code> עם סיסמת אפליקציה של החשבון הזה.
            </p>
          </>
        )}
      </Card>
    </Section>
  );
}

function ListCard({ title, kind, items, onChange }: { title: string; kind: ListKind; items: ListItem[]; onChange: (l: Lists) => void }) {
  const [value, setValue] = useState('');
  const { busy, run } = useAction();
  const add = () =>
    run('add', async () => {
      onChange(await api<Lists>('POST', '/api/admin/lists', { kind, value }));
      setValue('');
    });
  return (
    <Card className="space-y-3">
      <h3 className="font-semibold">{title}</h3>
      <div className="flex flex-wrap gap-2">
        {items.map((i) => (
          <span key={i.id} className="inline-flex items-center gap-1 rounded-full bg-gray-100 py-1 pe-1 ps-3 text-sm">
            {i.value}
            <button
              aria-label={`מחיקת ${i.value}`}
              className="rounded-full px-1.5 text-gray-400 hover:bg-gray-200 hover:text-gray-700"
              onClick={() =>
                confirm(`למחוק את "${i.value}"? מי שכבר רשום עם הערך הזה ישמור עליו.`) &&
                void run('del', async () => onChange(await api<Lists>('DELETE', `/api/admin/lists/${i.id}`)))
              }
            >
              ×
            </button>
          </span>
        ))}
      </div>
      <form
        className="flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (value.trim()) void add();
        }}
      >
        <Input value={value} placeholder={`הוסף ${title}`} maxLength={80} onChange={(e) => setValue(e.target.value)} />
        <Button type="submit" kind="secondary" busy={busy === 'add'}>
          הוסף
        </Button>
      </form>
    </Card>
  );
}

function DutyTypes({ types, onChange }: { types: DutyType[]; onChange: (l: Lists) => void }) {
  const [drafts, setDrafts] = useState<Record<number, { name: string; price: string }>>({});
  const [newName, setNewName] = useState('');
  const [newPrice, setNewPrice] = useState('');
  const { busy, run } = useAction();
  const draft = (t: DutyType) => drafts[t.id] ?? { name: t.name, price: t.openingPrice === null ? '' : String(t.openingPrice) };
  const dirty = (t: DutyType) => {
    const d = draft(t);
    return d.name !== t.name || d.price !== (t.openingPrice === null ? '' : String(t.openingPrice));
  };

  return (
    <Card className="space-y-2">
      <div className="hidden grid-cols-[1fr_8rem_9rem_6rem] gap-3 px-1 text-sm text-gray-500 sm:grid">
        <span>שם</span>
        <span>מחיר פתיחה</span>
        <span>פעיל</span>
        <span />
      </div>
      {types.map((t) => {
        const d = draft(t);
        return (
          <div key={t.id} className="grid grid-cols-2 items-center gap-3 border-b border-gray-100 py-2 sm:grid-cols-[1fr_8rem_9rem_6rem]">
            <Input className="col-span-2 sm:col-span-1" value={d.name} onChange={(e) => setDrafts({ ...drafts, [t.id]: { ...d, name: e.target.value } })} />
            <Input
              type="number"
              min={0}
              step={1}
              placeholder="חסר"
              className={d.price === '' ? 'border-amber-400' : ''}
              value={d.price}
              onChange={(e) => setDrafts({ ...drafts, [t.id]: { ...d, price: e.target.value } })}
            />
            <Switch
              checked={t.active}
              label={t.active ? 'פעיל' : 'לא פעיל'}
              onChange={(v) => void run(`active-${t.id}`, async () => onChange(await api<Lists>('PATCH', `/api/admin/duty-types/${t.id}`, { active: v })))}
            />
            <Button
              kind="secondary"
              disabled={!dirty(t)}
              busy={busy === `save-${t.id}`}
              onClick={() =>
                void run(
                  `save-${t.id}`,
                  async () => {
                    onChange(await api<Lists>('PATCH', `/api/admin/duty-types/${t.id}`, { name: d.name, openingPrice: d.price === '' ? null : Number(d.price) }));
                    const { [t.id]: _, ...rest } = drafts;
                    setDrafts(rest);
                  },
                  'נשמר',
                )
              }
            >
              שמירה
            </Button>
          </div>
        );
      })}
      <form
        className="grid grid-cols-2 items-center gap-3 pt-2 sm:grid-cols-[1fr_8rem_9rem_6rem]"
        onSubmit={(e) => {
          e.preventDefault();
          void run(
            'add',
            async () => {
              onChange(await api<Lists>('POST', '/api/admin/duty-types', { name: newName, openingPrice: newPrice === '' ? null : Number(newPrice) }));
              setNewName('');
              setNewPrice('');
            },
            'נוסף סוג תורנות',
          );
        }}
      >
        <Input className="col-span-2 sm:col-span-1" required placeholder="סוג תורנות חדש" value={newName} onChange={(e) => setNewName(e.target.value)} />
        <Input type="number" min={0} step={1} placeholder="מחיר פתיחה" value={newPrice} onChange={(e) => setNewPrice(e.target.value)} />
        <span />
        <Button type="submit" busy={busy === 'add'}>
          הוסף
        </Button>
      </form>
    </Card>
  );
}
