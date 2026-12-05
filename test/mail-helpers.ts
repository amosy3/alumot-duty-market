// Reads back messages built by composeMessage, for assertions.

const decodeB64 = (s: string) => Buffer.from(s.replace(/\s+/g, ''), 'base64').toString('utf8');

/** Decodes RFC 2047 encoded words; the whitespace between adjacent words is dropped. */
export function decodeHeader(value: string): string {
  return value
    .replace(/\r\n /g, ' ')
    .replace(/\?=\s+=\?/g, '?==?')
    .replace(/=\?UTF-8\?B\?([^?]*)\?=/gi, (_, b64: string) => decodeB64(b64));
}

export interface ParsedMail {
  headers: Record<string, string>;
  subject: string;
  text: string;
  html: string;
}

export function parseMail(data: string): ParsedMail {
  const split = data.indexOf('\r\n\r\n');
  const head = data.slice(0, split).replace(/\r\n[ \t]/g, ' ');
  const headers: Record<string, string> = {};
  for (const line of head.split('\r\n')) {
    const i = line.indexOf(':');
    headers[line.slice(0, i).toLowerCase()] = line.slice(i + 1).trim();
  }
  const boundary = /boundary="([^"]+)"/.exec(headers['content-type'] ?? '')?.[1];
  const parts = boundary ? data.slice(split + 4).split(`--${boundary}`) : [];
  const partBody = (type: string) => {
    const part = parts.find((p) => p.includes(`Content-Type: ${type}`));
    if (!part) return '';
    return decodeB64(part.slice(part.indexOf('\r\n\r\n') + 4));
  };
  return { headers, subject: decodeHeader(headers.subject ?? ''), text: partBody('text/plain'), html: partBody('text/html') };
}
