import { initializeApp } from 'firebase/app';
import {
  createUserWithEmailAndPassword,
  getAuth,
  GoogleAuthProvider,
  onAuthStateChanged,
  sendEmailVerification,
  sendPasswordResetEmail,
  signInWithEmailAndPassword,
  signInWithPopup,
  signOut,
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
  resendVerification?(): Promise<void>;
  reload?(): Promise<AuthUser | null>;
  // dev only
  devSignIn?(email: string): void;
}

interface Config {
  firebase: { apiKey: string; authDomain: string; projectId: string };
  devAuth: boolean;
}

let client: AuthClient | null = null;
export const authClient = () => {
  if (!client) throw new Error('auth not initialised');
  return client;
};

export async function initAuth(): Promise<AuthClient> {
  const res = await fetch('/api/config');
  if (!res.ok) throw new Error('השרת לא זמין');
  const config = (await res.json()) as Config;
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
  const toUser = () => (auth.currentUser ? { email: auth.currentUser.email ?? '', emailVerified: auth.currentUser.emailVerified } : null);
  return {
    kind: 'firebase',
    onChange: (cb) => onAuthStateChanged(auth, () => cb(toUser())),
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
    emailSignUp: async (email, password) => {
      const cred = await createUserWithEmailAndPassword(auth, email, password);
      await sendEmailVerification(cred.user);
    },
    resetPassword: (email) => sendPasswordResetEmail(auth, email),
    resendVerification: async () => {
      if (auth.currentUser) await sendEmailVerification(auth.currentUser);
    },
    reload: async () => {
      await auth.currentUser?.reload();
      await auth.currentUser?.getIdToken(true); // refresh the email_verified claim
      return toUser();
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
      return email ? { 'x-dev-email': email } : {};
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
  'auth/too-many-requests': 'יותר מדי ניסיונות. נסה שוב בעוד כמה דקות.',
  'auth/network-request-failed': 'אין חיבור לרשת',
  'auth/unauthorized-domain': 'הכתובת של האתר לא מאושרת ב-Firebase (Authorized domains).',
};

export function authErrorMessage(err: unknown): string {
  const code = (err as { code?: string })?.code ?? '';
  return FIREBASE_ERRORS[code] ?? (err instanceof Error ? err.message : 'משהו השתבש');
}
