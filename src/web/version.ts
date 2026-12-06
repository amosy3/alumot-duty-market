// A tab opened before a deploy keeps running the old app. On the sign-in and verify screens, where nothing is lost,
// the page reloads itself into the newest version, so nobody has to be told to refresh.
import { useEffect } from 'react';

/** The main script of the app running in this tab; every deploy gives it a new name. */
const running = () => document.querySelector<HTMLScriptElement>('script[type="module"][src*="/assets/"]')?.getAttribute('src') ?? null;

export async function newerVersionLive(): Promise<boolean> {
  const mine = running();
  if (!mine) return false;
  try {
    const html = await (await fetch('/', { cache: 'no-store' })).text();
    const live = /<script[^>]*type="module"[^>]*src="([^"]+)"/.exec(html)?.[1];
    return !!live && live !== mine;
  } catch {
    return false;
  }
}

/** Checks when the screen opens and whenever the tab comes back into view; reloads if there is a newer version. */
export function useLatestVersion() {
  useEffect(() => {
    const check = () => void newerVersionLive().then((stale) => stale && window.location.reload());
    check();
    const onVisible = () => document.visibilityState === 'visible' && check();
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, []);
}
