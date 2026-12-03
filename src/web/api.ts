import { authClient } from './auth';

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

export async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = { ...(await authClient().headers()) };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  if (!res.ok) {
    const data = (await res.json().catch(() => null)) as { error?: string } | null;
    throw new ApiError(res.status, data?.error ?? `שגיאה (${res.status})`);
  }
  return (await res.json()) as T;
}

/** Downloads a staff CSV export (needs the login header, so it cannot be a plain link). */
export async function download(path: string, filename: string): Promise<void> {
  const res = await fetch(path, { headers: await authClient().headers() });
  if (!res.ok) throw new ApiError(res.status, 'ההורדה נכשלה');
  const url = URL.createObjectURL(await res.blob());
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}
