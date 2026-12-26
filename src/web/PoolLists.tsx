import { useState } from 'react';
import type { AdminUser, DutyType, Lists, PoolList } from '../shared/types';
import { api } from './api';
import { orderOf, type Person, toPeople, TransferList } from './TransferList';
import { Button, Empty, Field, Input, Modal, Select, useAction, useToast } from './ui';

const NAME_MAX = 60;
const ANY_TYPE = 'כל סוגי התורנות';

/** Lists for this duty type first, then those for any type, then the rest; by name within each. */
function sortFor(lists: PoolList[], dutyTypeId: number | null) {
  const rank = (l: PoolList) => (dutyTypeId !== null && l.dutyTypeId === dutyTypeId ? 0 : l.dutyTypeId === null ? 1 : 2);
  return [...lists].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name, 'he'));
}

const typeOptions = (types: DutyType[], keep: number | null) =>
  types.filter((t) => t.active || t.id === keep).map((t) => ({ value: String(t.id), label: t.name }));

/**
 * The duty manager's saved lists, above the participant picker: one click loads a list into the selection (lists for the
 * auction's duty type come first, in green), and the selection can be saved as a new list or written back to the loaded one.
 */
export function SavedListsBar({
  lists,
  types,
  dutyTypeId,
  people,
  selected,
  onLoad,
  onSaved,
  onManage,
}: {
  lists: PoolList[];
  types: DutyType[];
  dutyTypeId: number;
  /** Who can be picked now. Saved members who are not here (they left) are skipped. */
  people: Person[];
  selected: Set<number>;
  onLoad: (next: Set<number>) => void;
  onSaved: () => Promise<void>;
  /** Opens the list manager; left out where the bar already sits in a dialog. */
  onManage?: () => void;
}) {
  const toast = useToast();
  const { busy, run } = useAction();
  const [loadedId, setLoadedId] = useState<number | null>(null);
  const [form, setForm] = useState<{ name: string; type: string } | null>(null);

  const here = new Set(people.map((p) => p.id));
  const membersOf = (l: PoolList) => l.userIds.filter((id) => here.has(id));
  const chosen = [...selected].filter((id) => here.has(id));
  const matches = (l: PoolList) => {
    const m = membersOf(l);
    return m.length === chosen.length && m.every((id) => selected.has(id));
  };
  const sorted = sortFor(lists, dutyTypeId);
  const loaded = lists.find((l) => l.id === loadedId) ?? null;
  const typeName = (id: number | null) => types.find((t) => t.id === id)?.name;

  const load = (l: PoolList) => {
    const m = membersOf(l);
    onLoad(new Set(m));
    setLoadedId(l.id);
    setForm(null);
    const gone = l.userIds.length - m.length;
    toast(`נטענה הרשימה ״${l.name}״: ${m.length} משתתפים${gone ? `. ${gone} מהרשימה לא נטענו: עזבו, או שאינם בענף של המכרז` : ''}`);
  };

  const openForm = () => {
    const suggested = typeName(dutyTypeId) ?? '';
    setForm({ name: lists.some((l) => l.name === suggested) ? '' : suggested, type: String(dutyTypeId) });
  };

  const saveNew = () =>
    form &&
    run(
      'new',
      async () => {
        const created = await api<PoolList>('POST', '/api/admin/pool-lists', {
          name: form.name,
          dutyTypeId: form.type ? Number(form.type) : null,
          userIds: chosen,
        });
        await onSaved();
        setLoadedId(created.id);
        setForm(null);
      },
      'הרשימה נשמרה',
    );

  const writeBack = (l: PoolList) =>
    run(
      'update',
      async () => {
        await api('PUT', `/api/admin/pool-lists/${l.id}`, { name: l.name, dutyTypeId: l.dutyTypeId, userIds: chosen });
        await onSaved();
      },
      `הרשימה ״${l.name}״ עודכנה`,
    );

  const link = 'text-emerald-700 hover:underline disabled:text-gray-400 disabled:no-underline';

  return (
    <div className="space-y-2 rounded-xl border border-gray-200 bg-gray-50 p-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm font-medium">הרשימות שלי:</span>
        {sorted.length === 0 && <span className="text-xs text-gray-500">עדיין אין. בוחרים משתתפים ולוחצים ״שמירת הבחירה כרשימה״.</span>}
        {sorted.map((l) => {
          const forType = l.dutyTypeId === dutyTypeId;
          const other = l.dutyTypeId !== null && !forType ? typeName(l.dutyTypeId) : undefined;
          const on = chosen.length > 0 && matches(l);
          return (
            <button
              key={l.id}
              type="button"
              title={`${typeName(l.dutyTypeId) ?? ANY_TYPE} · לחיצה טוענת את הרשימה במקום הבחירה הנוכחית`}
              onClick={() => load(l)}
              className={`rounded-full border px-3 py-1 text-sm transition ${
                forType ? 'border-emerald-300 bg-emerald-50 text-emerald-900 hover:bg-emerald-100' : 'border-gray-300 bg-white text-gray-700 hover:bg-gray-100'
              } ${on ? 'ring-2 ring-emerald-500' : ''}`}
            >
              {on && '✓ '}
              {l.name} · {membersOf(l).length}
              {other && <span className="text-xs text-gray-400"> · {other}</span>}
            </button>
          );
        })}
      </div>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm">
        <button type="button" className={link} disabled={!chosen.length || !!form} onClick={openForm}>
          שמירת הבחירה כרשימה
        </button>
        {loaded && chosen.length > 0 && !matches(loaded) && (
          <button type="button" className={link} disabled={busy === 'update'} onClick={() => void writeBack(loaded)}>
            עדכון ״{loaded.name}״ לבחירה הנוכחית ({chosen.length})
          </button>
        )}
        {onManage && (
          <button type="button" className={link} onClick={onManage}>
            ניהול הרשימות
          </button>
        )}
      </div>
      {form && (
        <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]">
          <Input
            aria-label="שם הרשימה"
            autoFocus
            maxLength={NAME_MAX}
            placeholder="שם הרשימה, למשל: שמירות שבת – קבע"
            value={form.name}
            onChange={(e) => setForm({ ...form, name: e.target.value })}
            onKeyDown={(e) => e.key === 'Enter' && form.name.trim() && void saveNew()}
          />
          <Select
            aria-label="סוג תורנות"
            value={form.type}
            placeholder={ANY_TYPE}
            options={typeOptions(types, dutyTypeId)}
            onChange={(e) => setForm({ ...form, type: e.target.value })}
          />
          <div className="flex gap-2">
            <Button size="sm" disabled={!form.name.trim()} busy={busy === 'new'} onClick={() => void saveNew()}>
              שמירה ({chosen.length})
            </Button>
            <Button size="sm" kind="ghost" onClick={() => setForm(null)}>
              ביטול
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

/** All of the duty manager's lists: create, rename, retarget, change who is in them, delete. Only the owner sees them. */
export function PoolListsManager({
  lists,
  users,
  meta,
  branch,
  onClose,
  onSaved,
}: {
  lists: PoolList[];
  /** Active members (of the duty officer's branch). */
  users: AdminUser[];
  meta: Lists;
  /** A duty officer's branch: whoever moved out of it is skipped too. Null for an admin. */
  branch: string | null;
  onClose: () => void;
  onSaved: () => Promise<void>;
}) {
  const [editing, setEditing] = useState<PoolList | 'new' | null>(null);
  const { busy, run } = useAction();
  const active = new Set(users.map((u) => u.id));
  const typeName = (id: number | null) => meta.dutyTypes.find((t) => t.id === id)?.name ?? ANY_TYPE;

  if (editing)
    return (
      <Modal title={editing === 'new' ? 'רשימה חדשה' : `עריכת ״${editing.name}״`} wide onClose={onClose}>
        <ListEditor
          list={editing === 'new' ? null : editing}
          users={users}
          meta={meta}
          onDone={async (saved) => {
            if (saved) await onSaved();
            setEditing(null);
          }}
        />
      </Modal>
    );

  return (
    <Modal title="רשימות הפוטנציאל שלי" wide onClose={onClose}>
      <div className="space-y-4">
        <p className="text-sm text-gray-600">
          רשימות פוטנציאל אישיות: רק אתה רואה אותן. כשפותחים מכרז, טוענים רשימה בלחיצה, והרשימות של סוג התורנות של המכרז מופיעות ראשונות.
          מי שעזב, או שאינו בענף של המכרז, מדולג כשטוענים.
        </p>
        {lists.length === 0 ? (
          <Empty>אין עדיין רשימות.</Empty>
        ) : (
          <ul className="divide-y divide-gray-100 rounded-xl border border-gray-200">
            {sortFor(lists, null).map((l) => {
              const here = l.userIds.filter((id) => active.has(id)).length;
              const gone = l.userIds.length - here;
              return (
                <li key={l.id} className="flex flex-wrap items-center gap-3 px-3 py-2.5">
                  <div className="min-w-0 flex-1">
                    <p className="font-medium">{l.name}</p>
                    <p className="text-xs text-gray-500">
                      {typeName(l.dutyTypeId)} · {here} אנשים
                      {gone > 0 && <span className="text-amber-700"> · {gone} כבר לא פעילים{branch ? ` או לא בענף ${branch}` : ''}</span>}
                    </p>
                  </div>
                  <div className="flex gap-1">
                    <Button kind="secondary" size="sm" onClick={() => setEditing(l)}>
                      עריכה
                    </Button>
                    <Button
                      kind="ghost"
                      size="sm"
                      className="text-red-600"
                      busy={busy === `del-${l.id}`}
                      onClick={() =>
                        confirm(`למחוק את הרשימה ״${l.name}״?`) &&
                        void run(
                          `del-${l.id}`,
                          async () => {
                            await api('DELETE', `/api/admin/pool-lists/${l.id}`);
                            await onSaved();
                          },
                          'הרשימה נמחקה',
                        )
                      }
                    >
                      מחיקה
                    </Button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
        <Button onClick={() => setEditing('new')}>+ רשימה חדשה</Button>
      </div>
    </Modal>
  );
}

function ListEditor({ list, users, meta, onDone }: { list: PoolList | null; users: AdminUser[]; meta: Lists; onDone: (saved: boolean) => Promise<void> }) {
  const [name, setName] = useState(list?.name ?? '');
  const [type, setType] = useState(list?.dutyTypeId ? String(list.dutyTypeId) : '');
  const [selected, setSelected] = useState<Set<number>>(() => new Set(list?.userIds ?? []));
  const { busy, run } = useAction();
  const people = toPeople(users, Number(type) || 0);
  const chosen = people.filter((p) => selected.has(p.id)).map((p) => p.id);

  const save = () =>
    run(
      'save',
      async () => {
        const body = { name, dutyTypeId: type ? Number(type) : null, userIds: chosen };
        if (list) await api('PUT', `/api/admin/pool-lists/${list.id}`, body);
        else await api('POST', '/api/admin/pool-lists', body);
        await onDone(true);
      },
      'הרשימה נשמרה',
    );

  return (
    <div className="space-y-4">
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="שם">
          <Input autoFocus maxLength={NAME_MAX} value={name} placeholder="למשל: שמירות שבת – קבע" onChange={(e) => setName(e.target.value)} />
        </Field>
        <Field label="סוג תורנות" hint="כשפותחים מכרז מהסוג הזה, הרשימה מופיעה ראשונה ובירוק.">
          <Select value={type} placeholder={ANY_TYPE} options={typeOptions(meta.dutyTypes, list?.dutyTypeId ?? null)} onChange={(e) => setType(e.target.value)} />
        </Field>
      </div>
      <TransferList people={people} selected={selected} onChange={setSelected} order={orderOf(meta)} emptyChosen="לא נבחר אף אחד עדיין" />
      <div className="flex flex-wrap items-center gap-2">
        <Button disabled={!name.trim() || chosen.length === 0} busy={busy === 'save'} onClick={() => void save()}>
          שמירה ({chosen.length})
        </Button>
        <Button kind="ghost" onClick={() => void onDone(false)}>
          חזרה לרשימות
        </Button>
      </div>
    </div>
  );
}
