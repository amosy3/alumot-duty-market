// Builds RFC 5322 / MIME messages: Hebrew subjects and bodies in UTF-8, plain text plus HTML, and pictures shown in the HTML.

const encoder = new TextEncoder();

function base64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/** Base64 of the UTF-8 text, in lines of 76 characters. */
export function base64Lines(text: string): string {
  return bytesBase64Lines(encoder.encode(text));
}

/** Base64 of the bytes, in lines of 76 characters. */
export function bytesBase64Lines(bytes: Uint8Array): string {
  return (base64(bytes).match(/.{1,76}/g) ?? ['']).join('\r\n');
}

/** A picture the HTML shows with src="cid:<cid>". The base64 is encoded once and shared by every recipient's copy. */
export interface InlineImage {
  cid: string;
  filename: string;
  contentType: string;
  base64Lines: string;
}

/** RFC 2047 encoded words, at most 45 bytes each, so every word stays within 75 characters. */
export function encodeWords(text: string): string {
  if (/^[\x20-\x7e]*$/.test(text)) return text;
  const words: string[] = [];
  let chunk = '';
  for (const ch of text) {
    if (encoder.encode(chunk + ch).length > 45) {
      words.push(chunk);
      chunk = '';
    }
    chunk += ch;
  }
  if (chunk) words.push(chunk);
  return words.map((w) => `=?UTF-8?B?${base64(encoder.encode(w))}?=`).join('\r\n ');
}

/**
 * One address for a From or To header. With no name, the bare address. A name in plain ASCII is quoted when it holds
 * characters a header name may not (an address used as the name has "@" and "."), and Hebrew is encoded.
 */
export function formatAddress(name: string, email: string): string {
  const n = name.trim();
  if (!n || n.toLowerCase() === email.toLowerCase()) return `<${email}>`;
  if (!/^[\x20-\x7e]*$/.test(n)) return `${encodeWords(n)} <${email}>`;
  if (/^[A-Za-z0-9!#$%&'*+\-/=?^_`{|}~ ]+$/.test(n)) return `${n} <${email}>`;
  return `"${n.replace(/["\\]/g, '\\$&')}" <${email}>`;
}

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const pad = (n: number) => String(n).padStart(2, '0');

export function rfc5322Date(d: Date): string {
  return `${DAYS[d.getUTCDay()]}, ${pad(d.getUTCDate())} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()} ${pad(d.getUTCHours())}:${pad(
    d.getUTCMinutes(),
  )}:${pad(d.getUTCSeconds())} +0000`;
}

export interface MailContent {
  fromName: string;
  fromEmail: string;
  /** Header only. Recipients travel in the SMTP envelope, so a To of the sender keeps everyone's address private. */
  toName: string;
  toEmail: string;
  subject: string;
  text: string;
  html: string;
  date: Date;
  messageId: string;
  inline?: InlineImage[];
}

/** The whole message, CRLF line endings, no trailing line break. */
export function composeMessage(m: MailContent): string {
  const boundary = `=_alumot_${m.messageId.replace(/[^a-zA-Z0-9]/g, '').slice(0, 24)}`;
  const crlf = (s: string) => s.replace(/\r?\n/g, '\r\n');
  const headers = [
    `From: ${formatAddress(m.fromName, m.fromEmail)}`,
    `To: ${formatAddress(m.toName, m.toEmail)}`,
    `Subject: ${encodeWords(m.subject)}`,
    `Date: ${rfc5322Date(m.date)}`,
    `Message-ID: <${m.messageId}>`,
    'MIME-Version: 1.0',
    'Auto-Submitted: auto-generated',
  ];
  const alternative = [
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    base64Lines(crlf(m.text)),
    `--${boundary}`,
    'Content-Type: text/html; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    base64Lines(crlf(m.html)),
    `--${boundary}--`,
  ];
  if (!m.inline?.length) return [...headers, ...alternative].join('\r\n');
  // The text and the HTML, with the pictures the HTML shows beside them.
  const related = `${boundary}_rel`;
  return [
    ...headers,
    `Content-Type: multipart/related; type="multipart/alternative"; boundary="${related}"`,
    '',
    `--${related}`,
    ...alternative,
    ...m.inline.flatMap((img) => [
      `--${related}`,
      `Content-Type: ${img.contentType}; name="${img.filename}"`,
      'Content-Transfer-Encoding: base64',
      `Content-ID: <${img.cid}>`,
      `Content-Disposition: inline; filename="${img.filename}"`,
      '',
      img.base64Lines,
    ]),
    `--${related}--`,
  ].join('\r\n');
}
