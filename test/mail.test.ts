// MIME building and the SMTP conversation, against a scripted fake server.
import { describe, expect, it } from 'vitest';
import { composeMessage, encodeWords, formatAddress, rfc5322Date } from '../src/worker/mime';
import { dotStuff, smtpLogin, smtpSend, type Envelope } from '../src/worker/smtp';
import { decodeHeader, parseMail } from './mail-helpers';

const sample = (over: Partial<Parameters<typeof composeMessage>[0]> = {}) =>
  composeMessage({
    fromName: 'בורסת התורנויות',
    fromEmail: 'bot@test.com',
    toName: 'בורסת התורנויות',
    toEmail: 'bot@test.com',
    subject: 'מכרז חדש: שמירת שבת 19-20/12 בשער הראשי, כולל מוצאי שבת',
    text: 'שורה ראשונה\nשורה שנייה',
    html: '<p dir="rtl">שלום</p>',
    date: new Date('2026-12-06T10:05:09.000Z'),
    messageId: 'abc-123@alumot-duty-market',
    ...over,
  });

describe('mime', () => {
  it('encodes Hebrew headers in words of at most 75 characters', () => {
    const encoded = encodeWords('מכרז חדש: שמירת שבת 19-20/12 בשער הראשי, כולל מוצאי שבת');
    for (const word of encoded.split('\r\n ')) expect(word.length).toBeLessThanOrEqual(75);
    expect(decodeHeader(encoded)).toBe('מכרז חדש: שמירת שבת 19-20/12 בשער הראשי, כולל מוצאי שבת');
    expect(encodeWords('plain ascii')).toBe('plain ascii');
  });

  it('builds a message that reads back the same', () => {
    const data = sample();
    expect(data.includes('\n')).toBe(true);
    expect(/[^\r]\n/.test(data)).toBe(false); // CRLF only
    expect(data.endsWith('\r\n')).toBe(false);
    const m = parseMail(data);
    expect(m.subject).toBe('מכרז חדש: שמירת שבת 19-20/12 בשער הראשי, כולל מוצאי שבת');
    expect(decodeHeader(m.headers.from)).toBe('בורסת התורנויות <bot@test.com>');
    expect(m.headers.date).toBe('Sun, 06 Dec 2026 10:05:09 +0000');
    expect(m.headers['message-id']).toBe('<abc-123@alumot-duty-market>');
    expect(m.text).toBe('שורה ראשונה\r\nשורה שנייה');
    expect(m.html).toBe('<p dir="rtl">שלום</p>');
    for (const line of data.split('\r\n')) expect(line.length).toBeLessThanOrEqual(998);
  });

  it('writes header addresses a strict server accepts', () => {
    expect(formatAddress('', 'a@b.co')).toBe('<a@b.co>');
    expect(formatAddress('a@b.co', 'a@b.co')).toBe('<a@b.co>'); // the address as its own name was refused by Gmail
    expect(formatAddress('Dana Cohen', 'a@b.co')).toBe('Dana Cohen <a@b.co>');
    expect(formatAddress('Cohen, Dana "D"', 'a@b.co')).toBe('"Cohen, Dana \\"D\\"" <a@b.co>');
    expect(decodeHeader(formatAddress('דנה כהן', 'a@b.co'))).toBe('דנה כהן <a@b.co>');
    expect(parseMail(sample({ toName: '', toEmail: 'noam@gmail.com' })).headers.to).toBe('<noam@gmail.com>');
  });

  it('formats dates as RFC 5322', () => {
    expect(rfc5322Date(new Date('2027-01-02T03:04:05Z'))).toBe('Sat, 02 Jan 2027 03:04:05 +0000');
  });
});

// ---------------------------------------------------------------- fake SMTP server

interface FakeOptions {
  password?: string;
  reject?: string[];
  /** The server's answer after a message's data, instead of accepting it. */
  dataReply?: string;
  /** Close the connection when this command arrives (after counting it). */
  dropOn?: (line: string, count: number) => boolean;
}

function fakeServer(opts: FakeOptions = {}) {
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  let out!: ReadableStreamDefaultController<Uint8Array>;
  let closed = false;
  const readable = new ReadableStream<Uint8Array>({ start: (c) => void (out = c) });
  const say = (s: string) => !closed && out.enqueue(enc.encode(`${s}\r\n`));
  const close = () => {
    if (!closed) {
      closed = true;
      out.close();
    }
  };
  const commands: string[] = [];
  const messages: { from: string; to: string[]; data: string }[] = [];
  let current: { from: string; to: string[]; data: string } | null = null;
  let inData = false;
  let buffer = '';
  say('220 fake.smtp ESMTP ready');

  const handle = (line: string) => {
    if (inData) {
      if (line === '.') {
        inData = false;
        if (opts.dataReply) say(opts.dataReply);
        else {
          messages.push(current!);
          say('250 2.0.0 OK queued');
        }
        current = null;
      } else current!.data += `${line.startsWith('..') ? line.slice(1) : line}\r\n`;
      return;
    }
    commands.push(line);
    if (opts.dropOn?.(line, commands.length)) return close();
    const verb = line.split(/[ :]/)[0].toUpperCase();
    if (verb === 'EHLO') say('250-fake.smtp\r\n250-AUTH LOGIN PLAIN\r\n250 8BITMIME');
    else if (verb === 'AUTH') {
      const [, user, pass] = Buffer.from(line.split(' ')[2], 'base64').toString('utf8').split('\0');
      say(user === 'bot@test.com' && pass === (opts.password ?? 'secret') ? '235 2.7.0 Accepted' : '535 5.7.8 Username and Password not accepted');
    } else if (verb === 'MAIL') {
      current = { from: /<(.*)>/.exec(line)![1], to: [], data: '' };
      say('250 2.1.0 OK');
    } else if (verb === 'RCPT') {
      const to = /<(.*)>/.exec(line)![1];
      if (opts.reject?.includes(to)) say('550 5.1.1 No such user');
      else {
        current!.to.push(to);
        say('250 2.1.5 OK');
      }
    } else if (verb === 'DATA') {
      inData = true;
      say('354 Go ahead');
    } else if (verb === 'RSET') {
      current = null;
      say('250 2.0.0 OK');
    } else if (verb === 'QUIT') {
      say('221 2.0.0 Bye');
      close();
    } else say('502 5.5.1 Unrecognized command');
  };

  const writable = new WritableStream<Uint8Array>({
    write(chunk) {
      buffer += dec.decode(chunk, { stream: true });
      for (let i = buffer.indexOf('\r\n'); i >= 0; i = buffer.indexOf('\r\n')) {
        const line = buffer.slice(0, i);
        buffer = buffer.slice(i + 2);
        handle(line);
      }
    },
  });
  return { io: { readable, writable }, commands, messages };
}

const auth = { user: 'bot@test.com', password: 'secret' };
const mail = (to: string[], data = sample()): Envelope => ({ from: 'bot@test.com', to, data });

describe('smtp', () => {
  it('tells a refused message from a refused address', async () => {
    const strict = fakeServer({ dataReply: '550-5.7.1 Our system has detected that this message is\r\n550 5.7.1 not RFC 5322 compliant.' });
    const [message] = await smtpSend(strict.io, auth, [mail(['a@test.com'])], 'h');
    expect(message).toMatchObject({ ok: false, permanent: true });
    expect(!message.ok && message.refusedAddress).toBeFalsy();
    expect(!message.ok && message.error).toContain('RFC 5322');

    const picky = fakeServer({ reject: ['ghost@test.com'] });
    const [address] = await smtpSend(picky.io, auth, [mail(['ghost@test.com'])], 'h');
    expect(address).toMatchObject({ ok: false, permanent: true, refusedAddress: true });
  });

  it('can log in and out without sending, to check the account', async () => {
    const good = fakeServer();
    expect(await smtpLogin(good.io, auth, 'h')).toEqual({ ok: true });
    expect(good.commands.map((c) => c.split(' ')[0])).toEqual(['EHLO', 'AUTH', 'QUIT']);
    expect(good.messages).toHaveLength(0);

    const bad = fakeServer({ password: 'other' });
    const r = await smtpLogin(bad.io, auth, 'h');
    expect(r.ok).toBe(false);
    expect(!r.ok && r.error).toContain('535');
  });

  it('sends several messages on one connection', async () => {
    const s = fakeServer({ reject: ['ghost@test.com'] });
    const results = await smtpSend(s.io, auth, [mail(['a@test.com', 'ghost@test.com', 'b@test.com']), mail(['c@test.com'])], 'example.test');
    expect(results).toEqual([
      { ok: true, rejected: ['ghost@test.com'] },
      { ok: true, rejected: [] },
    ]);
    expect(s.commands[0]).toBe('EHLO example.test');
    expect(s.commands[1]).toMatch(/^AUTH PLAIN /);
    expect(s.commands.at(-1)).toBe('QUIT');
    expect(s.messages.map((m) => m.to)).toEqual([['a@test.com', 'b@test.com'], ['c@test.com']]);
    expect(s.messages[0].data).toBe(`${sample()}\r\n`);
  });

  it('keeps a leading dot intact', async () => {
    const s = fakeServer();
    const data = 'Subject: x\r\n\r\n.starts with a dot\r\n.\r\nend';
    expect(dotStuff(data)).toBe('Subject: x\r\n\r\n..starts with a dot\r\n..\r\nend');
    await smtpSend(s.io, auth, [mail(['a@test.com'], data)], 'h');
    expect(s.messages[0].data).toBe(`${data}\r\n`);
  });

  it('reports a wrong password for every message', async () => {
    const s = fakeServer({ password: 'other' });
    const results = await smtpSend(s.io, auth, [mail(['a@test.com']), mail(['b@test.com'])], 'h');
    expect(results).toHaveLength(2);
    for (const r of results) expect(r).toMatchObject({ ok: false, error: expect.stringContaining('535') });
    expect(s.messages).toHaveLength(0);
  });

  it('skips a message whose recipients are all rejected, and sends the next', async () => {
    const s = fakeServer({ reject: ['ghost@test.com'] });
    const results = await smtpSend(s.io, auth, [mail(['ghost@test.com']), mail(['a@test.com'])], 'h');
    expect(results[0]).toMatchObject({ ok: false, permanent: true, error: expect.stringContaining('550') });
    expect(results[1]).toEqual({ ok: true, rejected: [] });
    expect(s.commands).toContain('RSET');
  });

  it('fails what is left when the connection drops', async () => {
    let mails = 0;
    const s = fakeServer({ dropOn: (line) => line.startsWith('MAIL') && ++mails === 2 });
    const results = await smtpSend(s.io, auth, [mail(['a@test.com']), mail(['b@test.com']), mail(['c@test.com'])], 'h');
    expect(results[0]).toEqual({ ok: true, rejected: [] });
    expect(results[1]).toMatchObject({ ok: false });
    expect(results[2]).toMatchObject({ ok: false });
  });
});
