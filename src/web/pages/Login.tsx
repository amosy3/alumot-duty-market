import { useEffect, useState } from 'react';
import { authClient, authErrorMessage, type AuthUser } from '../auth';
import { Button, Card, ErrorBox, Field, Input } from '../ui';

export function Frame({ children }: { children: React.ReactNode }) {
  return (
    <div className="mx-auto flex min-h-screen max-w-md flex-col justify-center gap-6 px-4 py-10">
      <div className="text-center">
        <div className="mx-auto mb-3 flex h-14 w-14 items-center justify-center rounded-2xl bg-emerald-600 text-2xl text-white">✿</div>
        <h1 className="text-2xl font-bold text-gray-900">בורסת התורנויות</h1>
        <p className="text-sm text-gray-500">אלומות</p>
      </div>
      <Card>{children}</Card>
    </div>
  );
}

export function Login({ authUser, onVerified }: { authUser: AuthUser | null; onVerified: (u: AuthUser | null) => void }) {
  if (authUser && !authUser.emailVerified) return <VerifyEmail email={authUser.email} onVerified={onVerified} />;
  if (authClient().kind === 'dev') return <DevLogin />;
  return <LoginForm />;
}

function LoginForm() {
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
    } finally {
      setBusy(null);
    }
  };

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (mode === 'reset')
      return void go('form', async () => {
        await client.resetPassword!(email);
        setInfo('אם יש חשבון עם הכתובת הזו, נשלח אליה קישור לאיפוס סיסמה.');
      });
    void go('form', () => (mode === 'signin' ? client.emailSignIn!(email, password) : client.emailSignUp!(email, password)));
  };

  return (
    <Frame>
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

function VerifyEmail({ email, onVerified }: { email: string; onVerified: (u: AuthUser | null) => void }) {
  const client = authClient();
  const [msg, setMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const check = async () => {
    setBusy(true);
    setError(null);
    try {
      const u = await client.reload!();
      if (u?.emailVerified) onVerified(u);
      else setError('הכתובת עדיין לא אומתה. פתח את הקישור במייל ונסה שוב.');
    } catch (e) {
      setError(authErrorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  // Back on this tab after clicking the link: continue by itself.
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return;
      client.reload!()
        .then((u) => u?.emailVerified && onVerified(u))
        .catch(() => {});
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [client, onVerified]);
  return (
    <Frame>
      <div className="space-y-4">
        <h2 className="text-lg font-semibold">צריך לאמת את כתובת המייל</h2>
        <p className="text-sm text-gray-600">
          שלחנו קישור אימות ל-<span dir="ltr" className="font-medium">{email}</span>. אחרי שתפתח אותו, לחץ "אימתתי".
        </p>
        <p className="text-xs text-gray-500">
          המייל נשלח דרך Firebase, שירות הכניסה של Google שהאתר משתמש בו, מכתובת שמסתיימת ב-<span dir="ltr">firebaseapp.com</span>. לא הגיע תוך
          דקה? כדאי לבדוק בספאם.
        </p>
        <ErrorBox error={error} />
        {msg && <p className="text-sm text-emerald-700">{msg}</p>}
        <div className="flex flex-wrap gap-2">
          <Button busy={busy} onClick={() => void check()}>
            אימתתי
          </Button>
          <Button
            kind="secondary"
            onClick={() =>
              client
                .resendVerification!()
                .then(() => setMsg('נשלח מייל נוסף'))
                .catch((e) => setError(authErrorMessage(e)))
            }
          >
            שלח שוב
          </Button>
          <Button kind="ghost" onClick={() => void client.signOut()}>
            יציאה
          </Button>
        </div>
      </div>
    </Frame>
  );
}

function DevLogin() {
  const [email, setEmail] = useState('');
  return (
    <Frame>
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
