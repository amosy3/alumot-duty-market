import type { LedgerKind, Method, Role, UserStatus } from '../shared/types';

const TZ = 'Asia/Jerusalem';
const dateTime = new Intl.DateTimeFormat('he-IL', { timeZone: TZ, day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
const dateOnly = new Intl.DateTimeFormat('he-IL', { timeZone: TZ, day: '2-digit', month: '2-digit', year: 'numeric' });
const num = new Intl.NumberFormat('he-IL', { maximumFractionDigits: 2 });

export const fmtDateTime = (iso: string | null | undefined) => (iso ? dateTime.format(new Date(iso)) : '');
export const fmtDate = (iso: string | null | undefined) => (iso ? dateOnly.format(new Date(iso)) : '');
export const fmtNum = (n: number | null | undefined) => (n === null || n === undefined ? '—' : num.format(n));
export const fmtSigned = (n: number) => (n > 0 ? `+${num.format(n)}` : num.format(n));

export function fmtRange(start: string | null, end: string | null): string {
  if (!start) return '';
  if (!end) return fmtDateTime(start);
  return `${fmtDateTime(start)} – ${fmtDateTime(end)}`;
}

/** "3 ימים", "2 ש' 15 ד'", "4 דקות" until a deadline. */
export function fmtCountdown(ms: number): string {
  if (ms <= 0) return 'המועד עבר';
  const min = Math.floor(ms / 60000);
  const days = Math.floor(min / 1440);
  const hours = Math.floor((min % 1440) / 60);
  const mins = min % 60;
  if (days >= 2) return `${days} ימים`;
  if (days === 1) return `יום ו-${hours} ש'`;
  if (hours > 0) return `${hours} ש' ${mins} ד'`;
  return mins > 0 ? `${mins} דקות` : 'פחות מדקה';
}

/** Value for <input type="datetime-local">, in the browser's local time. */
export function toLocalInput(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
export const fromLocalInput = (v: string) => (v ? new Date(v).toISOString() : null);

export const METHOD_LABEL: Record<Method, string> = {
  auction: 'מכרז',
  forced: 'שיבוץ כפוי',
  lottery: 'הגרלה, אין הצעות',
};

/** How one place of an auction with several winners was filled. */
export const SEAT_METHOD_LABEL: Record<Method, string> = {
  auction: 'הצעה',
  forced: 'שובץ: פשיטת רגל',
  lottery: 'הגרלה',
};

export const LEDGER_LABEL: Record<LedgerKind, string> = {
  grant: 'מענק נחיתה',
  win: 'זכייה בתורנות',
  share: 'השתתפות בתשלום',
  leave: 'עזיבה',
  adjust: 'תיקון ידני',
  void: 'ביטול תוצאה',
  handover: 'העברת תורנות',
  bonus: 'בונוס החלפה',
};

export const ROLE_LABEL: Record<Role, string> = { user: 'משתמש', officer: 'אחראי תורנויות', admin: 'מנהל' };

export const STATUS_LABEL: Record<UserStatus, string> = {
  new: 'לא נרשם',
  pending: 'ממתין לאישור',
  active: 'פעיל',
  rejected: 'נדחה',
  left: 'עזב',
};
