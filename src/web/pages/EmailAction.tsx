import { useEffect, useRef, useState } from 'react';
import { api, ApiError } from '../api';
import { authClient, authErrorMessage } from '../auth';
import { Button, ErrorBox, Field, Input, Spinner } from '../ui';
import { Frame } from './Login';

type State =
  | { kind: 'working' }
  | { kind: 'done'; title: string; text: string; action: string }
  | { kind: 'reset'; email: string }
  | { kind: 'error'; text: string };

/** Only addresses on this site, so a crafted link cannot send people elsewhere. */
function sameSite(raw: string | null): string {
  if (!raw) return '/';
  try {
    const url = new URL(raw, window.location.origin);
    return url.origin === window.location.origin ? `${url.pathname}${url.search}${url.hash}` : '/';
  } catch {
    return '/';
  }
}

const RETRY_HINT: Record<string, string> = {
  verifyEmail: 'אם כבר אימתת את הכתובת, פשוט היכנס. אחרת, היכנס ובקש מייל אימות חדש.',
  siteVerify: 'אם כבר אימתת את הכתובת, פשוט היכנס. אחרת, היכנס ובקש מייל אימות חדש.',
  resetPassword: 'אפשר לבקש קישור חדש במסך הכניסה, ב"שכחתי סיסמה".',
};

/**
 * Where the links in the account emails land: verifying an address (the site's own link, or Firebase's),
 * resetting a password, undoing an address change.
 */
export function EmailAction() {
  const params = new URLSearchParams(window.location.search);
  const mode = params.get('mode') ?? '';
  const code = params.get('oobCode') ?? '';
  const token = params.get('token') ?? '';
  const next = sameSite(params.get('continueUrl'));
  const [state, setState] = useState<State>({ kind: 'working' });
  const started = useRef(false); // a link's code works once

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    const verified = () => setState({ kind: 'done', title: 'כתובת המייל אומתה', text: 'תודה! אפשר להמשיך לבורסת התורנויות.', action: 'המשך לאתר' });
    if (mode === 'siteVerify') {
      if (!token) return setState({ kind: 'error', text: 'הקישור חסר או קטוע. נסה לפתוח אותו שוב מהמייל.' });
      void api('POST', '/api/verify-email/confirm', { token }).then(verified, (err) =>
        setState({ kind: 'error', text: err instanceof ApiError ? err.message : 'אין חיבור לשרת. נסה שוב בעוד רגע.' }),
      );
      return;
    }
    const actions = authClient().emailActions;
    const fail = (err: unknown) => setState({ kind: 'error', text: authErrorMessage(err) });
    if (!actions) return setState({ kind: 'error', text: 'קישורים ממיילים לא פעילים בהרצה מקומית.' });
    if (!code) return setState({ kind: 'error', text: 'הקישור חסר או קטוע. נסה לפתוח אותו שוב מהמייל.' });
    if (mode === 'verifyEmail') actions.verifyEmail(code).then(verified, fail);
    else if (mode === 'resetPassword') actions.checkResetCode(code).then((email) => setState({ kind: 'reset', email }), fail);
    else if (mode === 'recoverEmail')
      actions.recoverEmail(code).then(
        (email) =>
          setState({
            kind: 'done',
            title: 'כתובת המייל שוחזרה',
            text: `החשבון חזר לכתובת ${email}. אם לא אתה ביקשת לשנות אותה, כדאי לאפס את הסיסמה.`,
            action: 'לכניסה',
          }),
        fail,
      );
    else setState({ kind: 'error', text: 'הקישור לא מוכר.' });
  }, [code, mode, token]);

  return (
    <Frame>
      {state.kind === 'working' && (
        <div className="flex flex-col items-center gap-3 py-6 text-sm text-gray-600">
          <Spinner />
          רגע...
        </div>
      )}
      {state.kind === 'done' && (
        <div className="space-y-4 text-center">
          <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-emerald-100 text-2xl text-emerald-700">✓</div>
          <h2 className="text-lg font-semibold">{state.title}</h2>
          <p className="text-sm text-gray-600">{state.text}</p>
          <Button className="w-full" onClick={() => window.location.assign(next)}>
            {state.action}
          </Button>
        </div>
      )}
      {state.kind === 'reset' && (
        <ResetForm
          code={code}
          email={state.email}
          onDone={() => setState({ kind: 'done', title: 'הסיסמה עודכנה', text: 'אפשר להיכנס עם הסיסמה החדשה.', action: 'לכניסה' })}
        />
      )}
      {state.kind === 'error' && (
        <div className="space-y-4">
          <h2 className="text-lg font-semibold">הקישור לא עבד</h2>
          <ErrorBox error={state.text} />
          {RETRY_HINT[mode] && <p className="text-sm text-gray-600">{RETRY_HINT[mode]}</p>}
          <Button kind="secondary" onClick={() => window.location.assign('/')}>
            לאתר
          </Button>
        </div>
      )}
    </Frame>
  );
}

function ResetForm({ code, email, onDone }: { code: string; email: string; onDone: () => void }) {
  const [password, setPassword] = useState('');
  const [again, setAgain] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (password.length < 6) return setError('סיסמה של 6 תווים לפחות');
    if (password !== again) return setError('הסיסמאות לא זהות');
    setBusy(true);
    try {
      await authClient().emailActions!.confirmReset(code, password);
      onDone();
    } catch (err) {
      setError(authErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="space-y-4" onSubmit={(e) => void submit(e)}>
      <h2 className="text-lg font-semibold">סיסמה חדשה</h2>
      <p className="text-sm text-gray-600">
        לחשבון <span dir="ltr">{email}</span>
      </p>
      <Field label="סיסמה חדשה">
        <Input type="password" autoComplete="new-password" dir="ltr" value={password} onChange={(e) => setPassword(e.target.value)} />
      </Field>
      <Field label="שוב, לאימות">
        <Input type="password" autoComplete="new-password" dir="ltr" value={again} onChange={(e) => setAgain(e.target.value)} />
      </Field>
      <ErrorBox error={error} />
      <Button type="submit" className="w-full" busy={busy}>
        שמירת הסיסמה
      </Button>
    </form>
  );
}
