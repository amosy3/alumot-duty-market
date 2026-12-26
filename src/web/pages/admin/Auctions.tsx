import { useCallback, useEffect, useMemo, useState } from 'react';
import type { AdminAuction, AdminUser, HandoverView, Lists, Me, PoolEntry, PoolList } from '../../../shared/types';
import { api } from '../../api';
import { fmtCountdown, fmtDateTime, fmtNum, fmtRange, fromLocalInput, METHOD_LABEL, SEAT_METHOD_LABEL, toLocalInput } from '../../format';
import { PoolListsManager, SavedListsBar } from '../../PoolLists';
import { PriceGraph } from '../../PriceGraph';
import { orderOf, type Person, toPeople, TransferList } from '../../TransferList';
import { Badge, Button, Card, Empty, ErrorBox, Field, Input, Loading, Modal, PageTitle, Select, TextArea, useAction, useToast } from '../../ui';

export function AdminAuctions({ me }: { me: Me }) {
  const [auctions, setAuctions] = useState<AdminAuction[] | null>(null);
  const [lists, setLists] = useState<Lists | null>(null);
  const [users, setUsers] = useState<AdminUser[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<'open' | 'closed'>('open');
  const [creating, setCreating] = useState(false);
  const [poolLists, setPoolLists] = useState<PoolList[]>([]);
  const [managing, setManaging] = useState(false);

  const load = useCallback(async () => {
    try {
      const [a, l, u, p] = await Promise.all([
        api<AdminAuction[]>('GET', '/api/admin/auctions'),
        api<Lists>('GET', '/api/lists'),
        api<AdminUser[]>('GET', '/api/admin/users'),
        api<PoolList[]>('GET', '/api/admin/pool-lists'),
      ]);
      setAuctions(a);
      setLists(l);
      setUsers(u.filter((x) => x.status === 'active'));
      setPoolLists(p);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'שגיאה');
    }
  }, []);
  const reloadPoolLists = useCallback(async () => setPoolLists(await api<PoolList[]>('GET', '/api/admin/pool-lists')), []);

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
      <PageTitle
        subtitle={
          me.role === 'admin'
            ? undefined
            : `המכרזים של ענף ${me.branch ?? '—'}. מכרזים אחרים שיש בהם אנשים מהענף מוצגים לצפייה בלבד.`
        }
        action={
          <div className="flex flex-wrap justify-end gap-2">
            <Button kind="secondary" onClick={() => setManaging(true)}>
              רשימות פוטנציאל
            </Button>
            {!creating && <Button onClick={() => setCreating(true)}>+ מכרז חדש</Button>}
          </div>
        }
      >
        ניהול מכרזים
      </PageTitle>
      {managing && (
        <PoolListsManager
          lists={poolLists}
          users={users}
          meta={lists}
          branch={me.role === 'admin' ? null : me.branch}
          onClose={() => setManaging(false)}
          onSaved={reloadPoolLists}
        />
      )}
      {creating && (
        <NewAuction
          me={me}
          lists={lists}
          users={users}
          poolLists={poolLists}
          onPoolListsChanged={reloadPoolLists}
          onManage={() => setManaging(true)}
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
            <AuctionCard key={a.id} a={a} me={me} users={users} lists={lists} poolLists={poolLists} onPoolListsChanged={reloadPoolLists} onChange={load} />
          ))}
        </div>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ participants

/** People exempt from this duty type in the pool: shown by name, included only when staff confirm. */
function ExemptWarning({ names, confirmed, onConfirm, onRemove }: { names: string[]; confirmed: boolean; onConfirm: (v: boolean) => void; onRemove: () => void }) {
  if (!names.length) return null;
  return (
    <div className="space-y-2 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
      <p>
        <b>פטורים מסוג התורנות הזה:</b> {names.join(', ')}. כדאי לבדוק את הפטור שלהם לפני שמכניסים אותם.
      </p>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <label className="flex cursor-pointer items-center gap-2">
          <input type="checkbox" className="h-4 w-4 accent-amber-600" checked={confirmed} onChange={(e) => onConfirm(e.target.checked)} />
          הפטור לא חל כאן, לכלול אותם בכל זאת
        </label>
        <button type="button" className="text-amber-800 underline" onClick={onRemove}>
          הוצאתם מהרשימה
        </button>
      </div>
    </div>
  );
}

/** People in the new pool who cannot win: they pay their share, but cannot bid, be drawn or be forced. */
function NoWinPicker({ pool, value, seats, onChange }: { pool: Person[]; value: Set<number>; seats: number; onChange: (v: Set<number>) => void }) {
  const marked = pool.filter((p) => value.has(p.id));
  const options = pool.filter((p) => !value.has(p.id)).map((p) => ({ value: p.id, label: p.name }));
  return (
    <div className="space-y-2 rounded-xl bg-gray-50 p-3">
      <p className="font-medium">לא יכולים לזכות (רשות)</p>
      <p className="text-xs text-gray-500">
        מי שמסומן נשאר בפוטנציאל ומשלם את חלקו לזוכה, אבל לא מגיש הצעה, לא עולה בהגרלה ולא משובץ בשיבוץ כפוי. למשל בגלל אילוץ אישי, או דד-ליין
        קרוב. אפשר לסמן ולבטל גם אחרי הפרסום, כל עוד המכרז פתוח.
      </p>
      {marked.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {marked.map((p) => (
            <span key={p.id} className="inline-flex items-center gap-1 rounded-full bg-white px-3 py-1 text-sm shadow-sm">
              {p.name}
              <button
                type="button"
                aria-label={`ביטול הסימון של ${p.name}`}
                className="px-1 text-gray-400 hover:text-gray-700"
                onClick={() => onChange(new Set([...value].filter((id) => id !== p.id)))}
              >
                ×
              </button>
            </span>
          ))}
        </div>
      )}
      {options.length > 0 && (
        <Select value="" onChange={(e) => e.target.value && onChange(new Set([...value, Number(e.target.value)]))} placeholder="סימון מישהו מהפוטנציאל…" options={options} />
      )}
      {pool.length > 0 && pool.length - marked.length < seats && (
        <ErrorBox error={seats > 1 ? `צריך להשאיר בפוטנציאל לפחות ${seats} שיכולים לזכות` : 'צריך להשאיר בפוטנציאל לפחות מי שיכול לזכות'} />
      )}
    </div>
  );
}

function BankruptWarning({ names, seats }: { names: string[]; seats: number }) {
  if (!names.length) return null;
  return (
    <p className="rounded-xl bg-red-50 px-3 py-2 text-sm text-red-700">
      יש בפוטנציאל פושט רגל ({names.join(', ')}).{' '}
      {names.length < seats
        ? `${names.length === 1 ? 'הוא ישובץ' : 'הם ישובצו'} מראש לאחד המקומות, והמכרז ייפתח על השאר. בסגירה ${names.length === 1 ? 'הוא יקבל' : 'הם יקבלו'} אותו סכום כמו שאר המבצעים.`
        : seats > 1
          ? 'לא ייפתח מכרז: כל המקומות ישובצו מיד לפושטי הרגל, הוותיק קודם, במחיר הייחוס.'
          : 'לא ייפתח מכרז: התורנות תשובץ מיד לפושט הרגל הוותיק ביותר, במחיר הייחוס.'}
    </p>
  );
}

// ------------------------------------------------------------------ a bid, corrected by staff

function EditBid({ a, p, onClose, onSaved }: { a: AdminAuction; p: PoolEntry; onClose: () => void; onSaved: () => Promise<void> | void }) {
  const [amount, setAmount] = useState(String(p.bid ?? ''));
  const [reason, setReason] = useState('');
  const { busy, run } = useAction();
  const n = Number(amount);
  const valid = /^\d+$/.test(amount.trim()) && (a.openingPrice === null || n <= a.openingPrice) && n !== p.bid;
  const save = (remove: boolean) =>
    run(
      remove ? 'remove' : 'save',
      async () => {
        await api('PUT', `/api/admin/auctions/${a.id}/bids/${p.userId}`, { amount: remove ? null : n, reason });
        await onSaved();
        onClose();
      },
      remove ? 'ההצעה הוסרה' : 'ההצעה עודכנה',
    );
  return (
    <Modal title={`ההצעה של ${p.name}`} onClose={onClose}>
      <div className="space-y-4">
        <p className="text-sm text-gray-700">
          ההצעה עכשיו: <b>{fmtNum(p.bid)}</b>
          {p.source === 'auto' && ' (הצעה אוטומטית מהפרופיל)'}
        </p>
        {p.source === 'auto' && (
          <p className="rounded-xl bg-amber-50 px-3 py-2 text-xs text-amber-800">
            ההצעה האוטומטית נשארת בפרופיל ותוגש שוב במכרזים הבאים מהסוג הזה, עד שישנו אותה שם.
          </p>
        )}
        <Field label="סכום חדש" hint={a.openingPrice !== null ? `עד מחיר הפתיחה, ${fmtNum(a.openingPrice)}. אפשר גם להעלות.` : undefined}>
          <Input inputMode="numeric" value={amount} onChange={(e) => setAmount(e.target.value)} />
        </Field>
        <Field label="סיבה" hint="נשמרת ביומן של המכרז, ומוצגת למציע ליד ההצעה.">
          <Input value={reason} maxLength={300} onChange={(e) => setReason(e.target.value)} placeholder="למשל: הציע בטעות וביקש לתקן" />
        </Field>
        <p className="text-xs text-gray-500">אחרי הסרה אפשר להגיש הצעה חדשה בכל סכום עד מחיר הפתיחה.</p>
        <div className="flex flex-wrap gap-2">
          <Button disabled={!valid || !reason.trim()} busy={busy === 'save'} onClick={() => void save(false)}>
            שמירת הסכום
          </Button>
          <Button kind="danger" disabled={!reason.trim()} busy={busy === 'remove'} onClick={() => void save(true)}>
            הסרת ההצעה
          </Button>
        </div>
      </div>
    </Modal>
  );
}

// ------------------------------------------------------------------ new auction

function NewAuction({
  me,
  lists,
  users,
  poolLists,
  onPoolListsChanged,
  onManage,
  onCancel,
  onCreated,
}: {
  me: Me;
  lists: Lists;
  users: AdminUser[];
  poolLists: PoolList[];
  onPoolListsChanged: () => Promise<void>;
  onManage: () => void;
  onCancel: () => void;
  onCreated: () => void;
}) {
  const toast = useToast();
  const types = lists.dutyTypes.filter((d) => d.active);
  const [dutyTypeId, setDutyTypeId] = useState<number>(types[0]?.id ?? 0);
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [dutyStart, setDutyStart] = useState('');
  const [dutyEnd, setDutyEnd] = useState('');
  const [deadline, setDeadline] = useState(toLocalInput(new Date(Date.now() + 24 * 3600_000)));
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const { busy, run } = useAction();
  const type = types.find((t) => t.id === dutyTypeId);
  const defaultPrice = (t?: { openingPrice: number | null }) => (t?.openingPrice === null || t?.openingPrice === undefined ? '' : String(t.openingPrice));
  const [openingPrice, setOpeningPrice] = useState(() => defaultPrice(types[0]));
  const priceValid = /^\d+$/.test(openingPrice.trim());
  // An admin picks the auction's branch ('' = the whole organization), and only its people can be picked. A duty
  // officer's auctions are in their own branch, and they only see its people anyway.
  const admin = me.role === 'admin';
  const [branch, setBranch] = useState('');
  const branchOptions = useMemo(() => {
    const known = lists.branches.map((b) => b.value);
    const more = [...new Set(users.map((u) => u.branch).filter((b): b is string => !!b && !known.includes(b)))];
    return [{ value: '', label: 'כלל הארגון' }, ...[...known, ...more].map((b) => ({ value: b, label: `ענף ${b}` }))];
  }, [lists.branches, users]);
  const people = useMemo(() => toPeople(admin && branch ? users.filter((u) => u.branch === branch) : users, dutyTypeId), [admin, branch, users, dutyTypeId]);
  const [allowExempt, setAllowExempt] = useState(false);
  const [noWin, setNoWin] = useState<Set<number>>(new Set());
  const [seatsText, setSeatsText] = useState('1');
  const seats = Number(seatsText);
  const seatsValid = Number.isInteger(seats) && seats >= 1 && seats <= 10;
  const wanted = seatsValid ? seats : 1;
  const minPool = Math.max(2, wanted + 1);

  // Switching the duty type can make people already picked exempt: they stay, under the exemption warning.
  const changeType = (id: number) => {
    setDutyTypeId(id);
    setOpeningPrice(defaultPrice(types.find((t) => t.id === id)));
    setAllowExempt(false);
  };

  // Nobody picked = everyone who is not exempt, like the old site.
  const everyone = !people.some((p) => selected.has(p.id));
  const pool = everyone ? people.filter((p) => !p.exempt) : people.filter((p) => selected.has(p.id));
  const exemptInPool = pool.filter((p) => p.exempt);
  const noWinInPool = pool.filter((p) => noWin.has(p.id));
  const able = pool.length - noWinInPool.length;

  const publish = () =>
    run('publish', async () => {
      const r = await api<{ id: string; forced: boolean }>('POST', '/api/admin/auctions', {
        ...(admin ? { branch: branch || null } : {}),
        dutyTypeId,
        title: title || type?.name,
        description,
        dutyStart: fromLocalInput(dutyStart),
        dutyEnd: fromLocalInput(dutyEnd),
        deadline: fromLocalInput(deadline),
        openingPrice: Number(openingPrice),
        poolUserIds: pool.map((p) => p.id),
        seats: wanted,
        allowExempt: exemptInPool.length > 0 && allowExempt,
        noWinUserIds: noWinInPool.map((p) => p.id),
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
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Field label="סוג תורנות">
          <Select value={dutyTypeId} onChange={(e) => changeType(Number(e.target.value))} options={types.map((t) => ({ value: t.id, label: t.name }))} />
        </Field>
        <Field label="כותרת" hint="ריק = שם הסוג">
          <Input value={title} maxLength={120} placeholder={type?.name} onChange={(e) => setTitle(e.target.value)} />
        </Field>
        <Field
          label="מחיר פתיחה (שיבולים)"
          hint={`הסכום המקסימלי שאפשר להציע. ${
            type?.openingPrice === null || type?.openingPrice === undefined
              ? 'לסוג הזה אין מחיר ברירת מחדל. מנהל יכול לקבוע אחד במסך ההגדרות.'
              : openingPrice.trim() === String(type.openingPrice)
                ? 'ברירת המחדל של הסוג. שינוי כאן חל רק על המכרז הזה.'
                : `ברירת המחדל של הסוג: ${fmtNum(type.openingPrice)}. השינוי חל רק על המכרז הזה.`
          }`}
        >
          <Input type="number" inputMode="numeric" min={0} step={1} value={openingPrice} onChange={(e) => setOpeningPrice(e.target.value)} />
        </Field>
        <Field
          label="מספר זוכים"
          hint={
            !seatsValid
              ? 'מספר שלם בין 1 ל-10.'
              : seats > 1
                ? `${seats} ההצעות הנמוכות זוכות, וכל המבצעים מקבלים את הגבוהה מביניהן. כל אחד בפוטנציאל, גם המבצעים, משלם חלק שווה על כל מקום שאינו שלו.`
                : 'כמה אנשים צריך לתורנות הזו.'
          }
        >
          <Input
            type="number"
            inputMode="numeric"
            min={1}
            max={10}
            step={1}
            value={seatsText}
            className={seatsValid ? '' : 'border-red-400'}
            onChange={(e) => setSeatsText(e.target.value)}
          />
        </Field>
      </div>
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

      {admin ? (
        <Field
          label="ענף המכרז"
          hint={
            branch
              ? `אחראי התורנויות של ענף ${branch} ינהל אותו, ואפשר לצרף רק אנשים מהענף.`
              : 'מכרז לכמה ענפים: רק מנהל מנהל אותו, ואחראי התורנויות רואים אותו בלי לשנות, אם יש בו אנשים שלהם.'
          }
        >
          <div className="sm:max-w-xs">
            <Select
              value={branch}
              onChange={(e) => {
                setBranch(e.target.value);
                setAllowExempt(false);
              }}
              options={branchOptions}
            />
          </div>
        </Field>
      ) : (
        <p className="text-sm text-gray-600">המכרז ייפתח בענף {me.branch}, ואפשר לצרף אליו רק אנשים מהענף.</p>
      )}

      <div className="space-y-2">
        <div className="flex flex-wrap items-baseline justify-between gap-x-3">
          <p className="font-medium">בחירת משתתפים</p>
          <p className={`text-sm ${pool.length < minPool ? 'text-red-600' : 'text-gray-600'}`}>
            {everyone ? `לא נבחר אף אחד, אז כל ${pool.length} הזמינים ישתתפו` : `${pool.length} משתתפים`}
            {pool.length < minPool && (wanted > 1 ? ` · צריך לפחות ${minPool}: ${wanted} זוכים ומי שמשלם להם` : ' · צריך לפחות שניים')}
          </p>
        </div>
        <p className="text-xs text-gray-500">
          כדי להכניס קבוצה: סננו (למשל ענף ודרגה) ולחצו ״הוספת כל המסוננים״. אפשר לחזור על זה עם סינון אחר, ולהוציא אנשים או קבוצות באותה דרך. מי שפטור מסוג התורנות הזה מסומן בצהוב ולא נכנס בהוספה קבוצתית: אפשר להוסיף אותו בלחיצה עליו, ואז לאשר.
        </p>
        <SavedListsBar
          lists={poolLists}
          types={lists.dutyTypes}
          dutyTypeId={dutyTypeId}
          people={people}
          selected={selected}
          onLoad={(next) => {
            setSelected(next);
            setAllowExempt(false);
          }}
          onSaved={onPoolListsChanged}
          onManage={onManage}
        />
        <TransferList people={people} selected={selected} onChange={setSelected} order={orderOf(lists)} emptyChosen="לא נבחר אף אחד: כל הזמינים ישתתפו" />
      </div>
      <ExemptWarning
        names={exemptInPool.map((p) => p.name)}
        confirmed={allowExempt}
        onConfirm={setAllowExempt}
        onRemove={() => setSelected(new Set([...selected].filter((id) => !exemptInPool.some((p) => p.id === id))))}
      />
      <NoWinPicker pool={pool} value={noWin} seats={wanted} onChange={setNoWin} />
      <BankruptWarning names={pool.filter((p) => p.bankrupt && !noWin.has(p.id)).map((p) => p.name)} seats={wanted} />
      <Button
        busy={busy === 'publish'}
        disabled={
          !seatsValid || pool.length < minPool || able < wanted || !type || !priceValid || !deadline || (exemptInPool.length > 0 && !allowExempt)
        }
        onClick={() => void publish()}
      >
        {everyone ? `פרסום לכל הזמינים (${pool.length})` : `פרסום לנבחרים (${pool.length})`}
      </Button>
    </Card>
  );
}

// ------------------------------------------------------------------ auction card

function whatsappText(a: AdminAuction): string {
  const link = `${window.location.origin}/`;
  return [
    `נפתח מכרז חדש בבורסת התורנויות: ${a.title} (${a.dutyTypeName})`,
    a.seatsWanted > 1 ? `מספר זוכים: ${a.seatsWanted}. ${a.seatsWanted} ההצעות הנמוכות זוכות.` : '',
    a.dutyStart ? `ביצוע: ${fmtRange(a.dutyStart, a.dutyEnd)}` : '',
    `מועד אחרון להצעות: ${fmtDateTime(a.deadline)}`,
    `להגשת הצעה: ${link}`,
  ]
    .filter(Boolean)
    .join('\n');
}

function AuctionCard({
  a,
  me,
  users,
  lists,
  poolLists,
  onPoolListsChanged,
  onChange,
}: {
  a: AdminAuction;
  me: Me;
  users: AdminUser[];
  lists: Lists;
  poolLists: PoolList[];
  onPoolListsChanged: () => Promise<void>;
  onChange: () => Promise<void>;
}) {
  const toast = useToast();
  const { busy, run } = useAction();
  const [editing, setEditing] = useState(false);
  const [voiding, setVoiding] = useState(false);
  const [reassigning, setReassigning] = useState(false);
  const [bidOf, setBidOf] = useState<PoolEntry | null>(null);
  const [marking, setMarking] = useState(false);
  // Who still competes: may win and holds no place from publish.
  const forced = a.pool.filter((p) => p.forced);
  const able = a.pool.filter((p) => !p.noWin && !p.forced);
  const allBid = able.every((p) => p.hasBid) && (able.length > 0 || forced.length > 0);
  const several = a.seatsWanted > 1;
  // False: a duty officer sees it only because people of theirs are in it. Then it is read only, and lists only them.
  const manage = a.canManage;
  const winningNow = able
    .filter((p) => p.bid !== null)
    .map((p) => p.bid as number)
    .sort((x, y) => x - y)
    .slice(0, a.seatsWanted - forced.length);
  const winners = new Set(a.seats.map((s) => s.winnerId));
  const msLeft = Date.parse(a.deadline) - Date.now();
  const sortedPool = useMemo(
    () =>
      [...a.pool].sort(
        (x, y) =>
          Number(x.noWin) - Number(y.noWin) ||
          Number(y.forced) - Number(x.forced) ||
          (x.bid ?? Infinity) - (y.bid ?? Infinity) ||
          Number(y.hasBid) - Number(x.hasBid),
      ),
    [a.pool],
  );
  const unmark = (p: PoolEntry) =>
    confirm(`לבטל את הסימון של ${p.name}? הוא יוכל להציע, וההצעה האוטומטית שלו תיכנס אם הגדיר כזו.`) &&
    void run(
      `unmark-${p.userId}`,
      async () => {
        await api('PUT', `/api/admin/auctions/${a.id}/pool/${p.userId}`, { noWin: false });
        await onChange();
      },
      'הסימון בוטל',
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
            {(me.role === 'admin' || !manage) && <Badge tone={a.branch ? 'gray' : 'blue'}>{a.branch ? `ענף ${a.branch}` : 'כלל הארגון'}</Badge>}
            {several && <Badge tone="green">{a.seatsWanted} זוכים</Badge>}
            {a.dutyStart && <span>ביצוע: {fmtRange(a.dutyStart, a.dutyEnd)}</span>}
            {a.openingPrice !== null && <span>מחיר פתיחה (מקסימום): {fmtNum(a.openingPrice)}</span>}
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
      {!manage && (
        <p className="rounded-xl bg-sky-50 px-3 py-2 text-sm text-sky-900">
          לצפייה בלבד: {a.branch === null ? 'מכרז של כלל הארגון, ומנהל מנהל אותו.' : `מכרז של ענף ${a.branch}, והאחראי שלו מנהל אותו.`} מוצגים רק
          האנשים מהענף שלך.
        </p>
      )}

      {a.status === 'open' && !manage ? (
        <p className="text-sm">
          הצעה נמוכה: <b>{a.lowest === null ? 'אין' : fmtNum(a.lowest)}</b> · מועד אחרון {fmtDateTime(a.deadline)}
        </p>
      ) : a.status === 'open' ? (
        <p className="text-sm">
          {several ? 'הצעות זוכות כרגע' : 'הצעה נמוכה'}:{' '}
          <b>{several ? (winningNow.length ? winningNow.map((v) => fmtNum(v)).join(' · ') : 'אין') : a.lowest === null ? 'אין' : fmtNum(a.lowest)}</b> · הגישו{' '}
          {a.bidCount} מתוך {able.length}
          {a.pool.length - able.length - forced.length > 0 && ` (ועוד ${a.pool.length - able.length - forced.length} שלא יכולים לזכות)`} · מועד אחרון{' '}
          {fmtDateTime(a.deadline)}
          {forced.length > 0 && (
            <>
              <br />
              שובצו מראש (פשיטת רגל): <b>{forced.map((p) => p.name).join(', ')}</b> · ההצעות מתחרות על{' '}
              {a.seatsWanted - forced.length === 1 ? 'המקום הנותר' : `${a.seatsWanted - forced.length} המקומות הנותרים`}
            </>
          )}
        </p>
      ) : a.status !== 'cancelled' && several ? (
        <div className="space-y-1 text-sm">
          <p className="text-gray-600">
            {a.seats.length} מבצעים · כל אחד קיבל {fmtNum(a.seats[0]?.price)} שיבולים · {fmtDateTime(a.closedAt)}
          </p>
          <ul className="space-y-0.5">
            {a.seats.map((s) => (
              <li key={s.seat}>
                <b className={a.status === 'void' ? 'line-through' : ''}>{s.winnerName}</b>
                {s.method !== 'auction' && ` (${SEAT_METHOD_LABEL[s.method]})`}
                {a.status === 'closed' && s.holderId !== s.winnerId && (
                  <>
                    {' '}
                    · מבצע אחרי העברה: <b>{s.holderName}</b>
                  </>
                )}
              </li>
            ))}
          </ul>
          {a.status === 'closed' && a.note && <p className="text-amber-700">{a.note}</p>}
        </div>
      ) : a.status !== 'cancelled' ? (
        <p className="text-sm">
          זוכה: <b>{a.seats[0]?.winnerName ?? '—'}</b> · {fmtNum(a.seats[0]?.price)} שיבולים · {fmtDateTime(a.closedAt)}
          {a.status === 'closed' && a.seats[0] && a.seats[0].holderId !== a.seats[0].winnerId && (
            <>
              {' '}
              · מבצע אחרי העברה: <b>{a.seats[0].holderName}</b>
            </>
          )}
        </p>
      ) : (
        <p className="text-sm text-gray-500">{a.note}</p>
      )}
      {a.status === 'void' && a.note && <p className="text-sm text-red-600">סיבה: {a.note}</p>}
      {a.handovers.length > 0 && (
        <Handovers
          a={a}
          busy={busy}
          readOnly={!manage}
          onUndo={(h) =>
            confirm(`לבטל את ההעברה מ${h.fromName} ל${h.toName}? התורנות וכל השיבולים שעברו יחזרו.`) &&
            void act(`undo-${h.id}`, `/api/admin/handovers/${h.id}/undo`, undefined, 'ההעברה בוטלה')
          }
          onCancel={(h) => void act(`cancel-${h.id}`, `/api/handovers/${h.id}/cancel`, undefined, 'ההצעה בוטלה')}
        />
      )}

      <details className="rounded-xl bg-gray-50 px-3 py-2 text-sm">
        <summary className="cursor-pointer text-gray-600">
          {manage ? `פוטנציאל (${a.pool.length})` : `האנשים שלך בפוטנציאל (${a.pool.length} מתוך ${a.poolSize})`}
        </summary>
        <ul className="mt-2 grid gap-1 sm:grid-cols-2">
          {sortedPool.map((p) => (
            <li key={p.userId} className="flex flex-wrap items-center gap-2">
              <span className={p.hasBid || p.forced ? 'text-emerald-600' : 'text-gray-300'}>{p.noWin ? '–' : p.forced ? '★' : p.hasBid ? '✓' : '○'}</span>
              <span className={p.noWin ? 'text-gray-500' : ''}>{p.name}</span>
              {p.bid !== null && (
                <span className="rounded-md bg-white px-1.5 text-xs font-semibold text-gray-700">
                  {fmtNum(p.bid)}
                  {p.source === 'auto' && ' · אוטו'}
                </span>
              )}
              {manage && a.status === 'open' && p.bid !== null && (
                <button type="button" className="text-xs text-emerald-700 underline" onClick={() => setBidOf(p)}>
                  עריכה
                </button>
              )}
              {p.exemptOk && <Badge tone="amber">פטור, צורף באישור</Badge>}
              {p.forced && <Badge tone="green">שובץ מראש: פשיטת רגל</Badge>}
              {p.noWin && <Badge>לא יכול לזכות</Badge>}
              {p.noWin && (p.noWinNote || p.noWinByName) && (
                <span className="text-xs text-gray-500">{[p.noWinNote, p.noWinByName && `סימן: ${p.noWinByName}`].filter(Boolean).join(' · ')}</span>
              )}
              {manage && a.status === 'open' && p.noWin && (
                <button type="button" className="text-xs text-emerald-700 underline" disabled={busy === `unmark-${p.userId}`} onClick={() => unmark(p)}>
                  ביטול הסימון
                </button>
              )}
              {winners.has(p.userId) && <span className="text-xs text-emerald-700">זוכה</span>}
            </li>
          ))}
        </ul>
        {manage && a.status === 'open' && (
          <button type="button" className="mt-2 text-sm text-emerald-700 underline" onClick={() => setMarking(true)}>
            סימון מי שלא יכול לזכות
          </button>
        )}
      </details>
      {marking && <NoWinDialog a={a} onClose={() => setMarking(false)} onSaved={onChange} />}
      {a.bidChanges.length > 0 && (
        <details className="rounded-xl bg-amber-50 px-3 py-2 text-sm">
          <summary className="cursor-pointer text-amber-800">שינויים שהצוות עשה בהצעות ({a.bidChanges.length})</summary>
          <ul className="mt-2 space-y-1">
            {a.bidChanges.map((c, i) => (
              <li key={i}>
                <span className="text-xs text-gray-500">{fmtDateTime(c.at)}</span> ·{' '}
                {c.newAmount === null
                  ? `ההצעה של ${c.userName} (${fmtNum(c.oldAmount)}${c.oldSource === 'auto' ? ', אוטומטית' : ''}) הוסרה`
                  : `ההצעה של ${c.userName} שונתה מ-${fmtNum(c.oldAmount)} ל-${fmtNum(c.newAmount)}`}{' '}
                על ידי {c.byName}. סיבה: {c.reason}
              </li>
            ))}
          </ul>
        </details>
      )}
      {bidOf && <EditBid a={a} p={bidOf} onClose={() => setBidOf(null)} onSaved={onChange} />}

      {(a.status === 'open' || a.method === 'auction') && <PriceGraph auctionId={a.id} />}

      <p className="text-xs text-gray-400">נפתח על ידי {a.createdByName ?? '—'} · {fmtDateTime(a.createdAt)}</p>

      {manage && (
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
                title={allBid ? '' : 'אפשר לסגור מוקדם רק אחרי שכל מי שיכול לזכות הגיש'}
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
            <>
              <Button kind="secondary" onClick={() => setReassigning(true)}>
                העברה למישהו אחר
              </Button>
              <Button kind="danger" onClick={() => setVoiding(true)}>
                ביטול תוצאה
              </Button>
            </>
          )}
        </div>
      )}

      {editing && (
        <EditPool
          a={a}
          users={users}
          lists={lists}
          poolLists={poolLists}
          onPoolListsChanged={onPoolListsChanged}
          onClose={() => setEditing(false)}
          onSaved={onChange}
        />
      )}
      {reassigning && (
        <ReassignDialog
          a={a}
          users={users}
          inBranch={me.role !== 'admin'}
          busy={busy === 'reassign'}
          onClose={() => setReassigning(false)}
          onConfirm={(userId, seat) =>
            void act('reassign', `/api/admin/auctions/${a.id}/reassign`, { userId, seat }, 'התורנות הועברה').then((ok) => ok && setReassigning(false))
          }
        />
      )}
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

/** Mark someone in an open auction's pool as unable to win it. */
function NoWinDialog({ a, onClose, onSaved }: { a: AdminAuction; onClose: () => void; onSaved: () => Promise<void> }) {
  const [userId, setUserId] = useState('');
  const [note, setNote] = useState('');
  const { busy, run } = useAction();
  const able = a.pool.filter((p) => !p.noWin);
  const chosen = able.find((p) => String(p.userId) === userId);
  const options = able.map((p) => ({ value: p.userId, label: `${p.name}${p.bid !== null ? ` · הציע ${fmtNum(p.bid)}` : ''}` }));
  const lastOne = able.length <= a.seatsWanted;
  return (
    <Modal title="סימון: לא יכול לזכות" onClose={onClose}>
      <div className="space-y-4">
        <p className="text-sm text-gray-600">
          מי שמסומן נשאר בפוטנציאל ומשלם את חלקו לזוכה כשהמכרז נסגר. הוא לא יכול להציע, לא עולה בהגרלה אם אין הצעות, ולא יכול לקבל את
          התורנות בהעברה. הוא יראה באתר שסומן, בלי הסיבה.
        </p>
        <Field label="מי">
          <Select value={userId} onChange={(e) => setUserId(e.target.value)} placeholder="בחירה" options={options} />
        </Field>
        <Field label="סיבה (רשות, רק הצוות רואה)">
          <Input value={note} maxLength={300} placeholder="למשל: אילוץ אישי, דד-ליין קרוב" onChange={(e) => setNote(e.target.value)} />
        </Field>
        {chosen && chosen.bid !== null && (
          <p className="text-sm text-amber-700">ההצעה שלו ({fmtNum(chosen.bid)}) תימחק, והמחיקה תירשם בשינויים שהצוות עשה בהצעות.</p>
        )}
        {chosen?.forced && <p className="text-sm text-amber-700">הוא שובץ מראש כי היה בפשיטת רגל. הסימון יחזיר את המקום שלו למכרז.</p>}
        {lastOne && (
          <ErrorBox error={a.seatsWanted > 1 ? `צריך להשאיר בפוטנציאל לפחות ${a.seatsWanted} שיכולים לזכות` : 'צריך להשאיר בפוטנציאל לפחות מי שיכול לזכות'} />
        )}
        <div className="flex gap-2">
          <Button
            busy={busy === 'mark'}
            disabled={!chosen || lastOne}
            onClick={() =>
              chosen &&
              void run(
                'mark',
                async () => {
                  await api('PUT', `/api/admin/auctions/${a.id}/pool/${chosen.userId}`, { noWin: true, note });
                  await onSaved();
                  onClose();
                },
                'הסימון נשמר',
              )
            }
          >
            סימון
          </Button>
          <Button kind="ghost" onClick={onClose}>
            ביטול
          </Button>
        </div>
      </div>
    </Modal>
  );
}

function EditPool({
  a,
  users,
  lists,
  poolLists,
  onPoolListsChanged,
  onClose,
  onSaved,
}: {
  a: AdminAuction;
  users: AdminUser[];
  lists: Lists;
  poolLists: PoolList[];
  onPoolListsChanged: () => Promise<void>;
  onClose: () => void;
  onSaved: () => Promise<void>;
}) {
  const original = useMemo(() => new Set(a.pool.map((p) => p.userId)), [a.pool]);
  const [selected, setSelected] = useState<Set<number>>(() => new Set(a.pool.map((p) => p.userId)));
  const { busy, run } = useAction();
  const people = useMemo(() => {
    // An auction of a branch takes people of that branch only.
    const ps = toPeople(a.branch ? users.filter((u) => u.branch === a.branch) : users, a.dutyTypeId);
    // Someone in the pool who is no longer active still shows, so they can be taken out.
    for (const p of a.pool)
      if (!ps.some((x) => x.id === p.userId))
        ps.push({ id: p.userId, name: p.name, branch: p.branch, rank: null, serviceStatus: null, exempt: false, bankrupt: false, note: '' });
    return ps;
  }, [users, a.pool, a.dutyTypeId, a.branch]);
  const add = [...selected].filter((id) => !original.has(id));
  const remove = [...original].filter((id) => !selected.has(id));
  const losingBids = a.pool.filter((p) => remove.includes(p.userId) && p.hasBid).length;
  const finalSize = original.size + add.length - remove.length;
  const finalAble = a.pool.filter((p) => !p.noWin && !remove.includes(p.userId)).length + add.length;
  const minPool = Math.max(2, a.seatsWanted + 1);
  const addedExempt = people.filter((p) => p.exempt && add.includes(p.id));
  const [allowExempt, setAllowExempt] = useState(false);

  return (
    <Modal title="עריכת פוטנציאל" wide onClose={onClose}>
      <div className="space-y-4">
        <p className="text-sm text-gray-600">מי שמוסר, ההצעה שלו נמחקת. מי שנוסף יכול להציע, וההצעה האוטומטית שלו נכנסת. העריכה לא מפעילה שיבוץ כפוי.</p>
        <SavedListsBar
          lists={poolLists}
          types={lists.dutyTypes}
          dutyTypeId={a.dutyTypeId}
          people={people}
          selected={selected}
          onLoad={(next) => {
            setSelected(next);
            setAllowExempt(false);
          }}
          onSaved={onPoolListsChanged}
        />
        <TransferList people={people} selected={selected} onChange={setSelected} order={orderOf(lists)} />
        <p className="text-sm">
          {add.length} נוספים · {remove.length} מוסרים
          {losingBids > 0 && <span className="text-amber-700"> · {losingBids} מהמוסרים כבר הגישו הצעה, והיא תימחק</span>}
        </p>
        {finalSize < minPool && (
          <ErrorBox error={a.seatsWanted > 1 ? `בפוטנציאל צריכים להישאר לפחות ${minPool} אנשים: ${a.seatsWanted} זוכים ומי שמשלם להם` : 'בפוטנציאל צריכים להישאר לפחות שני אנשים'} />
        )}
        {finalSize >= minPool && finalAble < a.seatsWanted && (
          <ErrorBox error={a.seatsWanted > 1 ? `בפוטנציאל צריכים להישאר לפחות ${a.seatsWanted} שיכולים לזכות` : 'בפוטנציאל צריך להישאר לפחות מי שיכול לזכות'} />
        )}
        <ExemptWarning
          names={addedExempt.map((p) => p.name)}
          confirmed={allowExempt}
          onConfirm={setAllowExempt}
          onRemove={() => setSelected(new Set([...selected].filter((id) => !addedExempt.some((p) => p.id === id))))}
        />
        <div className="flex gap-2">
          <Button
            disabled={finalSize < minPool || finalAble < a.seatsWanted || (remove.length === 0 && add.length === 0) || (addedExempt.length > 0 && !allowExempt)}
            busy={busy === 'save'}
            onClick={() =>
              void run(
                'save',
                async () => {
                  await api('POST', `/api/admin/auctions/${a.id}/pool`, { add, remove, allowExempt: addedExempt.length > 0 && allowExempt });
                  await onSaved();
                  onClose();
                },
                'הפוטנציאל עודכן',
              )
            }
          >
            שמירה
          </Button>
          <Button kind="ghost" onClick={onClose}>
            ביטול
          </Button>
        </div>
      </div>
    </Modal>
  );
}

const HANDOVER_STATUS: Record<HandoverView['status'], { label: string; tone: 'gray' | 'green' | 'red' | 'amber' }> = {
  open: { label: 'מחכה למחליף', tone: 'amber' },
  done: { label: 'בוצעה', tone: 'green' },
  declined: { label: 'נדחתה', tone: 'gray' },
  cancelled: { label: 'בוטלה', tone: 'gray' },
  expired: { label: 'פגה', tone: 'gray' },
  undone: { label: 'בוטלה על ידי אחראי', tone: 'red' },
};

function handoverText(h: HandoverView, several: boolean): string {
  const money = `${several ? `מקום ${h.seat}, ` : ''}${fmtNum(h.price)} שיבולים${h.bonus > 0 ? ` ובונוס ${fmtNum(h.bonus)}` : ''}`;
  if (h.status === 'open') return h.targetId ? `בקשה אישית מ${h.fromName} ל${h.targetName} (${money})` : `מחפשים מחליף ל${h.fromName} בלוח (${money})`;
  if (h.status === 'declined') return `הבקשה מ${h.fromName} ל${h.targetName} נדחתה`;
  if (h.status === 'expired') return `ההצעה של ${h.fromName} פגה כשהתורנות התחילה`;
  return `${h.byStaff ? 'העברת אחראי: ' : ''}מ${h.fromName} ל${h.toName} (${money})`;
}

/** Every handover of a duty, newest first. The latest completed one can be undone, by whoever manages the auction. */
function Handovers({
  a,
  busy,
  readOnly,
  onUndo,
  onCancel,
}: {
  a: AdminAuction;
  busy: string | null;
  readOnly: boolean;
  onUndo: (h: HandoverView) => void;
  onCancel: (h: HandoverView) => void;
}) {
  return (
    <div className="space-y-1.5 rounded-xl bg-gray-50 px-3 py-2 text-sm">
      <p className="text-gray-600">העברות</p>
      {a.handovers.map((h) => (
        <div key={h.id} className="flex flex-wrap items-center justify-between gap-2">
          <span>
            <span className="text-xs text-gray-400">{fmtDateTime(h.decidedAt ?? h.createdAt)} · </span>
            {handoverText(h, a.seatsWanted > 1)}
          </span>
          <span className="flex items-center gap-1">
            <Badge tone={HANDOVER_STATUS[h.status].tone}>{h.status === 'open' && h.targetId ? 'מחכה לתשובה' : HANDOVER_STATUS[h.status].label}</Badge>
            {!readOnly && h.status === 'open' && (
              <Button size="sm" kind="ghost" busy={busy === `cancel-${h.id}`} onClick={() => onCancel(h)}>
                ביטול
              </Button>
            )}
            {!readOnly && h.status === 'done' && a.status === 'closed' && h.toId === a.seats.find((s) => s.seat === h.seat)?.holderId && (
              <Button size="sm" kind="danger" busy={busy === `undo-${h.id}`} onClick={() => onUndo(h)}>
                ביטול ההעברה
              </Button>
            )}
          </span>
        </div>
      ))}
    </div>
  );
}

function ReassignDialog({
  a,
  users,
  inBranch,
  busy,
  onClose,
  onConfirm,
}: {
  a: AdminAuction;
  users: AdminUser[];
  /** A duty officer: only people of their branch are offered. */
  inBranch: boolean;
  busy: boolean;
  onClose: () => void;
  onConfirm: (userId: number, seat: number) => void;
}) {
  const [userId, setUserId] = useState('');
  const [seatNo, setSeatNo] = useState(a.seats[0]?.seat ?? 1);
  const seat = a.seats.find((s) => s.seat === seatNo) ?? a.seats[0];
  const inPool = new Set(a.pool.map((p) => p.userId));
  const marked = new Set(a.pool.filter((p) => p.noWin).map((p) => p.userId));
  // Nobody does two places of the same duty: whoever holds a place now is not offered.
  const holders = new Set(a.seats.map((s) => s.holderId));
  const options = toPeople(users, a.dutyTypeId)
    .filter((p) => !holders.has(p.id))
    .map((p) => ({
      value: p.id,
      label: `${p.name}${inPool.has(p.id) ? '' : ' · לא בפוטנציאל'}${marked.has(p.id) ? ' · סומן: לא יכול לזכות' : ''}${p.exempt ? ' · פטור מהסוג' : ''}`,
    }));
  if (!seat) return null;
  return (
    <Modal title="העברת התורנות" onClose={onClose}>
      <div className="space-y-4">
        {a.seats.length > 1 && (
          <Field label="איזה מקום">
            <Select
              value={seatNo}
              onChange={(e) => setSeatNo(Number(e.target.value))}
              options={a.seats.map((s) => ({ value: s.seat, label: `${s.holderName} · ${fmtNum(s.price)} שיבולים` }))}
            />
          </Field>
        )}
        <p className="text-sm text-gray-600">
          התורנות עוברת מ{seat.holderName} עם המחיר שלה: {fmtNum(seat.price)} שיבולים יעברו מ{seat.holderName} למי שתבחר. שניהם יקבלו מייל,
          והפעולה תירשם ביומן עם השם שלך. אפשר לבחור כל משתמש פעיל{inBranch ? ' מהענף' : ''}, גם מחוץ לפוטנציאל.
        </p>
        <Field label="למי">
          <Select value={userId} onChange={(e) => setUserId(e.target.value)} placeholder="בחירה" options={options} />
        </Field>
        <Button busy={busy} disabled={!userId} onClick={() => onConfirm(Number(userId), seat.seat)}>
          העברה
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
