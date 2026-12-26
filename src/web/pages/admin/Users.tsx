import { useCallback, useEffect, useState } from 'react';
import type { AdminUser, Lists, Me, PendingVerification, Role, UserStatus } from '../../../shared/types';
import { api, download } from '../../api';
import { fmtDateTime, fmtNum, ROLE_LABEL, STATUS_LABEL } from '../../format';
import { optionsOf } from '../../TransferList';
import { Badge, Button, Card, Chip, Empty, ErrorBox, Field, Input, Loading, Modal, PageTitle, Section, Select, TextArea, useAction } from '../../ui';

type Dim = 'branch' | 'rank' | 'serviceStatus' | 'status';
type UserFilters = Record<Dim, string> & { q: string };
const DIMS: Dim[] = ['branch', 'rank', 'serviceStatus', 'status'];
/** Counting people is the point, so the list starts with active members only; who left or was rejected is one pick away. */
const DEFAULT_FILTERS: UserFilters = { branch: '', rank: '', serviceStatus: '', status: 'active', q: '' };
const STATUS_ORDER: UserStatus[] = ['active', 'left', 'rejected'];

const dimOf = (u: AdminUser, d: Dim): string | null => (d === 'status' ? u.status : u[d]);
/** Written out, so Tailwind keeps them: 3 to 5 filters across on a wide screen. */
const FILTER_COLS: Record<number, string> = { 3: 'lg:grid-cols-3', 4: 'lg:grid-cols-4', 5: 'lg:grid-cols-5' };

/** Every filter but `skip`: so the number beside an option is how many rows picking it would show. */
function matches(u: AdminUser, f: UserFilters, skip?: Dim) {
  const q = f.q.trim();
  return DIMS.every((d) => d === skip || !f[d] || dimOf(u, d) === f[d]) && (!q || `${u.fullName} ${u.email} ${u.branch ?? ''}`.includes(q));
}

function FacetSelect({
  users,
  filters,
  dim,
  order,
  all,
  label = (v) => v,
  onPick,
}: {
  users: AdminUser[];
  filters: UserFilters;
  dim: Dim;
  order: string[];
  all: string;
  label?: (v: string) => string;
  onPick: (value: string) => void;
}) {
  const base = users.filter((u) => matches(u, filters, dim));
  const options = optionsOf(
    order,
    users.map((u) => dimOf(u, dim)),
  ).map((o) => ({ value: o.value, label: `${label(o.value)} (${base.filter((u) => dimOf(u, dim) === o.value).length})` }));
  return <Select aria-label={all} value={filters[dim]} placeholder={`${all} (${base.length})`} options={options} onChange={(e) => onPick(e.target.value)} />;
}

export function AdminUsers({ me }: { me: Me }) {
  const [users, setUsers] = useState<AdminUser[] | null>(null);
  const [lists, setLists] = useState<Lists | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<AdminUser | null>(null);
  const [adjusting, setAdjusting] = useState<AdminUser | null>(null);
  const [filters, setFilters] = useState<UserFilters>(DEFAULT_FILTERS);
  const { busy, run } = useAction();

  const load = useCallback(async () => {
    try {
      const [u, l] = await Promise.all([api<AdminUser[]>('GET', '/api/admin/users'), api<Lists>('GET', '/api/lists')]);
      setUsers(u);
      setLists(l);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'שגיאה');
    }
  }, []);
  useEffect(() => void load(), [load]);

  if (!users || !lists) return error ? <ErrorBox error={error} /> : <Loading />;
  const typeName = (id: number) => lists.dutyTypes.find((d) => d.id === id)?.name ?? '';
  const pending = users.filter((u) => u.status === 'pending');
  const listed = users.filter((u) => u.status !== 'pending');
  const shown = listed.filter((u) => matches(u, filters));
  const hasInactive = listed.some((u) => u.status !== 'active');
  const filtered = DIMS.some((d) => filters[d] !== DEFAULT_FILTERS[d]) || !!filters.q.trim();
  const pick = (patch: Partial<UserFilters>) => setFilters((f) => ({ ...f, ...patch }));
  const facet = { users: listed, filters };
  const isAdmin = me.role === 'admin';
  // A duty officer sees only their own branch: no branch filter or column.
  const filterCols = (isAdmin ? 1 : 0) + 3 + (hasInactive ? 1 : 0);
  const columns = ['שם', ...(isAdmin ? ['ענף'] : []), 'דרגה', 'סטטוס שירות', 'פטורים', 'יתרה', 'תורנויות', 'הרשאה', ''];

  const post = (key: string, path: string, body: unknown, msg: string) =>
    run(
      key,
      async () => {
        await api('POST', path, body);
        await load();
      },
      msg,
    );

  const roleOf = (u: AdminUser) =>
    isAdmin && u.status === 'active' ? (
      <Select
        value={u.role}
        options={(Object.keys(ROLE_LABEL) as Role[]).map((r) => ({ value: r, label: ROLE_LABEL[r] }))}
        onChange={(e) => void post(`role-${u.id}`, `/api/admin/users/${u.id}/role`, { role: e.target.value }, 'ההרשאה עודכנה')}
        className="min-w-40"
      />
    ) : (
      ROLE_LABEL[u.role]
    );
  const exemptionsOf = (u: AdminUser, narrow: boolean) => (
    <>
      <div className={`flex flex-wrap gap-1 ${narrow ? 'max-w-44' : ''}`}>
        {u.exemptions.map((e) => (
          <Badge key={e.dutyTypeId} tone={e.status === 'approved' ? 'gray' : 'amber'}>
            {typeName(e.dutyTypeId)}
          </Badge>
        ))}
      </div>
      {u.exemptionNote && (
        <p className={`mt-1 text-xs text-gray-500 ${narrow ? 'line-clamp-2 max-w-44' : ''}`} title={u.exemptionNote}>
          {u.exemptionNote}
        </p>
      )}
    </>
  );
  const actionsOf = (u: AdminUser, prominent = false) =>
    u.status === 'active' && (
      <div className="flex flex-wrap gap-0.5">
        <Button kind={prominent ? 'secondary' : 'ghost'} size="sm" onClick={() => setEditing(u)}>
          עריכה
        </Button>
        <Button kind="ghost" size="sm" onClick={() => setAdjusting(u)}>
          תיקון יתרה
        </Button>
        <Button
          kind="ghost"
          size="sm"
          className="text-red-600"
          onClick={() =>
            confirm(`לסמן את ${u.fullName} כעוזב? היתרה (${fmtNum(u.balance)}) תחזור לבנק והוא יוסר ממכרזים פתוחים.`) &&
            void post(`leave-${u.id}`, `/api/admin/users/${u.id}/leave`, {}, 'סומן כעוזב')
          }
        >
          עזיבה
        </Button>
      </div>
    );

  return (
    <div className="space-y-8">
      <PageTitle
        subtitle={isAdmin ? undefined : `האנשים של ענף ${me.branch ?? '—'}, כולל מי שנרשם לענף ומחכה לאישור.`}
        action={
          <Button kind="secondary" busy={busy === 'csv'} onClick={() => void run('csv', () => download('/api/admin/export/users.csv', 'users.csv'))}>
            ייצוא ל-CSV
          </Button>
        }
      >
        משתמשים
      </PageTitle>

      <Section title={`ממתינים לאישור (${pending.length})`}>
        {pending.length === 0 ? (
          <Empty>אין בקשות חדשות.</Empty>
        ) : (
          <div className="grid gap-4 md:grid-cols-2">
            {pending.map((u) => (
              <PendingCard
                key={u.id}
                u={u}
                lists={lists}
                busy={busy}
                lockBranch={!isAdmin}
                onApprove={(v) => void post(`approve-${u.id}`, `/api/admin/users/${u.id}/approve`, v, `${v.fullName} אושר וקיבל 100 שיבולים`)}
                onReject={() => confirm(`לדחות את ${u.fullName}?`) && void post(`reject-${u.id}`, `/api/admin/users/${u.id}/reject`, {}, 'הבקשה נדחתה')}
              />
            ))}
          </div>
        )}
      </Section>

      <AwaitingEmail />

      <Section
        title={`רשימת המשתמשים (${shown.length})`}
        action={
          filtered && (
            <button type="button" className="text-sm text-gray-500 hover:underline" onClick={() => setFilters(DEFAULT_FILTERS)}>
              ניקוי סינון
            </button>
          )
        }
      >
        <div className={`grid grid-cols-2 gap-2 sm:grid-cols-3 ${FILTER_COLS[filterCols]}`}>
          {isAdmin && (
            <FacetSelect {...facet} dim="branch" all="כל הענפים" order={lists.branches.map((x) => x.value)} onPick={(branch) => pick({ branch })} />
          )}
          <FacetSelect {...facet} dim="rank" all="כל הדרגות" order={lists.ranks.map((x) => x.value)} onPick={(rank) => pick({ rank })} />
          <FacetSelect
            {...facet}
            dim="serviceStatus"
            all="כל סטטוסי השירות"
            order={lists.statuses.map((x) => x.value)}
            onPick={(serviceStatus) => pick({ serviceStatus })}
          />
          {hasInactive && (
            <FacetSelect
              {...facet}
              dim="status"
              all="כולל לא פעילים"
              order={STATUS_ORDER}
              label={(v) => STATUS_LABEL[v as UserStatus]}
              onPick={(status) => pick({ status })}
            />
          )}
          <Input aria-label="חיפוש" placeholder="חיפוש שם או מייל" value={filters.q} onChange={(e) => pick({ q: e.target.value })} />
        </div>
        <div className="space-y-3 lg:hidden">
          {shown.map((u) => (
            <Card key={u.id} className={`space-y-2 ${u.status !== 'active' ? 'text-gray-400' : ''}`}>
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="font-medium">{u.fullName}</p>
                  <p className="truncate text-xs text-gray-400" dir="ltr">
                    {u.email}
                  </p>
                </div>
                <div className="shrink-0 text-end">
                  <p className={`font-semibold ${u.bankruptSince ? 'text-red-600' : ''}`}>{fmtNum(u.balance)} שיבולים</p>
                  <p className="text-xs text-gray-400">{u.duties} תורנויות</p>
                </div>
              </div>
              <p className="text-sm text-gray-600">{[isAdmin ? u.branch : null, u.rank, u.serviceStatus].filter(Boolean).join(' · ')}</p>
              {(u.exemptions.length > 0 || u.exemptionNote) && <div>{exemptionsOf(u, false)}</div>}
              <div className="flex flex-wrap items-center gap-2 text-sm">
                {u.status !== 'active' && <Badge>{STATUS_LABEL[u.status]}</Badge>}
                <span className="text-gray-500">הרשאה:</span>
                {roleOf(u)}
              </div>
              {actionsOf(u, true)}
            </Card>
          ))}
          {shown.length === 0 && <Empty>אין משתמשים שמתאימים לסינון.</Empty>}
        </div>
        <Card className="hidden overflow-x-auto p-0 sm:p-0 lg:block">
          <table className="w-full min-w-[860px] text-sm">
            <thead className="bg-gray-50 text-gray-500">
              <tr>
                {columns.map((h) => (
                  <th key={h} className="px-2 py-2 text-start font-medium">
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {shown.length === 0 && (
                <tr>
                  <td colSpan={columns.length} className="p-6 text-center text-gray-400">
                    אין משתמשים שמתאימים לסינון.
                  </td>
                </tr>
              )}
              {shown.map((u) => (
                <tr key={u.id} className={u.status !== 'active' ? 'text-gray-400' : ''}>
                  <td className="px-2 py-2">
                    <p className="font-medium">{u.fullName}</p>
                    <p className="text-xs text-gray-400" dir="ltr">
                      {u.email}
                    </p>
                    {u.status !== 'active' && <Badge>{STATUS_LABEL[u.status]}</Badge>}
                  </td>
                  {isAdmin && <td className="px-2 py-2">{u.branch}</td>}
                  <td className="px-2 py-2">{u.rank}</td>
                  <td className="px-2 py-2">{u.serviceStatus}</td>
                  <td className="px-2 py-2">{exemptionsOf(u, true)}</td>
                  <td className={`px-2 py-2 font-semibold ${u.bankruptSince ? 'text-red-600' : ''}`}>{fmtNum(u.balance)}</td>
                  <td className="px-2 py-2">{u.duties}</td>
                  <td className="px-2 py-2">{roleOf(u)}</td>
                  <td className="px-2 py-2">{actionsOf(u)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
        {!isAdmin && <p className="text-xs text-gray-500">רק מנהל יכול לשנות הרשאות או להעביר אדם לענף אחר. כל השאר, כולל שמות ופרטים, אפשר לערוך.</p>}
      </Section>

      {editing && <EditUser u={editing} lists={lists} lockBranch={!isAdmin} onClose={() => setEditing(null)} onSaved={load} />}
      {adjusting && <AdjustBalance u={adjusting} onClose={() => setAdjusting(null)} onSaved={load} />}
    </div>
  );
}

/** Everything staff can set about a person: details and exemptions. */
interface UserValues {
  fullName: string;
  branch: string;
  rank: string;
  serviceStatus: string;
  exemptionNote: string;
  exemptionDutyTypeIds: number[];
}

const valuesOf = (u: AdminUser, approvedOnly: boolean): UserValues => ({
  fullName: u.fullName,
  branch: u.branch ?? '',
  rank: u.rank ?? '',
  serviceStatus: u.serviceStatus ?? '',
  exemptionNote: u.exemptionNote,
  exemptionDutyTypeIds: u.exemptions.filter((e) => !approvedOnly || e.status === 'approved').map((e) => e.dutyTypeId),
});

function UserFields({
  v,
  onChange,
  lists,
  types,
  noteLabel,
  noteHint,
  typesHint,
  highlight,
  lockBranch,
}: {
  v: UserValues;
  onChange: (v: UserValues) => void;
  lists: Lists;
  types: { id: number; name: string }[];
  noteLabel: string;
  noteHint?: string;
  typesHint: string;
  /** The person wrote exemptions: the exemption part stands out, so it gets read before approving. */
  highlight?: boolean;
  /** A duty officer: moving someone to another branch is for an admin. */
  lockBranch?: boolean;
}) {
  const set = (patch: Partial<UserValues>) => onChange({ ...v, ...patch });
  const opts = (items: { value: string }[]) => items.map((i) => ({ value: i.value, label: i.value }));
  const ex = v.exemptionDutyTypeIds;
  return (
    <>
      <Field label="שם מלא">
        <Input value={v.fullName} maxLength={80} onChange={(e) => set({ fullName: e.target.value })} />
      </Field>
      <div className="grid gap-3 sm:grid-cols-3">
        <Field label="ענף" hint={lockBranch ? 'רק מנהל משנה ענף' : undefined}>
          <Select
            options={opts(lists.branches.some((b) => b.value === v.branch) ? lists.branches : [...lists.branches, { value: v.branch }])}
            value={v.branch}
            disabled={lockBranch}
            onChange={(e) => set({ branch: e.target.value })}
          />
        </Field>
        <Field label="דרגה">
          <Select options={opts(lists.ranks)} value={v.rank} onChange={(e) => set({ rank: e.target.value })} />
        </Field>
        <Field label="סטטוס שירות">
          <Select options={opts(lists.statuses)} value={v.serviceStatus} onChange={(e) => set({ serviceStatus: e.target.value })} />
        </Field>
      </div>
      <div className={highlight ? 'space-y-3 rounded-xl bg-amber-50 p-3' : 'space-y-3'}>
        <Field label={noteLabel} hint={noteHint}>
          <TextArea value={v.exemptionNote} maxLength={500} rows={2} onChange={(e) => set({ exemptionNote: e.target.value })} />
        </Field>
        <div className="space-y-2">
          <p className="text-sm font-medium text-gray-700">סוגי תורנויות שהוא פטור מהם</p>
          <div className="flex flex-wrap gap-2">
            {types.map((d) => (
              <Chip
                key={d.id}
                selected={ex.includes(d.id)}
                onClick={() => set({ exemptionDutyTypeIds: ex.includes(d.id) ? ex.filter((x) => x !== d.id) : [...ex, d.id] })}
              >
                {d.name}
              </Chip>
            ))}
          </div>
          <p className="text-xs text-gray-500">{typesHint}</p>
        </div>
      </div>
    </>
  );
}

/** A request to join: every detail can be corrected before approving, in the same step. */
function PendingCard({
  u,
  lists,
  busy,
  lockBranch,
  onApprove,
  onReject,
}: {
  u: AdminUser;
  lists: Lists;
  busy: string | null;
  lockBranch: boolean;
  onApprove: (v: UserValues) => void;
  onReject: () => void;
}) {
  const [v, setV] = useState<UserValues>(() => valuesOf(u, false));
  return (
    <Card className="space-y-3">
      <div>
        <p className="font-semibold">{u.fullName}</p>
        <p className="text-sm text-gray-500" dir="ltr">
          {u.email}
        </p>
      </div>
      <UserFields
        v={v}
        onChange={setV}
        lists={lists}
        types={lists.dutyTypes.filter((d) => d.active)}
        noteLabel="פטורים"
        noteHint={u.exemptionNote ? 'מה שהמשתמש כתב בהרשמה. אפשר לתקן או להוסיף.' : 'המשתמש לא כתב פטורים. אפשר להוסיף כאן.'}
        typesHint="פטור כללי בלי סוג נשאר בטקסט, ומופיע ליד השם כשבוחרים משתתפים למכרז."
        highlight={!!u.exemptionNote}
        lockBranch={lockBranch}
      />
      <div className="flex gap-2">
        <Button busy={busy === `approve-${u.id}`} disabled={!v.fullName.trim()} onClick={() => onApprove(v)}>
          אישור
        </Button>
        <Button kind="danger" busy={busy === `reject-${u.id}`} onClick={onReject}>
          דחייה
        </Button>
      </div>
    </Card>
  );
}

function EditUser({
  u,
  lists,
  lockBranch,
  onClose,
  onSaved,
}: {
  u: AdminUser;
  lists: Lists;
  lockBranch: boolean;
  onClose: () => void;
  onSaved: () => Promise<void>;
}) {
  const [v, setV] = useState<UserValues>(() => valuesOf(u, true));
  const { busy, run } = useAction();
  return (
    <Modal title={`עריכה: ${u.fullName}`} onClose={onClose}>
      <div className="space-y-4">
        <UserFields
          v={v}
          onChange={setV}
          lists={lists}
          types={lists.dutyTypes}
          noteLabel="פטורים, כפי שנכתבו"
          typesHint="שינוי כאן משפיע על מכרזים חדשים בלבד."
          lockBranch={lockBranch}
        />
        <Button
          busy={busy === 'save'}
          disabled={!v.fullName.trim()}
          onClick={() =>
            void run(
              'save',
              async () => {
                await api('PATCH', `/api/admin/users/${u.id}`, v);
                await onSaved();
                onClose();
              },
              'נשמר',
            )
          }
        >
          שמירה
        </Button>
      </div>
    </Modal>
  );
}

function AdjustBalance({ u, onClose, onSaved }: { u: AdminUser; onClose: () => void; onSaved: () => Promise<void> }) {
  const [amount, setAmount] = useState('');
  const [note, setNote] = useState('');
  const { busy, run } = useAction();
  const value = Number(amount);
  return (
    <Modal title={`תיקון יתרה: ${u.fullName}`} onClose={onClose}>
      <div className="space-y-4">
        <p className="text-sm text-gray-600">יתרה נוכחית: {fmtNum(u.balance)}. התיקון נרשם ביומן עם השם שלך והסיבה.</p>
        <Field label="סכום" hint="חיובי מוסיף, שלילי מוריד">
          <Input type="number" step="0.01" value={amount} onChange={(e) => setAmount(e.target.value)} />
        </Field>
        <Field label="סיבה (חובה)">
          <Input value={note} maxLength={300} onChange={(e) => setNote(e.target.value)} />
        </Field>
        <Button
          busy={busy === 'save'}
          disabled={!amount || !value || !note.trim()}
          onClick={() =>
            void run(
              'save',
              async () => {
                await api('POST', `/api/admin/users/${u.id}/adjust`, { amount: value, note });
                await onSaved();
                onClose();
              },
              'היתרה עודכנה',
            )
          }
        >
          אישור התיקון
        </Button>
      </div>
    </Modal>
  );
}

/**
 * People who signed up with email and have not verified it yet. Shown only when there are some: who they are, what
 * happened to their verification email, and a way to confirm the address by hand for someone you know.
 */
function AwaitingEmail() {
  const [rows, setRows] = useState<PendingVerification[]>([]);
  const { busy, run } = useAction();
  const load = useCallback(() => api<PendingVerification[]>('GET', '/api/admin/verifications').then(setRows).catch(() => {}), []);
  useEffect(() => void load(), [load]);
  if (rows.length === 0) return null;

  const status = (r: PendingVerification) =>
    r.lastResult === 'sent'
      ? `מייל אימות נשלח ${fmtDateTime(r.lastSentAt)}`
      : r.lastResult === 'refused'
        ? `שרת המייל דחה את הכתובת: ${r.lastError ?? ''}`
        : r.lastResult === 'failed'
          ? `שליחת המייל נכשלה: ${r.lastError ?? ''}`
          : 'עוד לא נשלח מייל';

  return (
    <Section title={`ממתינים לאימות מייל (${rows.length})`}>
      <p className="-mt-2 text-sm text-gray-500">
        נרשמו עם אימייל וסיסמה ועוד לא פתחו את קישור האימות. אם המייל לא מגיע למישהו שאתה מכיר, אפשר לאשר את הכתובת שלו ידנית, והוא ימשיך להרשמה.
      </p>
      <Card className="divide-y divide-gray-100 p-0 sm:p-0">
        {rows.map((r) => (
          <div key={r.authUid} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-sm">
            <div className="min-w-0 space-y-0.5">
              <p dir="ltr" className="text-start font-medium">
                {r.email}
              </p>
              <p className={r.lastResult === 'failed' || r.lastResult === 'refused' ? 'text-red-700' : 'text-gray-500'}>
                {status(r)}
                {r.attempts > 1 && ` · ${r.attempts} ניסיונות`}
              </p>
            </div>
            <Button
              size="sm"
              kind="secondary"
              busy={busy === r.authUid}
              onClick={() =>
                confirm(`לאשר את ${r.email} בלי מייל? כדאי רק אם אתה יודע שזו הכתובת של מי שנרשם.`) &&
                void run(
                  r.authUid,
                  async () => {
                    await api('POST', `/api/admin/verifications/${encodeURIComponent(r.authUid)}/verify`);
                    await load();
                  },
                  'הכתובת אושרה. אחרי רענון הוא ימשיך להרשמה.',
                )
              }
            >
              אישור ידני
            </Button>
          </div>
        ))}
      </Card>
    </Section>
  );
}
