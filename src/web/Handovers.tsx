// Passing a duty on after the auction: the holder offers it (to one person or on the swap board), others take it.
import { useEffect, useState } from 'react';
import type { ClosedAuctionView, HandoverView } from '../shared/types';
import { api } from './api';
import { fmtNum, fmtRange } from './format';
import { Badge, Button, Card, ErrorBox, Field, Input, Modal, Select, TextArea, useAction } from './ui';

/** What the giver pays when the duty is taken: its price, and the bonus. */
const totalOf = (h: { price: number; bonus: number }) => h.price + h.bonus;

export function OfferModal({ duty, balance, onClose, onDone }: { duty: ClosedAuctionView; balance: number; onClose: () => void; onDone: () => Promise<void> }) {
  const [mode, setMode] = useState<'board' | 'person'>('board');
  const [people, setPeople] = useState<{ id: number; name: string }[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [target, setTarget] = useState('');
  const [bonus, setBonus] = useState('');
  const [note, setNote] = useState('');
  const { busy, run } = useAction();

  useEffect(() => {
    api<{ id: number; name: string }[]>('GET', `/api/duties/${duty.id}/candidates`)
      .then(setPeople)
      .catch((e) => setLoadError(e instanceof Error ? e.message : 'שגיאה'));
  }, [duty.id]);

  // The price of the place I hold: with several winners, each place has its own.
  const price = duty.seats.find((s) => s.seat === duty.mySeat)?.price ?? 0;
  const maxBonus = Math.max(0, Math.floor(balance - price));
  const b = bonus === '' ? 0 : Number(bonus);
  const bonusBad = !Number.isInteger(b) || b < 0 || b > maxBonus;
  const after = Math.round((balance - price - (bonusBad ? 0 : b)) * 100) / 100;
  const ready = !bonusBad && (mode === 'board' || target !== '');

  const submit = () =>
    void run(
      'offer',
      async () => {
        await api('POST', '/api/handovers', { auctionId: duty.id, targetUserId: mode === 'person' ? Number(target) : null, bonus: b, note });
        await onDone();
        onClose();
      },
      mode === 'board' ? 'התורנות פורסמה בלוח ההחלפות' : 'הבקשה נשלחה',
    );

  return (
    <Modal title={`העברת התורנות: ${duty.title}`} onClose={onClose}>
      <div className="space-y-4">
        <p className="text-sm text-gray-600">
          התורנות עוברת עם המחיר שקיבלת עליה: מי שלוקח אותה מקבל ממך <b>{fmtNum(price)} שיבולים</b>. אפשר להעביר רק למי שהיה בפוטנציאל של
          המכרז.
        </p>

        <div className="grid gap-2 sm:grid-cols-2">
          {(['board', 'person'] as const).map((m) => (
            <button
              key={m}
              type="button"
              onClick={() => setMode(m)}
              className={`rounded-xl border p-3 text-start text-sm transition ${mode === m ? 'border-emerald-600 bg-emerald-50' : 'border-gray-300 hover:bg-gray-50'}`}
            >
              <span className="block font-semibold">{m === 'board' ? 'לוח ההחלפות' : 'בקשה אישית'}</span>
              <span className="text-xs text-gray-600">{m === 'board' ? 'כל הפוטנציאל רואה ומקבל מייל. הראשון שמאשר לוקח.' : 'מבקשים מאדם אחד. הוא יכול להסכים או לסרב.'}</span>
            </button>
          ))}
        </div>

        {mode === 'person' && (
          <Field label="ממי לבקש">
            {loadError ? (
              <ErrorBox error={loadError} />
            ) : (
              <Select
                value={target}
                onChange={(e) => setTarget(e.target.value)}
                placeholder={people === null ? 'טוען…' : people.length ? 'בחירה' : 'אין אף אחד אחר בפוטנציאל'}
                options={(people ?? []).map((p) => ({ value: p.id, label: p.name }))}
              />
            )}
          </Field>
        )}

        <Field
          label="בונוס (לא חובה)"
          hint={maxBonus > 0 ? `שיבולים מהיתרה שלך, בנוסף למחיר, כדי שיהיה קל יותר למצוא מחליף. עד ${fmtNum(maxBonus)}.` : 'אין לך יתרה לבונוס אחרי החזרת המחיר.'}
        >
          <Input type="number" inputMode="numeric" min={0} max={maxBonus} step={1} value={bonus} disabled={maxBonus === 0} onChange={(e) => setBonus(e.target.value)} placeholder="0" />
        </Field>
        <Field label="הערה (לא חובה)">
          <TextArea value={note} maxLength={300} onChange={(e) => setNote(e.target.value)} placeholder="למשל: אני בקורס באותו שבוע" />
        </Field>

        <div className={`rounded-xl px-3 py-2 text-sm ${after <= 0 ? 'bg-red-50 text-red-700' : 'bg-gray-50 text-gray-700'}`}>
          כשמישהו ייקח את התורנות יירדו מהיתרה שלך {fmtNum(price + (bonusBad ? 0 : b))} שיבולים, ותישאר עם {fmtNum(after)}.
          {after <= 0 && ' זו יתרה של 0 ומטה: תשובץ אוטומטית במכרז הבא שאתה בפוטנציאל שלו.'}
        </div>
        <p className="text-xs text-gray-500">אחראי התורנויות מקבל עדכון על כל העברה, ויכול לבטל אותה. עד שמישהו לוקח, התורנות שלך.</p>

        <div className="flex gap-2">
          <Button disabled={!ready} busy={busy === 'offer'} onClick={submit}>
            {mode === 'board' ? 'פרסום בלוח' : 'שליחת הבקשה'}
          </Button>
          <Button kind="ghost" onClick={onClose}>
            ביטול
          </Button>
        </div>
      </div>
    </Modal>
  );
}

/** The line under one of my duties while I am looking for someone to take it. */
export function MyOffer({ h, onDone }: { h: HandoverView; onDone: () => Promise<void> }) {
  const { busy, run } = useAction();
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-amber-50 px-3 py-2 text-sm text-amber-900">
      <span>
        {h.targetId ? `ביקשת מ${h.targetName} לקחת אותה` : 'מחכה למחליף בלוח ההחלפות'}
        {h.bonus > 0 && ` · בונוס ${fmtNum(h.bonus)}`}
      </span>
      <Button
        size="sm"
        kind="ghost"
        busy={busy === 'cancel'}
        onClick={() =>
          void run(
            'cancel',
            async () => {
              await api('POST', `/api/handovers/${h.id}/cancel`);
              await onDone();
            },
            'ההצעה בוטלה',
          )
        }
      >
        ביטול ההצעה
      </Button>
    </div>
  );
}

/** A duty someone else wants to pass on, which I can take. */
export function SwapCard({ h, meId, onDone }: { h: HandoverView; meId: number; onDone: () => Promise<void> }) {
  const { busy, run } = useAction();
  const personal = h.targetId === meId;
  const total = totalOf(h);
  const act = (key: 'accept' | 'decline', msg: string) =>
    void run(
      key,
      async () => {
        await api('POST', `/api/handovers/${h.id}/${key}`);
        await onDone();
      },
      msg,
    );

  return (
    <Card className="space-y-3">
      <div className="flex items-start justify-between gap-2">
        <h3 className="font-semibold">{h.title}</h3>
        <Badge tone={personal ? 'amber' : 'blue'}>{personal ? 'בקשה אישית אליך' : 'מחפשים מחליף'}</Badge>
      </div>
      <div className="flex flex-wrap items-center gap-2 text-sm text-gray-500">
        <Badge>{h.dutyTypeName}</Badge>
        {h.dutyStart && <span>ביצוע: {fmtRange(h.dutyStart, h.dutyEnd)}</span>}
      </div>
      <p className="text-sm">{personal ? `קיבלת בקשה מ${h.fromName} לקחת את התורנות.` : `מחפשים מחליף במקום ${h.fromName}.`}</p>
      {h.note && <p className="whitespace-pre-line rounded-xl bg-gray-50 px-3 py-2 text-sm text-gray-700">{h.note}</p>}
      <div className="rounded-xl bg-emerald-50 p-3 text-center">
        <p className="text-xs text-gray-500">מי שלוקח מקבל</p>
        <p className="text-2xl font-bold text-emerald-700">{fmtNum(total)} שיבולים</p>
        <p className="text-[11px] text-gray-500">{h.bonus > 0 ? `מחיר התורנות ${fmtNum(h.price)} ועוד בונוס ${fmtNum(h.bonus)}` : 'מחיר התורנות'}</p>
      </div>
      <div className="flex flex-wrap gap-2">
        <Button
          busy={busy === 'accept'}
          onClick={() => confirm(`לקחת את התורנות "${h.title}"? תקבל ${fmtNum(total)} שיבולים, והתורנות תהיה באחריותך.`) && act('accept', 'התורנות עברה אליך')}
        >
          אני לוקח
        </Button>
        {personal && (
          <Button kind="ghost" busy={busy === 'decline'} onClick={() => act('decline', 'הבקשה נדחתה')}>
            לא מתאים לי
          </Button>
        )}
      </div>
    </Card>
  );
}
