import { useCallback, useEffect, useMemo, useState } from 'react';
import type { AdminAuction, AdminUser, Lists, Me, PoolCandidate } from '../../../shared/types';
import { api } from '../../api';
import { fmtCountdown, fmtDateTime, fmtNum, fmtRange, fromLocalInput, METHOD_LABEL, toLocalInput } from '../../format';
import { Badge, Button, Card, Chip, Empty, ErrorBox, Field, Input, Loading, Modal, PageTitle, Select, TextArea, useAction, useToast } from '../../ui';

export function AdminAuctions({ me }: { me: Me }) {
  const [auctions, setAuctions] = useState<AdminAuction[] | null>(null);
  const [lists, setLists] = useState<Lists | null>(null);
  const [users, setUsers] = useState<AdminUser[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<'open' | 'closed'>('open');
  const [creating, setCreating] = useState(false);

  const load = useCallback(async () => {
    try {
      const [a, l, u] = await Promise.all([
        api<AdminAuction[]>('GET', '/api/admin/auctions'),
        api<Lists>('GET', '/api/lists'),
        api<AdminUser[]>('GET', '/api/admin/users'),
      ]);
      setAuctions(a);
      setLists(l);
      setUsers(u.filter((x) => x.status === 'active'));
    } catch (e) {
      setError(e instanceof Error ? e.message : 'שגיאה');
    }
  }, []);

  useEffect(() => {
    void load();
    const t = setInterval(() => document.visibilityState === 'visible' && void load(), 30_000);
    return () => clearInterval(t);
  }, [load]);

  if (!auctions || !lists) return error ? <ErrorBox error={error} /> : <Loading />;
  const open = auctions.filter((a) => a.status === 'open');
  const closed = auctions.filter((a) => a.status !== 'open');
  const shown = tab === 'open' ? open : closed;

  return (
    <div className="space-y-5">
      <PageTitle action={!creating && <Button onClick={() => setCreating(true)}>+ מכרז חדש</Button>}>ניהול מכרזים</PageTitle>
      {creating && (
        <NewAuction
          lists={lists}
          users={users}
          onCancel={() => setCreating(false)}
          onCreated={() => {
            setCreating(false);
            void load();
          }}
        />
      )}
      <div className="inline-flex rounded-xl bg-gray-100 p-1 text-sm">
        {(['open', 'closed'] as const).map((t) => (
          <button key={t} onClick={() => setTab(t)} className={`rounded-lg px-4 py-1.5 ${tab === t ? 'bg-white font-medium shadow-sm' : 'text-gray-600'}`}>
            {t === 'open' ? `פתוחים (${open.length})` : `סגורים (${closed.length})`}
          </button>
        ))}
      </div>
      {shown.length === 0 ? (
        <Empty>{tab === 'open' ? 'אין מכרזים פתוחים.' : 'אין עדיין מכרזים סגורים.'}</Empty>
      ) : (
        <div className="grid gap-4 lg:grid-cols-2">
          {shown.map((a) => (
            <AuctionCard key={a.id} a={a} me={me} users={users} onChange={load} />
          ))}
        </div>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ new auction

function NewAuction({ lists, users, onCancel, onCreated }: { lists: Lists; users: AdminUser[]; onCancel: () => void; onCreated: () => void }) {
  const toast = useToast();
  const types = lists.dutyTypes.filter((d) => d.active);
  const [dutyTypeId, setDutyTypeId] = useState<number>(types[0]?.id ?? 0);
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [dutyStart, setDutyStart] = useState('');
  const [dutyEnd, setDutyEnd] = useState('');
  const [deadline, setDeadline] = useState(toLocalInput(new Date(Date.now() + 24 * 3600_000)));
  const [branches, setBranches] = useState<string[]>([]);
  const [ranks, setRanks] = useState<string[]>([]);
  const [statuses, setStatuses] = useState<string[]>([]);
  const [candidates, setCandidates] = useState<PoolCandidate[] | null>(null);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const { busy, run } = useAction();
  const type = types.find((t) => t.id === dutyTypeId);

  const toggle = (list: string[], set: (v: string[]) => void, v: string) => set(list.includes(v) ? list.filter((x) => x !== v) : [...list, v]);

  const preview = () =>
    run('preview', async () => {
      const c = await api<PoolCandidate[]>('POST', '/api/admin/pool-preview', { dutyTypeId, branches, ranks, statuses });
      setCandidates(c);
      setSelected(new Set(c.filter((x) => !x.exempt).map((x) => x.userId)));
    });

  // Anyone active can be added by hand, even outside the criteria (except the exempt).
  const extra = users.filter((u) => !candidates?.some((c) => c.userId === u.id));
  const addManually = (id: number) => {
    const u = users.find((x) => x.id === id);
    if (!u || !candidates) return;
    const exempt = u.exemptions.some((e) => e.dutyTypeId === dutyTypeId && e.status === 'approved');
    if (exempt) return toast(`${u.fullName} פטור מסוג התורנות הזה`, 'error');
    setCandidates([
      ...candidates,
      { userId: u.id, name: u.fullName, branch: u.branch, rank: u.rank, serviceStatus: u.serviceStatus, bankrupt: u.bankruptSince !== null, exempt: false },
    ]);
    setSelected(new Set([...selected, u.id]));
  };

  const pool = candidates?.filter((c) => selected.has(c.userId)) ?? [];
  const bankrupt = pool.filter((c) => c.bankrupt);

  const publish = () =>
    run('publish', async () => {
      const r = await api<{ id: string; forced: boolean }>('POST', '/api/admin/auctions', {
        dutyTypeId,
        title: title || type?.name,
        description,
        dutyStart: fromLocalInput(dutyStart),
        dutyEnd: fromLocalInput(dutyEnd),
        deadline: fromLocalInput(deadline),
        poolUserIds: pool.map((c) => c.userId),
      });
      toast(r.forced ? 'היה פושט רגל בפוטנציאל: התורנות שובצה אוטומטית' : 'המכרז נפתח');
      onCreated();
    });

  return (
    <Card className="space-y-5 border-emerald-200">
      <div className="flex items-center justify-between">
        <h2 className="text-lg font-semibold">מכרז חדש</h2>
        <Button kind="ghost" onClick={onCancel}>
          ביטול
        </Button>
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="סוג תורנות">
          <Select value={dutyTypeId} onChange={(e) => setDutyTypeId(Number(e.target.value))} options={types.map((t) => ({ value: t.id, label: t.name }))} />
        </Field>
        <Field label="כותרת" hint="ריק = שם הסוג">
          <Input value={title} maxLength={120} placeholder={type?.name} onChange={(e) => setTitle(e.target.value)} />
        </Field>
      </div>
      {type && type.openingPrice === null && <ErrorBox error="לסוג הזה אין מחיר פתיחה. קבע אותו במסך ההגדרות לפני שפותחים מכרז." />}
      {type && type.openingPrice !== null && <p className="text-sm text-gray-500">מחיר פתיחה: {fmtNum(type.openingPrice)} שיבולים</p>}
      <Field label="תיאור">
        <TextArea value={description} maxLength={2000} onChange={(e) => setDescription(e.target.value)} />
      </Field>
      <div className="grid gap-4 sm:grid-cols-3">
        <Field label="תחילת ביצוע">
          <Input type="datetime-local" value={dutyStart} onChange={(e) => setDutyStart(e.target.value)} />
        </Field>
        <Field label="סיום ביצוע (רשות)">
          <Input type="datetime-local" value={dutyEnd} onChange={(e) => setDutyEnd(e.target.value)} />
        </Field>
        <Field label="מועד אחרון להצעות">
          <Input type="datetime-local" required value={deadline} onChange={(e) => setDeadline(e.target.value)} />
        </Field>
      </div>

      <div className="space-y-3 rounded-xl bg-gray-50 p-4">
        <p className="text-sm font-medium">פוטנציאל: מי יכול לבצע? (בלי בחירה = כולם)</p>
        <Criteria label="ענף" options={lists.branches.map((b) => b.value)} value={branches} onToggle={(v) => toggle(branches, setBranches, v)} />
        <Criteria label="דרגה" options={lists.ranks.map((b) => b.value)} value={ranks} onToggle={(v) => toggle(ranks, setRanks, v)} />
        <Criteria label="סטטוס שירות" options={lists.statuses.map((b) => b.value)} value={statuses} onToggle={(v) => toggle(statuses, setStatuses, v)} />
        <Button kind="secondary" busy={busy === 'preview'} onClick={() => void preview()}>
          הצג את הפוטנציאל
        </Button>
      </div>

      {candidates && (
        <div className="space-y-3">
          <p className="text-sm font-medium">
            {pool.length} אנשים בפוטנציאל {pool.length < 2 && <span className="text-red-600">(צריך לפחות שניים)</span>}
          </p>
          <div className="grid gap-1 sm:grid-cols-2">
            {candidates.map((c) => (
              <label key={c.userId} className={`flex items-center gap-2 rounded-lg px-2 py-1.5 text-sm ${c.exempt ? 'text-gray-400' : 'hover:bg-gray-50'}`}>
                <input
                  type="checkbox"
                  disabled={c.exempt}
                  checked={selected.has(c.userId)}
                  onChange={(e) => {
                    const s = new Set(selected);
                    if (e.target.checked) s.add(c.userId);
                    else s.delete(c.userId);
                    setSelected(s);
                  }}
                  className="h-4 w-4 accent-emerald-600"
                />
                <span>{c.name}</span>
                <span className="text-gray-400">{[c.branch, c.rank].filter(Boolean).join(' · ')}</span>
                {c.exempt && <Badge>פטור</Badge>}
                {c.bankrupt && <Badge tone="red">פושט רגל</Badge>}
              </label>
            ))}
          </div>
          {extra.length > 0 && (
            <div className="max-w-xs">
              <Select
                value=""
                placeholder="+ הוספת אדם נוסף"
                options={extra.map((u) => ({ value: u.id, label: u.fullName }))}
                onChange={(e) => e.target.value && addManually(Number(e.target.value))}
              />
            </div>
          )}
          {bankrupt.length > 0 && (
            <p className="rounded-xl bg-red-50 px-3 py-2 text-sm text-red-700">
              יש בפוטנציאל פושט רגל ({bankrupt.map((b) => b.name).join(', ')}). לא ייפתח מכרז: התורנות תשובץ מיד לפושט הרגל הוותיק ביותר, במחיר
              הייחוס.
            </p>
          )}
          <Button busy={busy === 'publish'} disabled={pool.length < 2 || !type || type.openingPrice === null || !deadline} onClick={() => void publish()}>
            פרסום ואישור הפוטנציאל
          </Button>
        </div>
      )}
    </Card>
  );
}

function Criteria({ label, options, value, onToggle }: { label: string; options: string[]; value: string[]; onToggle: (v: string) => void }) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <span className="w-24 text-sm text-gray-500">{label}</span>
      {options.map((o) => (
        <Chip key={o} selected={value.includes(o)} onClick={() => onToggle(o)}>
          {o}
        </Chip>
      ))}
    </div>
  );
}

// ------------------------------------------------------------------ auction card

function whatsappText(a: AdminAuction): string {
  const link = `${window.location.origin}/`;
  return [
    `נפתח מכרז חדש בשוק התורנויות: ${a.title} (${a.dutyTypeName})`,
    a.dutyStart ? `ביצוע: ${fmtRange(a.dutyStart, a.dutyEnd)}` : '',
    `מועד אחרון להצעות: ${fmtDateTime(a.deadline)}`,
    `להגשת הצעה: ${link}`,
  ]
    .filter(Boolean)
    .join('\n');
}

function AuctionCard({ a, me, users, onChange }: { a: AdminAuction; me: Me; users: AdminUser[]; onChange: () => Promise<void> }) {
  const toast = useToast();
  const { busy, run } = useAction();
  const [editing, setEditing] = useState(false);
  const [voiding, setVoiding] = useState(false);
  const isAdmin = me.role === 'admin';
  const allBid = a.pool.length > 0 && a.pool.every((p) => p.hasBid);
  const msLeft = Date.parse(a.deadline) - Date.now();
  const sortedPool = useMemo(
    () => [...a.pool].sort((x, y) => (x.bid ?? Infinity) - (y.bid ?? Infinity) || Number(y.hasBid) - Number(x.hasBid)),
    [a.pool],
  );

  const act = (key: string, path: string, body: unknown, msg: string) =>
    run(
      key,
      async () => {
        await api('POST', path, body);
        await onChange();
      },
      msg,
    );

  return (
    <Card className="space-y-3">
      <div className="flex items-start justify-between gap-2">
        <div>
          <h3 className="text-lg font-semibold">{a.title}</h3>
          <div className="flex flex-wrap items-center gap-2 text-sm text-gray-500">
            <Badge>{a.dutyTypeName}</Badge>
            {a.dutyStart && <span>ביצוע: {fmtRange(a.dutyStart, a.dutyEnd)}</span>}
          </div>
        </div>
        {a.status === 'open' ? (
          <Badge tone={msLeft < 3600_000 ? 'amber' : 'blue'}>{msLeft > 0 ? `נסגר בעוד ${fmtCountdown(msLeft)}` : 'בסגירה'}</Badge>
        ) : a.status === 'void' ? (
          <Badge tone="red">התוצאה בוטלה</Badge>
        ) : a.status === 'cancelled' ? (
          <Badge>בוטל</Badge>
        ) : (
          <Badge tone="green">{a.method ? METHOD_LABEL[a.method] : 'סגור'}</Badge>
        )}
      </div>
      {a.description && <p className="whitespace-pre-line text-sm text-gray-600">{a.description}</p>}

      {a.status === 'open' ? (
        <p className="text-sm">
          הצעה נמוכה: <b>{a.lowest === null ? 'אין' : fmtNum(a.lowest)}</b> · הגישו {a.bidCount} מתוך {a.pool.length} · מועד אחרון {fmtDateTime(a.deadline)}
        </p>
      ) : a.status !== 'cancelled' ? (
        <p className="text-sm">
          זוכה: <b>{a.winnerName}</b> · {fmtNum(a.price)} שיבולים · {fmtDateTime(a.closedAt)}
        </p>
      ) : (
        <p className="text-sm text-gray-500">{a.note}</p>
      )}
      {a.status === 'void' && a.note && <p className="text-sm text-red-600">סיבה: {a.note}</p>}

      <details className="rounded-xl bg-gray-50 px-3 py-2 text-sm">
        <summary className="cursor-pointer text-gray-600">פוטנציאל ({a.pool.length})</summary>
        <ul className="mt-2 grid gap-1 sm:grid-cols-2">
          {sortedPool.map((p) => (
            <li key={p.userId} className="flex items-center gap-2">
              <span className={p.hasBid ? 'text-emerald-600' : 'text-gray-300'}>{p.hasBid ? '✓' : '○'}</span>
              <span>{p.name}</span>
              {isAdmin && p.bid !== null && (
                <span className="rounded-md bg-white px-1.5 text-xs font-semibold text-gray-700">
                  {fmtNum(p.bid)}
                  {p.source === 'auto' && ' · אוטו'}
                </span>
              )}
              {p.userId === a.winnerId && <span className="text-xs text-emerald-700">זוכה</span>}
            </li>
          ))}
        </ul>
        {!isAdmin && <p className="mt-2 text-xs text-gray-400">רק מנהל רואה את סכומי ההצעות.</p>}
      </details>

      <p className="text-xs text-gray-400">נפתח על ידי {a.createdByName ?? '—'} · {fmtDateTime(a.createdAt)}</p>

      <div className="flex flex-wrap gap-2">
        {a.status === 'open' && (
          <>
            <Button
              kind="secondary"
              onClick={() =>
                navigator.clipboard
                  .writeText(whatsappText(a))
                  .then(() => toast('ההודעה הועתקה. אפשר להדביק בווטסאפ.'))
                  .catch(() => toast('ההעתקה נכשלה', 'error'))
              }
            >
              העתקת הודעה לווטסאפ
            </Button>
            <Button kind="secondary" onClick={() => setEditing(true)}>
              עריכת פוטנציאל
            </Button>
            <Button
              kind="secondary"
              disabled={!allBid}
              title={allBid ? '' : 'אפשר לסגור מוקדם רק אחרי שכולם הגישו'}
              busy={busy === 'close'}
              onClick={() => confirm('לסגור את המכרז עכשיו?') && void act('close', `/api/admin/auctions/${a.id}/close`, undefined, 'המכרז נסגר')}
            >
              סגירה עכשיו
            </Button>
            <Button
              kind="danger"
              busy={busy === 'cancel'}
              onClick={() => confirm('לבטל את המכרז? לא יהיו העברות.') && void act('cancel', `/api/admin/auctions/${a.id}/cancel`, undefined, 'המכרז בוטל')}
            >
              ביטול מכרז
            </Button>
          </>
        )}
        {a.status === 'closed' && (
          <Button kind="danger" onClick={() => setVoiding(true)}>
            ביטול תוצאה
          </Button>
        )}
      </div>

      {editing && <EditPool a={a} users={users} onClose={() => setEditing(false)} onSaved={onChange} />}
      {voiding && (
        <VoidDialog
          busy={busy === 'void'}
          onClose={() => setVoiding(false)}
          onConfirm={(note) => void act('void', `/api/admin/auctions/${a.id}/void`, { note }, 'התוצאה בוטלה והתנועות הוחזרו').then((ok) => ok && setVoiding(false))}
        />
      )}
    </Card>
  );
}

function EditPool({ a, users, onClose, onSaved }: { a: AdminAuction; users: AdminUser[]; onClose: () => void; onSaved: () => Promise<void> }) {
  const [remove, setRemove] = useState<Set<number>>(new Set());
  const [add, setAdd] = useState<number[]>([]);
  const { busy, run } = useAction();
  const candidates = users.filter(
    (u) => !a.pool.some((p) => p.userId === u.id) && !add.includes(u.id) && !u.exemptions.some((e) => e.dutyTypeId === a.dutyTypeId && e.status === 'approved'),
  );
  const finalSize = a.pool.length - remove.size + add.length;
  return (
    <Modal title="עריכת פוטנציאל" onClose={onClose}>
      <div className="space-y-4">
        <p className="text-sm text-gray-600">מי שמוסר, ההצעה שלו נמחקת. מי שנוסף יכול להציע, וההצעה האוטומטית שלו נכנסת. העריכה לא מפעילה שיבוץ כפוי.</p>
        <ul className="space-y-1">
          {a.pool.map((p) => (
            <li key={p.userId} className="flex items-center justify-between text-sm">
              <span className={remove.has(p.userId) ? 'text-gray-400 line-through' : ''}>{p.name}</span>
              <Button
                kind="ghost"
                onClick={() => {
                  const s = new Set(remove);
                  if (s.has(p.userId)) s.delete(p.userId);
                  else s.add(p.userId);
                  setRemove(s);
                }}
              >
                {remove.has(p.userId) ? 'החזרה' : 'הסרה'}
              </Button>
            </li>
          ))}
          {add.map((id) => (
            <li key={id} className="flex items-center justify-between text-sm text-emerald-700">
              <span>+ {users.find((u) => u.id === id)?.fullName}</span>
              <Button kind="ghost" onClick={() => setAdd(add.filter((x) => x !== id))}>
                ביטול
              </Button>
            </li>
          ))}
        </ul>
        {candidates.length > 0 && (
          <Select value="" placeholder="+ הוספת אדם" options={candidates.map((u) => ({ value: u.id, label: u.fullName }))} onChange={(e) => e.target.value && setAdd([...add, Number(e.target.value)])} />
        )}
        {finalSize < 2 && <ErrorBox error="בפוטנציאל צריכים להישאר לפחות שני אנשים" />}
        <Button
          disabled={finalSize < 2 || (remove.size === 0 && add.length === 0)}
          busy={busy === 'save'}
          onClick={() =>
            void run(
              'save',
              async () => {
                await api('POST', `/api/admin/auctions/${a.id}/pool`, { add, remove: [...remove] });
                await onSaved();
                onClose();
              },
              'הפוטנציאל עודכן',
            )
          }
        >
          שמירה
        </Button>
      </div>
    </Modal>
  );
}

function VoidDialog({ busy, onClose, onConfirm }: { busy: boolean; onClose: () => void; onConfirm: (note: string) => void }) {
  const [note, setNote] = useState('');
  return (
    <Modal title="ביטול תוצאה" onClose={onClose}>
      <div className="space-y-4">
        <p className="text-sm text-gray-600">כל העברות השיבולים של המכרז הזה יתהפכו, והפעולה תירשם ביומן עם השם שלך.</p>
        <Field label="סיבה">
          <Input value={note} maxLength={300} onChange={(e) => setNote(e.target.value)} />
        </Field>
        <Button kind="danger" busy={busy} disabled={!note.trim()} onClick={() => onConfirm(note)}>
          ביטול התוצאה
        </Button>
      </div>
    </Modal>
  );
}
