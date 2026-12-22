import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError } from '../api';
import { authClient, authErrorMessage, mailFrom, siteConfig, type AuthUser } from '../auth';
import { Button, Card, ErrorBox, Field, Input } from '../ui';
import { reportFailure } from '../report';
import { useLatestVersion } from '../version';

export function Frame({ children, help }: { children: React.ReactNode; help?: boolean }) {
  return (
    <div className="mx-auto flex min-h-screen max-w-md flex-col justify-center gap-6 px-4 py-10">
      <div className="text-center">
        <div className="mx-auto mb-3 flex h-14 w-14 items-center justify-center rounded-2xl bg-emerald-600 text-2xl text-white">✿</div>
        <h1 className="text-2xl font-bold text-gray-900">בורסת התורנויות</h1>
        <p className="text-sm text-gray-500">אלומות</p>
      </div>
      <Card>{children}</Card>
      {help && (
        <p className="text-center text-sm text-gray-500">
          יש בעיה בכניסה?{' '}
          <a href="/check" className="text-emerald-700 underline">
            בדיקת חיבור
          </a>
        </p>
      )}
    </div>
  );
}

/** `check` asks again whether the address is verified (by Firebase's link or the site's own); true lets the person in. */
export function Login({ authUser, check }: { authUser: AuthUser | null; check: () => Promise<boolean> }) {
  if (authUser) return <VerifyEmail email={authUser.email} check={check} />;
  if (authClient().kind === 'dev') return <DevLogin />;
  return <LoginForm />;
}

function LoginForm() {
  useLatestVersion();
  const client = authClient();
  const [mode, setMode] = useState<'signin' | 'signup' | 'reset'>('signin');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const go = async (key: string, fn: () => Promise<void>) => {
    setError(null);
    setInfo(null);
    setBusy(key);
    try {
      await fn();
    } catch (e) {
      setError(authErrorMessage(e));
      reportFailure(key, e);
    } finally {
      setBusy(null);
    }
  };

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (mode === 'reset')
      return void go('form', async () => {
        await client.resetPassword!(email);
        // Firebase sends this one, from its own address, and says nothing when there is no such account.
        const domain = siteConfig()?.firebase?.authDomain;
        setInfo(
          `אם יש חשבון עם הכתובת הזו, נשלח אליה קישור לאיפוס סיסמה${domain ? `, מהכתובת noreply@${domain}` : ''}. ` +
            'אם הוא לא מגיע תוך כמה דקות, כדאי לבדוק בספאם ולוודא שזו הכתובת שנרשמת איתה. עם חשבון Gmail אפשר גם פשוט להיכנס עם Google.',
        );
      });
    void go('form', () => (mode === 'signin' ? client.emailSignIn!(email, password) : client.emailSignUp!(email, password)));
  };

  return (
    <Frame help>
      <div className="space-y-4">
        {mode !== 'reset' && (
          <>
            <Button kind="secondary" className="w-full py-2.5" busy={busy === 'google'} onClick={() => void go('google', client.google!)}>
              <GoogleIcon /> כניסה עם Google
            </Button>
            <div className="flex items-center gap-3 text-xs text-gray-400">
              <span className="h-px flex-1 bg-gray-200" />
              או עם אימייל
              <span className="h-px flex-1 bg-gray-200" />
            </div>
          </>
        )}
        <form onSubmit={submit} className="space-y-3">
          <Field label="אימייל">
            <Input type="email" required autoComplete="email" dir="ltr" value={email} onChange={(e) => setEmail(e.target.value)} />
          </Field>
          {mode !== 'reset' && (
            <Field label="סיסמה" hint={mode === 'signup' ? 'לפחות 6 תווים. נשלח אליך מייל לאימות הכתובת.' : undefined}>
              <Input
                type="password"
                required
                minLength={6}
                autoComplete={mode === 'signup' ? 'new-password' : 'current-password'}
                dir="ltr"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            </Field>
          )}
          <ErrorBox error={error} />
          {info && <p className="rounded-xl bg-emerald-50 px-3 py-2 text-sm text-emerald-800">{info}</p>}
          <Button type="submit" className="w-full py-2.5" busy={busy === 'form'}>
            {mode === 'signin' ? 'כניסה' : mode === 'signup' ? 'יצירת חשבון' : 'שליחת קישור לאיפוס'}
          </Button>
        </form>
        <div className="flex justify-between text-sm">
          {mode === 'signin' ? (
            <>
              <button className="text-emerald-700 hover:underline" onClick={() => setMode('signup')}>
                אין לי חשבון
              </button>
              <button className="text-gray-500 hover:underline" onClick={() => setMode('reset')}>
                שכחתי סיסמה
              </button>
            </>
          ) : (
            <button className="text-emerald-700 hover:underline" onClick={() => setMode('signin')}>
              חזרה לכניסה
            </button>
          )}
        </div>
      </div>
    </Frame>
  );
}

type SendOutcome = { status: 'sent'; to: string } | { status: 'wait'; retryAfter: number } | { status: 'verified' } | { status: 'fallback' };

const COOLDOWN_S = 60;
const isGmail = (email: string) => /@(gmail|googlemail)\.com$/i.test(email);

function VerifyEmail({ email, check }: { email: string; check: () => Promise<boolean> }) {
  useLatestVersion();
  const client = authClient();
  /** Who sent the last link: the site, from its own address, or Firebase. */
  const [via, setVia] = useState<'site' | 'firebase' | null>(null);
  const [waitUntil, setWaitUntil] = useState(0);
  const [msg, setMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now());
  const opened = useRef(false);

  const cooldown = (seconds: number) => setWaitUntil(Date.now() + seconds * 1000);

  const send = useCallback(
    async (auto: boolean) => {
      setError(null);
      setMsg(null);
      if (!auto) setBusy('send');
      try {
        const r = await api<SendOutcome>('POST', '/api/verify-email/send', { auto });
        if (r.status === 'verified') await check();
        else if (r.status === 'sent') {
          setVia('site');
          cooldown(COOLDOWN_S);
          if (!auto) setMsg('נשלח מייל חדש. הקישור מהמייל הקודם כבר לא פעיל.');
        } else if (r.status === 'wait') {
          setVia('site');
          cooldown(r.retryAfter);
        } else if (!auto || client.justSignedUp?.()) {
          // The site cannot send right now: Firebase sends its own email instead.
          await client.resendVerification!();
          setVia('firebase');
          cooldown(COOLDOWN_S);
          if (!auto) setMsg('נשלח מייל חדש');
        } else setVia('firebase');
      } catch (e) {
        setError(e instanceof ApiError ? e.message : authErrorMessage(e));
        reportFailure(auto ? 'verify-auto-send' : 'verify-send', e);
      } finally {
        setBusy(null);
      }
    },
    [check, client],
  );

  // On opening: send the first link (the server sends only if this address never got one).
  useEffect(() => {
    if (opened.current) return;
    opened.current = true;
    void send(true);
  }, [send]);

  // Back on this tab after clicking the link: continue by itself.
  useEffect(() => {
    const onVisible = () => document.visibilityState === 'visible' && void check().catch(() => {});
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [check]);

  const left = Math.max(0, Math.ceil((waitUntil - now) / 1000));
  useEffect(() => {
    if (left <= 0) return;
    const t = setTimeout(() => setNow(Date.now()), 1000);
    return () => clearTimeout(t);
  }, [left, now]);

  const confirm = async () => {
    setBusy('check');
    setError(null);
    setMsg(null);
    try {
      if (!(await check())) setError('הכתובת עדיין לא אומתה. פתח את הקישור במייל ונסה שוב.');
    } catch (e) {
      setError(e instanceof ApiError ? e.message : authErrorMessage(e));
      reportFailure('verify-check', e);
    } finally {
      setBusy(null);
    }
  };

  const google = async () => {
    setBusy('google');
    setError(null);
    try {
      await client.google!();
      // Google took over this same account (same uid), so nothing else announces the change: ask now.
      if (!(await check())) setError('הכניסה עם Google הצליחה, אבל הכתובת עדיין לא מאושרת. נסה ללחוץ "אימתתי".');
    } catch (e) {
      setError(e instanceof ApiError ? e.message : authErrorMessage(e));
      reportFailure('verify-google', e);
    } finally {
      setBusy(null);
    }
  };

  return (
    <Frame help>
      <div className="space-y-4">
        <h2 className="text-lg font-semibold">צריך לאמת את כתובת המייל</h2>
        <p className="text-sm text-gray-600">
          {via ? 'שלחנו קישור אימות ל-' : error ? 'עוד לא נשלח קישור אימות ל-' : 'שולחים קישור אימות ל-'}
          <span dir="ltr" className="font-medium">
            {email}
          </span>
          .{via && ' אחרי שתפתח אותו, לחץ "אימתתי".'}
        </p>
        {via === 'site' && (
          <p className="text-xs text-gray-500">
            המייל נשלח מהכתובת <span dir="ltr">{mailFrom()}</span>, בשם "בורסת התורנויות". לא הגיע תוך כמה דקות? כדאי לבדוק בספאם, ב-Gmail גם
            בכרטיסיות "קידומי מכירות" ו"עדכונים".
          </p>
        )}
        {via === 'firebase' && (
          <p className="text-xs text-gray-500">
            המייל נשלח דרך Firebase, שירות הכניסה של Google שהאתר משתמש בו, מכתובת שמסתיימת ב-<span dir="ltr">firebaseapp.com</span>. לא הגיע
            תוך כמה דקות? כדאי לבדוק בספאם.
          </p>
        )}
        <ErrorBox error={error} />
        {msg && <p className="text-sm text-emerald-700">{msg}</p>}
        <div className="flex flex-wrap gap-2">
          <Button busy={busy === 'check'} onClick={() => void confirm()}>
            אימתתי
          </Button>
          <Button kind="secondary" busy={busy === 'send'} disabled={left > 0} onClick={() => void send(false)}>
            {left > 0 ? `שלח שוב (${left})` : 'שלח שוב'}
          </Button>
          <Button kind="ghost" onClick={() => void client.signOut()}>
            יציאה
          </Button>
        </div>
        {isGmail(email) && client.google && (
          <div className="space-y-2 border-t border-gray-100 pt-4">
            <p className="text-sm text-gray-600">זו כתובת Gmail, אז אפשר גם להיכנס עם Google, בלי אימות.</p>
            <Button kind="secondary" className="w-full" busy={busy === 'google'} onClick={() => void google()}>
              <GoogleIcon /> כניסה עם Google
            </Button>
          </div>
        )}
      </div>
    </Frame>
  );
}

function DevLogin() {
  const [email, setEmail] = useState('');
  return (
    <Frame help>
      <form
        className="space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          authClient().devSignIn!(email);
        }}
      >
        <p className="rounded-xl bg-amber-50 px-3 py-2 text-sm text-amber-800">מצב פיתוח מקומי: כניסה עם אימייל בלבד, בלי סיסמה.</p>
        <Field label="אימייל">
          <Input type="email" required dir="ltr" value={email} onChange={(e) => setEmail(e.target.value)} />
        </Field>
        <Button type="submit" className="w-full">
          כניסה
        </Button>
      </form>
    </Frame>
  );
}

function GoogleIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 48 48" aria-hidden="true">
      <path fill="#FFC107" d="M43.6 20.5H42V20H24v8h11.3C33.7 32.7 29.3 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20 20-8.9 20-20c0-1.3-.1-2.4-.4-3.5z" />
      <path fill="#FF3D00" d="M6.3 14.7l6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z" />
      <path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.3 0-9.7-3.3-11.3-8l-6.5 5C9.5 39.6 16.2 44 24 44z" />
      <path fill="#1976D2" d="M43.6 20.5H42V20H24v8h11.3c-.8 2.2-2.2 4.2-4.1 5.6l6.2 5.2C37 39.2 44 34 44 24c0-1.3-.1-2.4-.4-3.5z" />
    </svg>
  );
}
