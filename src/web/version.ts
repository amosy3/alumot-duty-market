// A tab opened before a deploy keeps running the old app. On the sign-in and verify screens, where nothing is lost,
// the page reloads itself into the newest version, so nobody has to be told to refresh.
import { useEffect } from 'react';

/** The main script of the app running in this tab; every deploy gives it a new name. */
const running = () => document.querySelector<HTMLScriptElement>('script[type="module"][src*="/assets/"]')?.getAttribute('src') ?? null;

/** The newest version's main script, if it is not the one running here. */
export async function newerVersionLive(): Promise<string | null> {
  const mine = running();
  if (!mine) return null;
  try {
    const html = await (await fetch('/', { cache: 'no-store' })).text();
    const live = /<script[^>]*type="module"[^>]*src="([^"]+)"/.exec(html)?.[1];
    return live && live !== mine ? live : null;
  } catch {
    return null;
  }
}

/** Reloads once per new version: if a cache on the way keeps serving the older page, the tab must not reload forever. */
function reloadInto(live: string) {
  try {
    if (sessionStorage.getItem('reloaded-for') === live) return;
    sessionStorage.setItem('reloaded-for', live);
  } catch {
    return;
  }
  window.location.reload();
}

/** Checks when the screen opens and whenever the tab comes back into view; reloads if there is a newer version. */
export function useLatestVersion() {
  useEffect(() => {
    const check = () => void newerVersionLive().then((live) => live && reloadInto(live));
    check();
    const onVisible = () => document.visibilityState === 'visible' && check();
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, []);
}
