// The connection check (/check): when the site does not work for someone, this page tests, from their own browser,
// everything signing in depends on, says in plain words what it found, and sends the results to staff by itself.
// It works without signing in, and does not depend on the rest of the app loading.
import { useEffect, useRef, useState } from 'react';
import type { CheckItem, Me } from '../../shared/types';
import { api, ApiError } from '../api';
import { authErrorMessage, initAuth, siteConfig } from '../auth';
import { report, reportFailure } from '../report';
import { Button, TextArea } from '../ui';
import { Frame } from './Login';

type Item = CheckItem & { title: string };

interface Account {
  signedIn: boolean;
  email: string | null;
  emailVerified: boolean | null;
  providers: string[];
  serverVerified?: boolean;
  status?: Me['status'] | null;
  apiError?: string;
}

const TIMEOUT_MS = 8000;

function timeout<T>(p: Promise<T>, ms = TIMEOUT_MS): Promise<T> {
  return Promise.race([p, new Promise<T>((_, reject) => setTimeout(() => reject(new Error('אין תשובה')), ms))]);
}

/** Can this browser reach the address at all? (The answer itself cannot be read across sites, only that one came.) */
async function reachable(url: string): Promise<boolean> {
  try {
    await timeout(fetch(url, { mode: 'no-cors', cache: 'no-store' }));
    return true;
  } catch {
    return false;
  }
}

async function storageWorks(): Promise<string | null> {
  try {
    localStorage.setItem('check', '1');
    localStorage.removeItem('check');
  } catch {
    return 'הדפדפן לא מאפשר לאתר לשמור נתונים (localStorage)';
  }
  try {
    await timeout(
      new Promise<void>((resolve, reject) => {
        const req = indexedDB.open('check');
        req.onsuccess = () => {
          req.result.close();
          resolve();
        };
        req.onerror = () => reject(req.error);
      }),
      3000,
    );
  } catch {
    return 'הדפדפן לא מאפשר לאתר לשמור את הכניסה (IndexedDB)';
  }
  if (!navigator.cookieEnabled) return 'עוגיות חסומות בדפדפן';
  return null;
}

const providerName = (p: string) => (p === 'google.com' ? 'Google' : p === 'password' ? 'אימייל וסיסמה' : p);

function describeAccount(a: Account): { ok: boolean; note: string } {
  if (!a.signedIn) return { ok: true, note: 'אף אחד לא מחובר בדפדפן הזה כרגע' };
  const who = `מחובר בתור ${a.email ?? '?'} (${a.providers.map(providerName).join(', ') || 'לא ידוע'})`;
  if (a.apiError) return { ok: false, note: `${who}. השרת לא קיבל את הכניסה: ${a.apiError}` };
  if (a.serverVerified === false) return { ok: false, note: `${who}. הכתובת עוד לא אומתה` };
  if (!a.status) return { ok: false, note: `${who}. עוד לא מילא את טופס ההצטרפות` };
  const state: Record<Me['status'], string> = {
    new: 'עוד לא מילא את טופס ההצטרפות',
    pending: 'החשבון ממתין לאישור',
    active: 'חשבון פעיל',
    rejected: 'הבקשה של החשבון הזה נדחתה',
    left: 'החשבון הזה סומן כעזב',
  };
  return { ok: a.status === 'active', note: `${who}. ${state[a.status]}` };
}

/** One sentence: the most likely reason, and what to do about it. */
function verdictOf(items: Item[], a: Account | null, skewMin: number): string {
  const bad = (id: string) => items.some((i) => i.id === id && !i.ok);
  if (bad('site')) return 'השרת של האתר לא עונה מהרשת הזו. כדאי לנסות מרשת אחרת, למשל מהטלפון עם חבילת גלישה.';
  if (['firebase', 'auth_domain', 'google', 'google_apis', 'token'].some(bad))
    return 'הרשת שאתה מחובר אליה חוסמת את שירותי הכניסה של Google, ולכן הכניסה לא עובדת. נסה מהטלפון עם חבילת גלישה (לא דרך ה-Wi-Fi), או מרשת אחרת.';
  if (bad('storage')) return 'הדפדפן לא מאפשר לאתר לשמור את הכניסה. נסה בחלון רגיל (לא פרטי), או אפשר עוגיות ונתוני אתרים לאתר הזה.';
  if (bad('clock')) return `השעון במחשב לא מדויק (בערך ${Math.abs(skewMin)} דקות). כדאי לכוון אותו לעדכון אוטומטי בהגדרות התאריך והשעה, ולנסות שוב.`;
  if (a?.signedIn && a.status === 'pending')
    return `אתה מחובר עם ${a.email}, ושם הבקשה עוד ממתינה לאישור. אם נרשמת בעבר עם כתובת או חשבון אחר, צא והיכנס איתו.`;
  if (a?.signedIn && a.status === 'rejected') return 'הבקשה של החשבון שאתה מחובר אליו נדחתה. כדאי לפנות לאחראי התורנויות.';
  if (a?.signedIn && a.status === 'left') return 'החשבון שאתה מחובר אליו סומן כעזב. כדאי לפנות לאחראי התורנויות.';
  if (a?.signedIn && a.serverVerified === false)
    return 'כתובת המייל של החשבון עוד לא אומתה. אפשר לפתוח את הקישור שנשלח במייל, או לבקש מאחראי התורנויות לאשר אותה ידנית.';
  if (a?.apiError) return `השרת לא קיבל את הכניסה (${a.apiError}). התוצאות נשלחו למנהל האתר.`;
  if (a?.signedIn && !a.status) return `אתה מחובר עם ${a.email}, אבל עוד לא מילאת את טופס ההצטרפות. אם יש לך חשבון אחר שכבר אושר, צא והיכנס איתו.`;
  if (a?.signedIn) return 'הכל תקין מכאן, ואתה מחובר לחשבון פעיל. אם משהו עדיין לא עובד, כתוב למטה מה קורה ושלח.';
  return 'החיבור תקין. אם הכניסה עדיין לא עובדת, נסה "ניסיון כניסה עם Google" למטה, או כתוב מה קורה ושלח.';
}

export function CheckPage() {
  const [items, setItems] = useState<Item[]>([]);
  const [verdict, setVerdict] = useState<string | null>(null);
  const [reportId, setReportId] = useState<number | null>(null);
  const [note, setNote] = useState('');
  const [noteSent, setNoteSent] = useState(false);
  const [googleResult, setGoogleResult] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const started = useRef(false);

  const run = async () => {
    const out: Item[] = [];
    const add = (it: Item) => {
      out.push(it);
      setItems([...out]);
    };

    // The site itself, and the computer's clock.
    let skewMin = 0;
    let firebase: { apiKey: string; authDomain: string } | null = null;
    try {
      const t0 = Date.now();
      const res = await timeout(fetch('/api/config', { cache: 'no-store' }));
      const config = (await res.json()) as { serverTime?: string; firebase?: { apiKey: string; authDomain: string } };
      add({ id: 'site', title: 'השרת של האתר', ok: res.ok, note: res.ok ? `עונה (${Date.now() - t0} מילישניות)` : `שגיאה ${res.status}` });
      if (config.serverTime) {
        skewMin = Math.round((Date.now() - Date.parse(config.serverTime)) / 60_000);
        add({ id: 'clock', title: 'השעון במחשב', ok: Math.abs(skewMin) <= 5, note: Math.abs(skewMin) <= 5 ? 'מדויק' : `לא מדויק, בערך ${Math.abs(skewMin)} דקות` });
      }
      if (config.firebase?.apiKey) firebase = config.firebase;
    } catch (e) {
      add({ id: 'site', title: 'השרת של האתר', ok: false, note: `לא עונה (${e instanceof Error ? e.message : 'שגיאה'})` });
    }

    const storage = await storageWorks();
    add({ id: 'storage', title: 'שמירת הכניסה בדפדפן', ok: storage === null, note: storage ?? 'אפשרית' });

    // The services signing in goes through: Firebase, its sign-in page, and Google's.
    if (firebase) {
      const key = encodeURIComponent(firebase.apiKey);
      try {
        const r = await timeout(fetch(`https://identitytoolkit.googleapis.com/v1/projects?key=${key}`));
        const j = (await r.json()) as { authorizedDomains?: string[] };
        const authorized = (j.authorizedDomains ?? []).includes(window.location.hostname);
        add({
          id: 'firebase',
          title: 'שירות הכניסה (Firebase)',
          ok: r.ok && authorized,
          note: !r.ok ? `שגיאה ${r.status}` : authorized ? 'זמין' : 'כתובת האתר לא מאושרת ב-Firebase',
        });
      } catch {
        add({ id: 'firebase', title: 'שירות הכניסה (Firebase)', ok: false, note: 'חסום או לא זמין מהרשת הזו' });
      }
      const checks: [string, string, string][] = [
        ['auth_domain', 'חלון הכניסה של Firebase', `https://${firebase.authDomain}/__/auth/iframe?apiKey=${key}`],
        ['google', 'הכניסה של Google', 'https://accounts.google.com/generate_204'],
        ['google_apis', 'הספריות של Google', 'https://apis.google.com/js/api.js'],
        ['token', 'חידוש הכניסה', `https://securetoken.googleapis.com/v1/token?key=${key}`],
      ];
      const reached = await Promise.all(checks.map(([, , url]) => reachable(url)));
      checks.forEach(([id, title], i) => add({ id, title, ok: reached[i], note: reached[i] ? 'זמין' : 'חסום או לא זמין מהרשת הזו' }));
    }

    // Who is signed in on this browser, and what the server makes of it.
    let account: Account | null = null;
    try {
      const client = await timeout(initAuth());
      account = await timeout(client.diagnose());
      if (account.signedIn) {
        try {
          const r = await timeout(api<{ emailVerified: boolean; me: Me | null }>('GET', '/api/me'));
          account = { ...account, serverVerified: r.emailVerified, status: r.me?.status ?? null };
        } catch (e) {
          account = { ...account, apiError: e instanceof ApiError ? e.message : e instanceof Error ? e.message : 'שגיאה' };
        }
      }
      const d = describeAccount(account);
      add({ id: 'account', title: 'החשבון בדפדפן הזה', ...d });
    } catch (e) {
      add({ id: 'account', title: 'החשבון בדפדפן הזה', ok: false, note: `הכניסה לא נטענה: ${e instanceof Error ? e.message : 'שגיאה'}` });
    }

    const v = verdictOf(out, account, skewMin);
    setVerdict(v);
    // Sent by itself: the person does not have to do anything for staff to see it.
    const id = await report('check', out.every((i) => i.ok) ? 'ok' : out.filter((i) => !i.ok).map((i) => i.id).join(','), v, {
      results: out.map(({ id: itemId, title, ok, note: itemNote }) => ({ id: itemId, title, ok, note: itemNote })),
      account: account && {
        signedIn: account.signedIn,
        email: account.email,
        emailVerified: account.emailVerified,
        serverVerified: account.serverVerified ?? null,
        status: account.status ?? null,
        providers: account.providers,
      },
      skewMin,
      online: navigator.onLine,
      language: navigator.language,
      screen: `${window.screen.width}x${window.screen.height}`,
    });
    setReportId(id);
  };

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void run();
  }, []);

  const tryGoogle = async () => {
    setBusy('google');
    setGoogleResult(null);
    try {
      const client = await initAuth();
      if (!client.google) throw new Error('כניסה עם Google לא זמינה כאן');
      await client.google();
      const d = await client.diagnose();
      setGoogleResult(`הכניסה עם Google הצליחה: ${d.email}. אפשר לחזור לאתר.`);
      void report('check', 'google-ok', 'ניסיון כניסה עם Google הצליח', { email: d.email, reportId });
    } catch (e) {
      const code = (e as { code?: string }).code ?? '';
      setGoogleResult(`הכניסה עם Google נכשלה: ${authErrorMessage(e)}${code ? ` (${code})` : ''}`);
      reportFailure('check-google', e);
    } finally {
      setBusy(null);
    }
  };

  const sendNote = async () => {
    setBusy('note');
    const id = await report('note', 'note', note.trim().slice(0, 1000), { reportId });
    setBusy(null);
    if (id !== null) setNoteSent(true);
  };

  const done = verdict !== null;
  const canTryGoogle = siteConfig()?.devAuth === false && items.some((i) => i.id === 'firebase' && i.ok);
  return (
    <Frame>
      <div className="space-y-4">
        <h2 className="text-lg font-semibold">בדיקת חיבור</h2>
        <p className="text-sm text-gray-600">הבדיקה בודקת מהדפדפן הזה את כל מה שהכניסה לאתר צריכה, ושולחת את התוצאות למנהל האתר.</p>
        <ul className="space-y-1.5 text-sm">
          {items.map((i) => (
            <li key={i.id} className="flex gap-2">
              <span className={`w-4 shrink-0 font-bold ${i.ok ? 'text-emerald-700' : 'text-red-700'}`}>{i.ok ? '✓' : '✗'}</span>
              <span>
                <span className="font-medium">{i.title}</span>
                <span className={i.ok ? 'text-gray-500' : 'text-red-700'}> · {i.note}</span>
              </span>
            </li>
          ))}
          {!done && <li className="text-gray-400">בודק…</li>}
        </ul>
        {done && (
          <div className="space-y-3">
            <p className="rounded-xl bg-gray-50 px-3 py-2 text-sm font-medium text-gray-800">{verdict}</p>
            <p className="text-xs text-gray-500">{reportId !== null ? `התוצאות נשלחו למנהל האתר (דוח ${reportId}).` : 'לא הצלחתי לשלוח את התוצאות. אפשר לצלם את המסך.'}</p>
            {canTryGoogle && (
              <div className="space-y-2">
                <Button kind="secondary" busy={busy === 'google'} onClick={() => void tryGoogle()}>
                  ניסיון כניסה עם Google
                </Button>
                {googleResult && <p className="text-sm">{googleResult}</p>}
              </div>
            )}
            {noteSent ? (
              <p className="text-sm text-emerald-700">ההערה נשלחה. תודה!</p>
            ) : (
              <div className="space-y-2">
                <TextArea value={note} rows={2} maxLength={1000} onChange={(e) => setNote(e.target.value)} placeholder="מה לא עובד? למשל: לוחץ על כניסה עם Google וחוזר לאותו מסך" />
                <Button kind="secondary" disabled={!note.trim()} busy={busy === 'note'} onClick={() => void sendNote()}>
                  שליחת הערה
                </Button>
              </div>
            )}
            <a href="/" className="block text-sm text-emerald-700 underline">
              חזרה לאתר
            </a>
          </div>
        )}
      </div>
    </Frame>
  );
}

export const isCheckPage = () => window.location.pathname.startsWith('/check');
