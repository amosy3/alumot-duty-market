// The browser tells the site what went wrong: errors the app ran into, failed sign-ins, and the connection check.
// Staff see it in Settings, so "it does not work for me" comes with what the browser actually saw.
import { authClient } from './auth';

const sent = new Set<string>();
let errorsSent = 0;
const where = () => `${window.location.pathname}${window.location.hash}`.slice(0, 200);

/** Returns the report's number (shown to the person, so staff can find it), or null if it could not be sent. */
export async function report(kind: 'error' | 'check' | 'note', code: string, message: string, details?: Record<string, unknown>): Promise<number | null> {
  if (kind === 'error') {
    const key = `${code}|${message}`;
    if (sent.has(key) || errorsSent >= 10) return null; // once each, and not a flood from one page
    sent.add(key);
    errorsSent++;
  }
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  try {
    Object.assign(headers, await authClient().headers());
  } catch {
    // Sign-in did not start, or nobody is signed in: the report goes without a name.
  }
  try {
    const res = await fetch('/api/report', { method: 'POST', headers, body: JSON.stringify({ kind, code, message, route: where(), details }) });
    return res.ok ? ((await res.json()) as { id: number }).id : null;
  } catch {
    return null;
  }
}

/** A failed sign-in or server call, with its code. */
export const reportFailure = (action: string, err: unknown) => {
  const code = (err as { code?: string; status?: number })?.code ?? String((err as { status?: number })?.status ?? 'error');
  void report('error', code, err instanceof Error ? err.message : String(err), { action });
};

export function installErrorReporting() {
  (window as unknown as { __reporting?: boolean }).__reporting = true;
  window.addEventListener('error', (e) =>
    void report('error', 'js', e.message || 'שגיאה', { source: `${e.filename}:${e.lineno}:${e.colno}`, stack: String(e.error?.stack ?? '').slice(0, 1500) }),
  );
  window.addEventListener('unhandledrejection', (e) => {
    const r = e.reason as { code?: string; stack?: string } | undefined;
    void report('error', r?.code ?? 'promise', r instanceof Error ? r.message : String(e.reason), { stack: String(r?.stack ?? '').slice(0, 1500) });
  });
}
