import { useCallback, useEffect, useRef, useState } from 'react';
import type { ClosedAuctionView, Dashboard as DashboardData, OpenAuctionView } from '../../shared/types';
import { api } from '../api';
import { fmtCountdown, fmtDateTime, fmtNum, fmtRange, METHOD_LABEL, SEAT_METHOD_LABEL } from '../format';
import { MyOffer, OfferModal, SwapCard } from '../Handovers';
import { PriceGraph } from '../PriceGraph';
import { Badge, Button, Card, Empty, ErrorBox, Input, Loading, Section, useAction } from '../ui';

const POLL_MS = 30_000;

export function Dashboard({ onBalanceChange }: { onBalanceChange: () => Promise<void> }) {
  const [data, setData] = useState<DashboardData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [skew, setSkew] = useState(0);
  const [, setTick] = useState(0);
  const [offering, setOffering] = useState<ClosedAuctionView | null>(null);
  const lastBalance = useRef<number | null>(null);

  const accept = useCallback(
    (d: DashboardData) => {
      setData(d);
      setError(null);
      setSkew(Date.parse(d.serverTime) - Date.now());
      if (lastBalance.current !== null && lastBalance.current !== d.me.balance) void onBalanceChange();
      lastBalance.current = d.me.balance;
    },
    [onBalanceChange],
  );

  const load = useCallback(async () => {
    try {
      accept(await api<DashboardData>('GET', '/api/dashboard'));
    } catch (e) {
      setError(e instanceof Error ? e.message : 'שגיאה');
    }
  }, [accept]);

  // The lowest bid refreshes every 30 seconds while the page is visible.
  useEffect(() => {
    void load();
    const poll = setInterval(() => document.visibilityState === 'visible' && void load(), POLL_MS);
    const clock = setInterval(() => setTick((t) => t + 1), 15_000);
    const onVisible = () => document.visibilityState === 'visible' && void load();
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearInterval(poll);
      clearInterval(clock);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [load]);

  if (!data) return error ? <ErrorBox error={error} /> : <Loading />;
  const now = Date.now() + skew;
  const bankrupt = data.me.bankruptSince !== null;
  const forMe = [...data.handovers.forMe].sort((x, y) => Number(y.targetId === data.me.id) - Number(x.targetId === data.me.id));

  return (
    <div className="space-y-8">
      <div className="grid gap-4 sm:grid-cols-[1fr_auto] sm:items-stretch">
        <div className={`relative overflow-hidden rounded-2xl p-5 text-white shadow-sm ${bankrupt ? 'bg-red-600' : 'bg-gradient-to-l from-emerald-500 to-emerald-700'}`}>
          <p className="text-sm opacity-90">היתרה שלי</p>
          <p className="mt-1 text-4xl font-bold">
            {fmtNum(data.me.balance)} <span className="text-lg font-normal opacity-90">שיבולים</span>
          </p>
          <p className="mt-2 text-sm opacity-90">
            {bankrupt
              ? 'היתרה שלך 0 ומטה. במכרז הבא שאתה בפוטנציאל שלו תשובץ אוטומטית, ותקבל עליו שיבולים.'
              : data.open.length
                ? 'יש מכרזים פתוחים שאתה יכול להגיש בהם הצעה'
                : 'אין כרגע מכרזים פתוחים בשבילך'}
          </p>
        </div>
        {error && <ErrorBox error={`לא הצלחתי לרענן: ${error}`} />}
      </div>

      <Section title="מכרזים פתוחים">
        {data.open.length === 0 ? (
          <Empty>אין כרגע מכרזים פתוחים שאתה בפוטנציאל שלהם.</Empty>
        ) : (
          <div className="grid gap-4 md:grid-cols-2">
            {data.open.map((a) => (
              <OpenAuctionCard key={a.id} a={a} now={now} onUpdate={accept} />
            ))}
          </div>
        )}
      </Section>

      {forMe.length > 0 && (
        <Section title="לוח ההחלפות">
          <div className="grid gap-4 md:grid-cols-2">
            {forMe.map((h) => (
              <SwapCard key={h.id} h={h} meId={data.me.id} onDone={load} />
            ))}
          </div>
        </Section>
      )}

      {data.myDuties.length > 0 && (
        <Section title="התורנויות שלי">
          <div className="grid gap-3 md:grid-cols-2">
            {data.myDuties.map((a) => {
              const offer = data.handovers.mine.find((h) => h.auctionId === a.id);
              const started = a.dutyStart !== null && Date.parse(a.dutyStart) <= now;
              const mine = a.seats.find((s) => s.seat === a.mySeat);
              const others = a.seats.filter((s) => s.seat !== a.mySeat).map((s) => s.holderName);
              return (
                <Card key={a.id} className="space-y-3">
                  <div className="flex items-center justify-between gap-3">
                    <div>
                      <p className="font-semibold">{a.title}</p>
                      <p className="text-sm text-gray-500">{fmtRange(a.dutyStart, a.dutyEnd) || 'ללא מועד'}</p>
                      {others.length > 0 && <p className="text-sm text-gray-500">יחד איתך: {others.join(', ')}</p>}
                    </div>
                    <Badge tone="green">+{fmtNum(mine?.price)} שיבולים</Badge>
                  </div>
                  {offer ? (
                    <MyOffer h={offer} onDone={load} />
                  ) : (
                    !started && (
                      <Button kind="secondary" size="sm" onClick={() => setOffering(a)}>
                        העברה למישהו אחר
                      </Button>
                    )
                  )}
                </Card>
              );
            })}
          </div>
        </Section>
      )}
      {offering && <OfferModal duty={offering} balance={data.me.balance} onClose={() => setOffering(null)} onDone={load} />}

      <Section title="מכרזים שנסגרו">
        {data.recent.length === 0 ? (
          <Empty>עוד לא נסגרו מכרזים.</Empty>
        ) : (
          <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
            {data.recent.map((a) => (
              <ClosedCard key={a.id} a={a} />
            ))}
          </div>
        )}
      </Section>
    </div>
  );
}

function OpenAuctionCard({ a, now, onUpdate }: { a: OpenAuctionView; now: number; onUpdate: (d: DashboardData) => void }) {
  const [amount, setAmount] = useState('');
  const { busy, run } = useAction();
  const msLeft = Date.parse(a.deadline) - now;
  const closed = msLeft <= 0;
  const value = amount === '' ? null : Number(amount);
  const tooHigh = value !== null && a.myBid !== null && value >= a.myBid;
  // The opening price is the most anyone can ask for the duty.
  const overCap = value !== null && a.openingPrice !== null && value > a.openingPrice;
  const invalid = value === null || !Number.isInteger(value) || value < 0 || tooHigh || overCap;
  const maxBid = Math.min(a.myBid === null ? Infinity : a.myBid - 1, a.openingPrice ?? Infinity);
  const several = a.seats > 1;
  const payers = a.poolSize - a.seats;
  // Places the bids compete for: the ones nobody bankrupt took at publish.
  const openPlaces = a.seats - a.forcedSeats;
  const among = openPlaces === 1 ? 'זוכה' : `בין ${openPlaces} הזוכות`;

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (invalid) return;
    void run(
      'bid',
      async () => {
        onUpdate(await api<DashboardData>('POST', `/api/auctions/${a.id}/bid`, { amount: value }));
        setAmount('');
      },
      'ההצעה נקלטה',
    );
  };

  return (
    <Card className="space-y-4">
      <div className="space-y-1">
        <div className="flex items-start justify-between gap-2">
          <h3 className="text-lg font-semibold">{a.title}</h3>
          <Badge tone={closed ? 'gray' : msLeft < 3600_000 ? 'amber' : 'blue'}>{closed ? 'בסגירה' : `נסגר בעוד ${fmtCountdown(msLeft)}`}</Badge>
        </div>
        <div className="flex flex-wrap items-center gap-2 text-sm text-gray-500">
          <Badge>{a.dutyTypeName}</Badge>
          {several && <Badge tone="green">{a.seats} זוכים</Badge>}
          {a.dutyStart && <span>ביצוע: {fmtRange(a.dutyStart, a.dutyEnd)}</span>}
        </div>
        {a.description && <p className="whitespace-pre-line text-sm text-gray-600">{a.description}</p>}
        {a.forcedSeats > 0 && !a.preassigned && (
          <p className="text-sm text-gray-600">
            {a.forcedSeats === 1 ? 'מקום אחד כבר שובץ' : `${a.forcedSeats} מקומות כבר שובצו`} לפושטי רגל, וההצעות מתחרות על{' '}
            {openPlaces === 1 ? 'המקום הנותר' : `${openPlaces} המקומות הנותרים`}.
          </p>
        )}
        <p className="text-xs text-gray-400">
          מועד אחרון: {fmtDateTime(a.deadline)}
          {a.openingPrice !== null && ` · מחיר פתיחה, והמקסימום להצעה: ${fmtNum(a.openingPrice)} שיבולים`}
        </p>
      </div>

      <div className="grid grid-cols-3 gap-2 rounded-xl bg-gray-50 p-3 text-center">
        <div>
          <p className="text-xs text-gray-500">{several ? 'ההצעות הזוכות כרגע' : 'ההצעה הנמוכה כרגע'}</p>
          {several ? (
            <p className={`font-bold text-emerald-700 ${openPlaces > 2 ? 'text-lg' : 'text-2xl'}`}>
              {a.winning.length ? a.winning.map((v) => fmtNum(v)).join(' · ') : '—'}
            </p>
          ) : (
            <p className="text-2xl font-bold text-emerald-700">{a.lowest === null ? '—' : fmtNum(a.lowest)}</p>
          )}
        </div>
        <div>
          <p className="text-xs text-gray-500">ההצעה שלי</p>
          <p className="text-2xl font-bold">{a.myBid === null ? '—' : fmtNum(a.myBid)}</p>
          {a.mySource === 'auto' && <p className="text-[11px] text-gray-500">אוטומטית</p>}
        </div>
        <div>
          <p className="text-xs text-gray-500">בפוטנציאל</p>
          <p className="text-2xl font-bold">{a.poolSize}</p>
          <p className="text-[11px] text-gray-500">{a.bidCount} הגישו</p>
        </div>
      </div>

      {a.preassigned && (
        <p className="rounded-xl bg-emerald-50 px-3 py-2 text-sm text-emerald-900">
          שובצת מראש לאחד המקומות בתורנות הזו, כי היתרה שלך ב-0 ומטה, ולכן אין צורך להציע. בסגירה תקבל אותו סכום כמו שאר המבצעים, ותשתתף כמו
          כולם בתשלום על המקומות שלהם.
        </p>
      )}

      {!a.canWin && !a.preassigned && (
        <p className="rounded-xl bg-gray-100 px-3 py-2 text-sm text-gray-700">
          אחראי התורנויות סימן שאתה לא יכול לזכות במכרז הזה, ולכן אי אפשר להציע בו. אתה עדיין בפוטנציאל: כשהמכרז ייסגר תשלם את חלקך לזוכה,
          כמו כל השאר.
          {a.staffChange?.newAmount === null && ' ההצעה שהגשת הוסרה.'}
        </p>
      )}

      {a.canWin && a.staffChange && (
        <p className="rounded-xl bg-amber-50 px-3 py-2 text-sm text-amber-800">
          {a.staffChange.newAmount === null
            ? `ההצעה שלך הוסרה על ידי ${a.staffChange.byName}. אפשר להגיש הצעה חדשה.`
            : `ההצעה שלך שונתה ל-${fmtNum(a.staffChange.newAmount)} על ידי ${a.staffChange.byName}.`}{' '}
          סיבה: {a.staffChange.reason}
        </p>
      )}

      {a.canWin && a.myBid !== null && (
        <p className="text-sm">
          {a.tied ? (
            <Badge tone="amber" wrap>
              {several ? 'שוויון על המקום האחרון' : 'שוויון במקום הראשון'}: בשוויון זוכה מי שביצע פחות תורנויות
            </Badge>
          ) : a.leading ? (
            <Badge tone="green">{several ? `ההצעה שלך ${among} כרגע` : 'אתה מוביל כרגע'}</Badge>
          ) : (
            <Badge>{several ? `ההצעה שלך לא ${among} כרגע` : 'מישהו הציע פחות ממך'}</Badge>
          )}
        </p>
      )}

      {!closed && a.canWin && (
        <form onSubmit={submit} className="space-y-2">
          <div className="flex gap-2">
            <Input
              type="number"
              inputMode="numeric"
              min={0}
              step={1}
              max={Number.isFinite(maxBid) ? maxBid : undefined}
              placeholder={a.myBid !== null ? `פחות מ-${a.myBid}` : a.openingPrice !== null ? `עד ${a.openingPrice} שיבולים` : 'כמה שיבולים תרצה לקבל?'}
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              className="flex-1"
            />
            <Button type="submit" disabled={invalid || (a.myBid !== null && a.myBid === 0)} busy={busy === 'bid'}>
              {a.myBid === null ? 'הגש הצעה' : 'הורד הצעה'}
            </Button>
          </div>
          <p className="text-xs text-gray-500">
            {overCap
              ? `מחיר הפתיחה הוא המקסימום: אפשר להציע עד ${fmtNum(a.openingPrice)} שיבולים.`
              : tooHigh
              ? 'אפשר רק להוריד הצעה, לא להעלות.'
              : value !== null && !invalid && payers > 0
                ? several
                  ? `אם תזכה, תקבל לפחות ${fmtNum(value)} שיבולים: כל המבצעים מקבלים את הגבוהה מבין ההצעות הזוכות.`
                  : `אם תזכה ב-${fmtNum(value)}, כל אחד מ-${payers} האחרים ישלם כ-${fmtNum(Math.round((value / payers) * 100) / 100)}.`
                : several
                  ? 'מגישים את הסכום הנמוך ביותר שתסכים לקבל על התורנות. כל המבצעים יקבלו אותו סכום: הגבוהה מבין ההצעות הזוכות, וכל מבצע גם משתתף, כמו כולם, בתשלום על המקומות של האחרים. אפשר רק להוריד.'
                  : 'מגישים את הסכום הנמוך ביותר שתסכים לקבל על התורנות. אפשר רק להוריד.'}
          </p>
        </form>
      )}
    </Card>
  );
}

export function ClosedCard({ a }: { a: ClosedAuctionView }) {
  const status =
    a.status === 'void' ? (
      <Badge tone="red">התוצאה בוטלה</Badge>
    ) : a.status === 'cancelled' ? (
      <Badge>בוטל</Badge>
    ) : (
      <Badge>סגור</Badge>
    );
  return (
    <Card className="flex flex-col gap-2">
      <div className="flex items-start justify-between gap-2">
        <h3 className="font-semibold">{a.title}</h3>
        {status}
      </div>
      <div className="flex flex-wrap items-center gap-2 text-sm text-gray-500">
        <Badge>{a.dutyTypeName}</Badge>
        {a.dutyStart && <span>{fmtRange(a.dutyStart, a.dutyEnd)}</span>}
      </div>
      {a.description && <p className="line-clamp-3 text-sm text-gray-600">{a.description}</p>}
      <div className="mt-auto border-t border-gray-100 pt-2 text-sm">
        {a.status === 'cancelled' ? (
          <p className="text-gray-500">{a.note ?? 'המכרז בוטל'}</p>
        ) : a.seatsWanted > 1 ? (
          <>
            <p className="text-gray-500">
              {a.seatsWanted} זוכים{a.method === 'auction' && ` · ${a.bidCount} הצעות`}
              {a.method === 'forced' && ` · ${METHOD_LABEL.forced}`}
              {a.seats[0] && ` · כל מבצע קיבל ${fmtNum(a.seats[0].price)} שיבולים`}
            </p>
            <ul className="space-y-0.5">
              {a.seats.map((s) => (
                <li key={s.seat}>
                  <span className={`font-semibold ${a.status === 'void' ? 'line-through' : ''}`}>{s.winnerName}</span>
                  {s.method !== 'auction' && <span className="text-gray-500"> ({SEAT_METHOD_LABEL[s.method]})</span>}
                  {a.status === 'closed' && s.holderId !== s.winnerId && (
                    <span className="text-gray-500">
                      {' '}
                      · הועברה ל<span className="font-semibold text-gray-900">{s.holderName}</span>
                    </span>
                  )}
                </li>
              ))}
            </ul>
            {a.status === 'closed' && a.note && <p className="text-xs text-amber-700">{a.note}</p>}
            {a.status === 'void' && a.note && <p className="text-xs text-red-600">{a.note}</p>}
            {a.method === 'auction' && (
              <div className="pt-2">
                <PriceGraph auctionId={a.id} />
              </div>
            )}
          </>
        ) : (
          <>
            <p>
              <span className="text-gray-500">זוכה: </span>
              <span className={`font-semibold ${a.status === 'void' ? 'line-through' : ''}`}>{a.seats[0]?.winnerName ?? '—'}</span>
            </p>
            {a.status === 'closed' && a.seats[0] && a.seats[0].holderId !== a.seats[0].winnerId && (
              <p className="text-gray-500">
                התורנות הועברה ל<span className="font-semibold text-gray-900">{a.seats[0].holderName}</span>
              </p>
            )}
            <p className="text-gray-500">
              מחיר זכייה: {fmtNum(a.seats[0]?.price)} שיבולים
              {a.method && a.method !== 'auction' && ` (${METHOD_LABEL[a.method]})`}
              {a.method === 'auction' && ` · ${a.bidCount} הצעות`}
            </p>
            {a.status === 'void' && a.note && <p className="text-xs text-red-600">{a.note}</p>}
            {a.method === 'auction' && (
              <div className="pt-2">
                <PriceGraph auctionId={a.id} />
              </div>
            )}
          </>
        )}
      </div>
    </Card>
  );
}
