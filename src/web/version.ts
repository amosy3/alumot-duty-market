// A tab opened before a deploy keeps running the old app, which may not understand what the server now sends. On the
// sign-in and verify screens, where nothing is lost, the page reloads itself into the newest version. Signed in, it
// reloads when the tab is opened or comes back into view (the person was away, so nothing typed is lost), and while it
// stays in view it offers the reload instead.
import { useEffect, useState } from 'react';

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

/**
 * Reloads once per new version: if a cache on the way keeps serving the older page, the tab must not reload forever.
 * False when it already tried for this version.
 */
function reloadInto(live: string): boolean {
  try {
    if (sessionStorage.getItem('reloaded-for') === live) return false;
    sessionStorage.setItem('reloaded-for', live);
  } catch {
    return false;
  }
  window.location.reload();
  return true;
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

const WHILE_OPEN_MS = 10 * 60_000;

/**
 * Signed in: reloads into a newer version when the screen opens or the tab comes back into view. While the tab stays in
 * view, a newer version is only reported (the person may be typing): returns its script, for a reload prompt.
 */
export function useNewerVersion(): string | null {
  const [newer, setNewer] = useState<string | null>(null);
  useEffect(() => {
    const check = (reload: boolean) =>
      void newerVersionLive().then((live) => {
        if (!live) return;
        if (!reload || !reloadInto(live)) setNewer(live);
      });
    check(true);
    const onVisible = () => document.visibilityState === 'visible' && check(true);
    document.addEventListener('visibilitychange', onVisible);
    const timer = window.setInterval(() => document.visibilityState === 'visible' && check(false), WHILE_OPEN_MS);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      window.clearInterval(timer);
    };
  }, []);
  return newer;
}
