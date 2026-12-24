import { useState } from 'react';
import type { AdminUser, Lists } from '../shared/types';
import { Badge, Button, Input, Select } from './ui';

export interface Person {
  id: number;
  name: string;
  branch: string | null;
  rank: string | null;
  serviceStatus: string | null;
  /** Has an approved exemption from this duty type: marked, left out of bulk adds, and added only one by one. */
  exempt: boolean;
  bankrupt: boolean;
  /** Free-text exemptions the person wrote; shown so staff can judge general exemptions. */
  note: string;
}

/** Active members as rows for the picker, with their exemption from this duty type (0 = no type: nobody is marked). */
export function toPeople(users: AdminUser[], dutyTypeId: number): Person[] {
  return users
    .map((u) => ({
      id: u.id,
      name: u.fullName,
      branch: u.branch,
      rank: u.rank,
      serviceStatus: u.serviceStatus,
      exempt: u.exemptions.some((e) => e.dutyTypeId === dutyTypeId && e.status === 'approved'),
      bankrupt: u.bankruptSince !== null,
      note: u.exemptionNote,
    }))
    .sort((a, b) => a.name.localeCompare(b.name, 'he'));
}

/** The settings order of branches, ranks and service statuses, for the filters. */
export const orderOf = (lists: Lists) => ({
  branches: lists.branches.map((x) => x.value),
  ranks: lists.ranks.map((x) => x.value),
  statuses: lists.statuses.map((x) => x.value),
});

interface Filters {
  branch: string;
  rank: string;
  status: string;
  q: string;
}
const NO_FILTERS: Filters = { branch: '', rank: '', status: '', q: '' };

const matches = (p: Person, f: Filters) =>
  (!f.branch || p.branch === f.branch) &&
  (!f.rank || p.rank === f.rank) &&
  (!f.status || p.serviceStatus === f.status) &&
  (!f.q.trim() || p.name.includes(f.q.trim()));

/** Filter options: only values someone actually has, in the settings order (ranks stay ordered). */
export function optionsOf(order: string[], values: (string | null)[]): { value: string; label: string }[] {
  const present = new Set(values.filter((v): v is string => !!v));
  const known = order.filter((v) => present.has(v));
  const unknown = [...present].filter((v) => !order.includes(v));
  return [...known, ...unknown].map((v) => ({ value: v, label: v }));
}

/**
 * Two lists, available (right) and selected (left), each with its own filters.
 * A group moves in one click: filter, say, by branch and rank, then "add all filtered".
 */
export function TransferList({
  people,
  selected,
  onChange,
  order,
  emptyChosen = 'לא נבחר אף אחד עדיין',
}: {
  people: Person[];
  selected: Set<number>;
  onChange: (next: Set<number>) => void;
  order: { branches: string[]; ranks: string[]; statuses: string[] };
  emptyChosen?: string;
}) {
  const [availFilters, setAvailFilters] = useState<Filters>(NO_FILTERS);
  const [chosenFilters, setChosenFilters] = useState<Filters>(NO_FILTERS);
  const [availMarks, setAvailMarks] = useState<Set<number>>(new Set());
  const [chosenMarks, setChosenMarks] = useState<Set<number>>(new Set());

  const available = people.filter((p) => !selected.has(p.id));
  const chosen = people.filter((p) => selected.has(p.id));
  const availShown = available.filter((p) => matches(p, availFilters));
  const chosenShown = chosen.filter((p) => matches(p, chosenFilters));
  const addable = availShown.filter((p) => !p.exempt);
  const markedAvail = availShown.filter((p) => availMarks.has(p.id)).map((p) => p.id);
  const markedChosen = chosenShown.filter((p) => chosenMarks.has(p.id)).map((p) => p.id);

  const add = (ids: number[]) => {
    onChange(new Set([...selected, ...ids]));
    setAvailMarks((m) => new Set([...m].filter((x) => !ids.includes(x))));
  };
  const remove = (ids: number[]) => {
    const next = new Set(selected);
    ids.forEach((id) => next.delete(id));
    onChange(next);
    setChosenMarks((m) => new Set([...m].filter((x) => !ids.includes(x))));
  };
  const options = {
    branches: optionsOf(order.branches, people.map((p) => p.branch)),
    ranks: optionsOf(order.ranks, people.map((p) => p.rank)),
    statuses: optionsOf(order.statuses, people.map((p) => p.serviceStatus)),
  };

  return (
    <div className="grid gap-3 lg:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)]">
      <Panel
        title={`זמינים (${available.length})`}
        rows={availShown}
        exemptByHand
        marks={availMarks}
        setMarks={setAvailMarks}
        filters={availFilters}
        setFilters={setAvailFilters}
        onMove={(id) => add([id])}
        moveHint="לחיצה כפולה מוסיפה"
        empty={available.length ? 'אין אנשים שמתאימים לסינון' : 'כולם נבחרו'}
        options={options}
      />
      <div className="flex flex-wrap justify-center gap-2 lg:flex-col lg:justify-center">
        <Button kind="secondary" disabled={!markedAvail.length} onClick={() => add(markedAvail)}>
          הוספת המסומנים{markedAvail.length > 0 && ` (${markedAvail.length})`} <Arrow add />
        </Button>
        <Button kind="secondary" disabled={!addable.length} onClick={() => add(addable.map((p) => p.id))}>
          הוספת כל המסוננים ({addable.length}){addable.length < availShown.length && ', בלי פטורים'} <Arrow add all />
        </Button>
        <Button kind="secondary" disabled={!markedChosen.length} onClick={() => remove(markedChosen)}>
          <Arrow /> הסרת המסומנים{markedChosen.length > 0 && ` (${markedChosen.length})`}
        </Button>
        <Button kind="secondary" disabled={!chosenShown.length} onClick={() => remove(chosenShown.map((p) => p.id))}>
          <Arrow all /> הסרת כל המסוננים ({chosenShown.length})
        </Button>
      </div>
      <Panel
        title={`נבחרו (${chosen.length})`}
        tone="green"
        rows={chosenShown}
        marks={chosenMarks}
        setMarks={setChosenMarks}
        filters={chosenFilters}
        setFilters={setChosenFilters}
        onMove={(id) => remove([id])}
        moveHint="לחיצה כפולה מסירה"
        empty={chosen.length ? 'אין אנשים שמתאימים לסינון' : emptyChosen}
        options={options}
      />
    </div>
  );
}

/** Side by side (wide screens) the lists sit right and left; stacked (phones) they sit top and bottom. */
function Arrow({ add, all }: { add?: boolean; all?: boolean }) {
  return (
    <>
      <span className="lg:hidden">{add ? (all ? '⇓' : '↓') : all ? '⇑' : '↑'}</span>
      <span className="hidden lg:inline">{add ? (all ? '⇐' : '←') : all ? '⇒' : '→'}</span>
    </>
  );
}

type Opt = { value: string; label: string }[];

function Panel({
  title,
  tone,
  rows,
  exemptByHand,
  marks,
  setMarks,
  filters,
  setFilters,
  onMove,
  moveHint,
  empty,
  options,
}: {
  title: string;
  tone?: 'green';
  rows: Person[];
  /** "Select all" leaves exempt people out: each is picked on purpose. */
  exemptByHand?: boolean;
  marks: Set<number>;
  setMarks: (s: Set<number>) => void;
  filters: Filters;
  setFilters: (f: Filters) => void;
  onMove: (id: number) => void;
  moveHint: string;
  empty: string;
  options: { branches: Opt; ranks: Opt; statuses: Opt };
}) {
  const markable = rows.filter((p) => !(exemptByHand && p.exempt));
  const set = (patch: Partial<Filters>) => setFilters({ ...filters, ...patch });
  const toggle = (id: number) => {
    const next = new Set(marks);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setMarks(next);
  };
  const filtered = !!(filters.branch || filters.rank || filters.status || filters.q);

  return (
    <div className={`min-w-0 space-y-2 rounded-xl border p-3 ${tone === 'green' ? 'border-emerald-200 bg-emerald-50/50' : 'border-gray-200 bg-white'}`}>
      <div className="flex items-center justify-between gap-2">
        <p className={`text-sm font-semibold ${tone === 'green' ? 'text-emerald-800' : 'text-gray-800'}`}>{title}</p>
        {filtered && (
          <button type="button" className="text-xs text-gray-500 hover:underline" onClick={() => setFilters(NO_FILTERS)}>
            ניקוי סינון
          </button>
        )}
      </div>
      <div className="grid grid-cols-2 gap-2">
        <Select value={filters.branch} placeholder="כל הענפים" options={options.branches} onChange={(e) => set({ branch: e.target.value })} />
        <Select value={filters.rank} placeholder="כל הדרגות" options={options.ranks} onChange={(e) => set({ rank: e.target.value })} />
        <Select value={filters.status} placeholder="כל הסטטוסים" options={options.statuses} onChange={(e) => set({ status: e.target.value })} />
        <Input value={filters.q} placeholder="חיפוש שם" onChange={(e) => set({ q: e.target.value })} />
      </div>
      <div className="flex items-center gap-1">
        <Button kind="ghost" disabled={!markable.length} onClick={() => setMarks(new Set([...marks, ...markable.map((p) => p.id)]))}>
          סימון הכל
        </Button>
        <Button kind="ghost" disabled={!marks.size} onClick={() => setMarks(new Set())}>
          ניקוי סימון
        </Button>
        <span className="ms-auto hidden text-xs text-gray-400 sm:inline">{moveHint}</span>
      </div>
      <ul className="h-72 divide-y divide-gray-100 overflow-y-auto rounded-lg border border-gray-100 bg-white">
        {rows.length === 0 && <li className="p-6 text-center text-sm text-gray-400">{empty}</li>}
        {rows.map((p) => (
          <li
            key={p.id}
            onClick={() => toggle(p.id)}
            onDoubleClick={() => onMove(p.id)}
            className={`flex cursor-pointer select-none items-start gap-2 px-2 py-1.5 ${
              marks.has(p.id) ? 'bg-emerald-50' : p.exempt ? 'bg-amber-50/60 hover:bg-amber-50' : 'hover:bg-gray-50'
            }`}
          >
            <input type="checkbox" readOnly tabIndex={-1} checked={marks.has(p.id)} className="mt-1 h-4 w-4 shrink-0 accent-emerald-600" />
            <span className="min-w-0 flex-1">
              <span className="flex flex-wrap items-center gap-1.5">
                <span className="text-sm font-medium">{p.name}</span>
                {p.exempt && <Badge tone="amber">פטור מהסוג הזה</Badge>}
                {p.bankrupt && <Badge tone="red">פושט רגל</Badge>}
              </span>
              <span className="block text-xs text-gray-500">{[p.branch, p.rank, p.serviceStatus].filter(Boolean).join(' · ')}</span>
              {p.note && (
                <span className="line-clamp-2 block text-xs text-amber-700" title={p.note}>
                  פטורים: {p.note}
                </span>
              )}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}
