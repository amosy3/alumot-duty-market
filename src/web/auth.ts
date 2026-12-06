import { initializeApp } from 'firebase/app';
import {
  applyActionCode,
  checkActionCode,
  confirmPasswordReset,
  createUserWithEmailAndPassword,
  getAuth,
  GoogleAuthProvider,
  onIdTokenChanged,
  sendEmailVerification,
  sendPasswordResetEmail,
  signInWithEmailAndPassword,
  signInWithPopup,
  signOut,
  verifyPasswordResetCode,
  type ActionCodeSettings,
  type Auth,
} from 'firebase/auth';

export interface AuthUser {
  email: string;
  emailVerified: boolean;
}

export interface AuthClient {
  kind: 'firebase' | 'dev';
  onChange(cb: (user: AuthUser | null) => void): () => void;
  headers(): Promise<Record<string, string>>;
  signOut(): Promise<void>;
  // firebase only
  google?(): Promise<void>;
  emailSignIn?(email: string, password: string): Promise<void>;
  emailSignUp?(email: string, password: string): Promise<void>;
  resetPassword?(email: string): Promise<void>;
  /** Firebase's own verification email: the fallback when the site cannot send its own. */
  resendVerification?(): Promise<void>;
  /** This browser created the account a moment ago (Firebase sends nothing by itself). */
  justSignedUp?(): boolean;
  reload?(): Promise<AuthUser | null>;
  /** The links in Firebase's emails, handled on our own page (/auth/action). */
  emailActions?: EmailActions;
  // dev only
  devSignIn?(email: string): void;
}

export interface EmailActions {
  verifyEmail(code: string): Promise<void>;
  /** Returns the account's email. */
  checkResetCode(code: string): Promise<string>;
  confirmReset(code: string, password: string): Promise<void>;
  /** Undoes an email change; returns the restored email. */
  recoverEmail(code: string): Promise<string>;
}

interface Config {
  firebase: { apiKey: string; authDomain: string; projectId: string };
  devAuth: boolean;
  mailFrom: string | null;
}

let client: AuthClient | null = null;
let senderAddress: string | null = null;
/** The address email notices come from, when email is set up. */
export const mailFrom = () => senderAddress;
export const authClient = () => {
  if (!client) throw new Error('auth not initialised');
  return client;
};

export async function initAuth(): Promise<AuthClient> {
  const res = await fetch('/api/config');
  if (!res.ok) throw new Error('השרת לא זמין');
  const config = (await res.json()) as Config;
  senderAddress = config.mailFrom ?? null;
  client = config.devAuth ? devClient() : firebaseClient(config);
  return client;
}

function firebaseClient(config: Config): AuthClient {
  if (!config.firebase.apiKey || !config.firebase.projectId) {
    throw new Error('ההתחברות עדיין לא הוגדרה: חסרים ערכי Firebase בהגדרות השרת.');
  }
  const app = initializeApp(config.firebase);
  const auth: Auth = getAuth(app);
  auth.languageCode = 'he';
  // Links in Firebase's emails carry the site's address, so the "continue" step lands back here.
  const withContinue = async (send: (settings?: ActionCodeSettings) => Promise<void>) => {
    try {
      await send({ url: `${window.location.origin}/` });
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === 'auth/unauthorized-continue-uri' || code === 'auth/invalid-continue-uri') await send();
      else throw err;
    }
  };
  const toUser = () => (auth.currentUser ? { email: auth.currentUser.email ?? '', emailVerified: auth.currentUser.emailVerified } : null);
  let signedUpUid: string | null = null;
  return {
    kind: 'firebase',
    // onIdTokenChanged, not onAuthStateChanged: signing in with Google over an unverified account with the same
    // address keeps the same uid, and Firebase tells onAuthStateChanged only when the uid changes.
    onChange: (cb) => {
      let last: string | null = null;
      return onIdTokenChanged(auth, () => {
        const u = toUser();
        const key = u ? `${auth.currentUser?.uid}|${u.email}|${u.emailVerified}` : '';
        if (key === last) return; // the hourly token refresh changes nothing here
        last = key;
        cb(u);
      });
    },
    headers: async (): Promise<Record<string, string>> => {
      const token = await auth.currentUser?.getIdToken();
      return token ? { authorization: `Bearer ${token}` } : {};
    },
    signOut: () => signOut(auth),
    google: async () => {
      await signInWithPopup(auth, new GoogleAuthProvider());
    },
    emailSignIn: async (email, password) => {
      await signInWithEmailAndPassword(auth, email, password);
    },
    // The verification email is sent by the verify screen, through the site when it can.
    emailSignUp: async (email, password) => {
      const cred = await createUserWithEmailAndPassword(auth, email, password);
      signedUpUid = cred.user.uid;
    },
    justSignedUp: () => signedUpUid !== null && signedUpUid === auth.currentUser?.uid,
    resetPassword: (email) => withContinue((s) => sendPasswordResetEmail(auth, email, s)),
    resendVerification: async () => {
      const user = auth.currentUser;
      if (user) await withContinue((s) => sendEmailVerification(user, s));
    },
    reload: async () => {
      await auth.currentUser?.reload();
      await auth.currentUser?.getIdToken(true); // refresh the email_verified claim
      return toUser();
    },
    emailActions: {
      verifyEmail: async (code) => {
        await applyActionCode(auth, code);
        // Signed in on this browser: refresh now, so the site opens without another click.
        await auth.authStateReady();
        if (auth.currentUser) {
          await auth.currentUser.reload();
          await auth.currentUser.getIdToken(true);
        }
      },
      checkResetCode: (code) => verifyPasswordResetCode(auth, code),
      confirmReset: (code, password) => confirmPasswordReset(auth, code, password),
      recoverEmail: async (code) => {
        const info = await checkActionCode(auth, code);
        await applyActionCode(auth, code);
        return info.data.email ?? '';
      },
    },
  };
}

/** Local development: the server accepts a typed email. Only enabled on localhost with DEV_AUTH=1. */
function devClient(): AuthClient {
  const KEY = 'dev-email';
  let listeners: ((u: AuthUser | null) => void)[] = [];
  const current = () => {
    const email = localStorage.getItem(KEY);
    return email ? { email, emailVerified: true } : null;
  };
  const emit = () => listeners.forEach((l) => l(current()));
  return {
    kind: 'dev',
    onChange: (cb) => {
      listeners.push(cb);
      setTimeout(() => cb(current()), 0);
      return () => (listeners = listeners.filter((l) => l !== cb));
    },
    headers: async (): Promise<Record<string, string>> => {
      const email = localStorage.getItem(KEY);
      if (!email) return {};
      // localStorage 'dev-unverified' = '1': act as an account whose address is not verified yet.
      return localStorage.getItem('dev-unverified') === '1' ? { 'x-dev-email': email, 'x-dev-unverified': '1' } : { 'x-dev-email': email };
    },
    signOut: async () => {
      localStorage.removeItem(KEY);
      emit();
    },
    devSignIn: (email) => {
      localStorage.setItem(KEY, email.trim().toLowerCase());
      emit();
    },
  };
}

const FIREBASE_ERRORS: Record<string, string> = {
  'auth/invalid-credential': 'אימייל או סיסמה שגויים',
  'auth/wrong-password': 'אימייל או סיסמה שגויים',
  'auth/user-not-found': 'אין משתמש עם האימייל הזה',
  'auth/email-already-in-use': 'כבר יש חשבון עם האימייל הזה. אפשר להיכנס או לאפס סיסמה.',
  'auth/weak-password': 'סיסמה חלשה מדי: לפחות 6 תווים',
  'auth/invalid-email': 'כתובת אימייל לא תקינה',
  'auth/popup-blocked': 'הדפדפן חסם את חלון הכניסה. אפשר לאשר חלונות קופצים או להיכנס עם אימייל וסיסמה.',
  'auth/popup-closed-by-user': 'חלון הכניסה נסגר לפני שהכניסה הסתיימה',
  'auth/cancelled-popup-request': 'חלון הכניסה נסגר לפני שהכניסה הסתיימה',
  'auth/operation-not-allowed': 'שיטת הכניסה הזו לא מופעלת ב-Firebase (Authentication → Sign-in method).',
  'auth/too-many-requests': 'יותר מדי ניסיונות. נסה שוב בעוד כמה דקות.',
  'auth/network-request-failed': 'אין חיבור לרשת',
  'auth/unauthorized-domain': 'הכניסה עם Google לא זמינה כרגע: כתובת האתר לא מאושרת ב-Firebase (Authorized domains). בינתיים אפשר להיכנס עם אימייל וסיסמה.',
  'auth/expired-action-code': 'פג התוקף של הקישור.',
  'auth/invalid-action-code': 'הקישור לא תקין, או שכבר השתמשו בו.',
  'auth/user-disabled': 'החשבון הזה הושבת.',
};

export function authErrorMessage(err: unknown): string {
  const code = (err as { code?: string })?.code ?? '';
  return FIREBASE_ERRORS[code] ?? (err instanceof Error ? err.message : 'משהו השתבש');
}
