import { useCallback, useEffect, useState } from 'react';
import type { Me } from '../shared/types';
import { api, ApiError } from './api';
import { authClient, initAuth, type AuthUser } from './auth';
import { fmtNum, ROLE_LABEL } from './format';
import { CheckPage, isCheckPage } from './pages/Check';
import { Dashboard } from './pages/Dashboard';
import { EmailAction } from './pages/EmailAction';
import { History } from './pages/History';
import { HowItWorks } from './pages/HowItWorks';
import { Login } from './pages/Login';
import { Onboarding } from './pages/Onboarding';
import { Profile } from './pages/Profile';
import { AdminAuctions } from './pages/admin/Auctions';
import { AdminAnalytics } from './pages/admin/Analytics';
import { AdminSettings } from './pages/admin/Settings';
import { AdminUsers } from './pages/admin/Users';
import { reportFailure } from './report';
import { Button, ErrorBox, Loading, ToastProvider } from './ui';
import { useNewerVersion } from './version';

export function App() {
  return <ToastProvider>{isCheckPage() ? <CheckPage /> : <Root />}</ToastProvider>;
}

function useHashRoute(): string {
  const read = () => window.location.hash.replace(/^#/, '') || '/';
  const [route, setRoute] = useState(read);
  useEffect(() => {
    const on = () => setRoute(read());
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  return route;
}

function Root() {
  const [bootError, setBootError] = useState<string | null>(null);
  const [ready, setReady] = useState(false);
  const [authUser, setAuthUser] = useState<AuthUser | null | undefined>(undefined);
  const [me, setMe] = useState<Me | null | undefined>(undefined);
  /** The server's answer: an address counts as verified by Firebase's link or by the site's own. */
  const [verified, setVerified] = useState<boolean | undefined>(undefined);
  const [meError, setMeError] = useState<string | null>(null);

  useEffect(() => {
    let unsub = () => {};
    initAuth()
      .then((client) => {
        setReady(true);
        unsub = client.onChange((u) => {
          setAuthUser(u);
          setMe(undefined);
          setVerified(undefined);
        });
      })
      .catch((e) => {
        setBootError(e instanceof Error ? e.message : 'שגיאה בטעינה');
        reportFailure('boot', e);
      });
    return () => unsub();
  }, []);

  const refreshMe = useCallback(async () => {
    setMeError(null);
    try {
      const r = await api<{ emailVerified: boolean; me: Me | null }>('GET', '/api/me');
      setVerified(r.emailVerified);
      setMe(r.me);
    } catch (e) {
      setMeError(e instanceof ApiError ? e.message : 'השרת לא זמין');
      reportFailure('me', e);
    }
  }, []);

  useEffect(() => {
    if (authUser) void refreshMe();
  }, [authUser, refreshMe]);

  /** The verify screen asks again: Firebase's flag first (its own link), then the server. */
  const checkVerified = useCallback(async () => {
    await authClient().reload?.();
    const r = await api<{ emailVerified: boolean; me: Me | null }>('GET', '/api/me');
    if (r.emailVerified) {
      setMe(r.me);
      setVerified(true);
    }
    return r.emailVerified;
  }, []);

  if (bootError)
    return (
      <Centered>
        <ErrorBox error={bootError} />
        <a href="/check" className="text-center text-sm text-emerald-700 underline">
          בדיקת חיבור
        </a>
      </Centered>
    );
  // Links from the account emails (verify address, reset password) open on /auth/action.
  if (ready && window.location.pathname.startsWith('/auth/action')) return <EmailAction />;
  if (!ready || authUser === undefined) return <Loading />;
  if (!authUser) return <Login authUser={null} check={checkVerified} />;
  if (meError)
    return (
      <Centered>
        <ErrorBox error={meError} />
        <Button kind="secondary" onClick={() => void refreshMe()}>
          נסה שוב
        </Button>
        <a href="/check" className="text-center text-sm text-emerald-700 underline">
          בדיקת חיבור
        </a>
      </Centered>
    );
  if (verified === undefined) return <Loading />;
  if (!verified) return <Login authUser={authUser} check={checkVerified} />;
  if (me === undefined) return <Loading />;
  if (!me || me.status !== 'active') return <Onboarding me={me} onDone={refreshMe} />;
  return <Shell me={me} refreshMe={refreshMe} />;
}

function Centered({ children }: { children: React.ReactNode }) {
  return <div className="mx-auto flex max-w-md flex-col gap-4 px-4 py-16">{children}</div>;
}

const USER_NAV = [
  { path: '/', label: 'לוח בקרה' },
  { path: '/profile', label: 'הפרופיל שלי' },
  { path: '/history', label: 'היסטוריה' },
  { path: '/how', label: 'איך זה עובד' },
];
/** Settings are shared by every branch, so only admins see them. */
const STAFF_NAV = [
  { path: '/admin/auctions', label: 'ניהול מכרזים', adminOnly: false },
  { path: '/admin/users', label: 'משתמשים', adminOnly: false },
  { path: '/admin/settings', label: 'הגדרות', adminOnly: true },
  { path: '/admin/analytics', label: 'אנליטיקה', adminOnly: false },
];

function Shell({ me, refreshMe }: { me: Me; refreshMe: () => Promise<void> }) {
  const route = useHashRoute();
  const admin = me.role === 'admin';
  const staff = admin || me.role === 'officer';
  const nav = staff ? [...USER_NAV, ...STAFF_NAV.filter((n) => admin || !n.adminOnly)] : USER_NAV;
  const page = (() => {
    if (staff && route.startsWith('/admin/auctions')) return <AdminAuctions me={me} />;
    if (staff && route.startsWith('/admin/users')) return <AdminUsers me={me} />;
    if (admin && route.startsWith('/admin/settings')) return <AdminSettings />;
    if (staff && route.startsWith('/admin/analytics')) return <AdminAnalytics me={me} />;
    if (route.startsWith('/profile')) return <Profile me={me} />;
    if (route.startsWith('/history')) return <History />;
    if (route.startsWith('/how')) return <HowItWorks />;
    return <Dashboard onBalanceChange={refreshMe} />;
  })();
  const active = (p: string) => (p === '/' ? route === '/' : route.startsWith(p));
  const newer = useNewerVersion();

  return (
    <div className="min-h-screen pb-16">
      <header className="sticky top-0 z-30 border-b border-gray-200 bg-white/95 backdrop-blur">
        <div className="mx-auto flex max-w-5xl items-center justify-between gap-3 px-4 py-3">
          <a href="#/" className="flex items-center gap-2">
            <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-emerald-600 text-lg text-white">✿</span>
            <span>
              <span className="block font-bold leading-tight text-gray-900">בורסת התורנויות</span>
              <span className="block text-xs leading-tight text-gray-500">אלומות</span>
            </span>
          </a>
          <div className="flex items-center gap-2 text-sm">
            <span className="hidden text-gray-600 sm:inline">
              {me.fullName}
              {me.role !== 'user' && (
                <span className="text-gray-400">
                  {' '}
                  · {ROLE_LABEL[me.role]}
                  {me.role === 'officer' && me.branch ? `, ${me.branch}` : ''}
                </span>
              )}
            </span>
            <span className={`rounded-full px-3 py-1 font-semibold ${me.bankruptSince ? 'bg-red-100 text-red-700' : 'bg-emerald-50 text-emerald-800'}`}>
              {fmtNum(me.balance)} שיבולים
            </span>
            <Button kind="ghost" onClick={() => void authClient().signOut()}>
              יציאה
            </Button>
          </div>
        </div>
        <nav className="mx-auto flex max-w-5xl gap-1 overflow-x-auto px-3 pb-2">
          {nav.map((n) => (
            <a
              key={n.path}
              href={`#${n.path}`}
              className={`whitespace-nowrap rounded-xl px-3 py-1.5 text-sm ${active(n.path) ? 'bg-emerald-600 text-white' : 'text-gray-600 hover:bg-gray-100'}`}
            >
              {n.label}
            </a>
          ))}
        </nav>
        {newer && (
          <div className="border-t border-emerald-100 bg-emerald-50">
            <div className="mx-auto flex max-w-5xl items-center justify-between gap-3 px-4 py-2 text-sm text-emerald-900">
              <span>יש גרסה חדשה של האתר.</span>
              <Button size="sm" onClick={() => window.location.reload()}>
                רענון
              </Button>
            </div>
          </div>
        )}
      </header>
      <main className="mx-auto max-w-5xl px-4 py-6">{page}</main>
    </div>
  );
}
