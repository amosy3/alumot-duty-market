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
  /** Pictures sent with the message, by Content-ID. */
  images: { cid: string; contentType: string; filename: string; bytes: Buffer }[];
}

interface Leaf {
  headers: Record<string, string>;
  body: string;
}

function headersOf(head: string): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const line of head.replace(/\r\n[ \t]/g, ' ').split('\r\n')) {
    const i = line.indexOf(':');
    if (i > 0) headers[line.slice(0, i).toLowerCase()] = line.slice(i + 1).trim();
  }
  return headers;
}

/** The parts of a MIME entity, nested multiparts opened, in order. */
function leaves(entity: string): Leaf[] {
  const split = entity.indexOf('\r\n\r\n');
  const headers = headersOf(entity.slice(0, split));
  const body = entity.slice(split + 4);
  const boundary = /boundary="([^"]+)"/.exec(headers['content-type'] ?? '')?.[1];
  if (!boundary || !/^multipart\//i.test(headers['content-type'] ?? '')) return [{ headers, body }];
  return body
    .split(`--${boundary}`)
    .slice(1)
    .filter((p) => !p.startsWith('--'))
    .flatMap((p) => leaves(p.replace(/^\r\n/, '').replace(/\r\n$/, '')));
}

export function parseMail(data: string): ParsedMail {
  const headers = headersOf(data.slice(0, data.indexOf('\r\n\r\n')));
  const parts = leaves(data);
  const of = (type: string) => parts.find((p) => (p.headers['content-type'] ?? '').startsWith(type));
  const text = of('text/plain');
  const html = of('text/html');
  return {
    headers,
    subject: decodeHeader(headers.subject ?? ''),
    text: text ? decodeB64(text.body) : '',
    html: html ? decodeB64(html.body) : '',
    images: parts
      .filter((p) => (p.headers['content-type'] ?? '').startsWith('image/'))
      .map((p) => ({
        cid: (p.headers['content-id'] ?? '').replace(/^<|>$/g, ''),
        contentType: (p.headers['content-type'] ?? '').split(';')[0],
        filename: /filename="([^"]+)"/.exec(p.headers['content-disposition'] ?? '')?.[1] ?? '',
        bytes: Buffer.from(p.body.replace(/\s+/g, ''), 'base64'),
      })),
  };
}
