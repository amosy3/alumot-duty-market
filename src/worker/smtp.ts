// A small SMTP client: one connection, AUTH PLAIN, then any number of messages.
// The transport is any readable/writable byte stream pair, so tests can play the server.

export interface Duplex {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
}

export interface Envelope {
  from: string;
  to: string[];
  /** The full message from composeMessage: CRLF line endings, no trailing line break. */
  data: string;
}

/**
 * permanent: trying again will not help (a 5xx). refusedAddress: the server refused the recipient itself,
 * as opposed to the message.
 */
export type SendResult = { ok: true; rejected: string[] } | { ok: false; error: string; permanent?: boolean; refusedAddress?: boolean };

/** An SMTP reply that was not the one expected. Codes 5xx are permanent, 4xx temporary. */
export class SmtpReplyError extends Error {
  constructor(
    public code: number,
    message: string,
  ) {
    super(message);
  }
}

const encoder = new TextEncoder();

/** A leading dot on a line is doubled, so the server does not read it as the end of the message. */
export const dotStuff = (data: string) => data.replace(/(^|\r\n)\./g, '$1..');

/** Connects and logs in, then leaves: checks the account without sending anything. */
export async function smtpLogin(io: Duplex, auth: { user: string; password: string }, helo: string): Promise<{ ok: true } | { ok: false; error: string }> {
  // A login is a send of nothing; smtpSend reports a failed greeting or AUTH as the result of every message.
  const probe: Envelope = { from: '', to: [], data: '' };
  const [result] = await smtpSend(io, auth, [probe], helo, { loginOnly: true });
  return result.ok ? { ok: true } : { ok: false, error: result.error };
}

export async function smtpSend(
  io: Duplex,
  auth: { user: string; password: string },
  mails: Envelope[],
  helo: string,
  opts: { loginOnly?: boolean } = {},
): Promise<SendResult[]> {
  const reader = io.readable.getReader();
  const writer = io.writable.getWriter();
  const decoder = new TextDecoder();
  let buffer = '';

  const readLine = async (): Promise<string> => {
    for (;;) {
      const i = buffer.indexOf('\r\n');
      if (i >= 0) {
        const line = buffer.slice(0, i);
        buffer = buffer.slice(i + 2);
        return line;
      }
      const { value, done } = await reader.read();
      if (done) throw new Error('שרת המייל סגר את החיבור');
      buffer += decoder.decode(value, { stream: true });
    }
  };
  const reply = async () => {
    const lines: string[] = [];
    for (;;) {
      const line = await readLine();
      lines.push(line.slice(4));
      if (line.length < 4 || line[3] !== '-') return { code: Number(line.slice(0, 3)), text: lines.join(' ').trim() };
    }
  };
  const write = (s: string) => writer.write(encoder.encode(s));
  const expect = async (codes: number[]) => {
    const r = await reply();
    if (!codes.includes(r.code)) throw new SmtpReplyError(r.code, `${r.code} ${r.text}`);
    return r;
  };
  const cmd = async (line: string, codes: number[]) => {
    await write(`${line}\r\n`);
    return expect(codes);
  };

  const results: SendResult[] = [];
  const failRest = (error: string) => {
    while (results.length < mails.length) results.push({ ok: false, error });
  };

  try {
    await expect([220]);
    await cmd(`EHLO ${helo}`, [250]);
    await cmd(`AUTH PLAIN ${btoa(String.fromCharCode(...encoder.encode(`\0${auth.user}\0${auth.password}`)))}`, [235]);
  } catch (err) {
    failRest(err instanceof Error ? err.message : String(err));
    await writer.close().catch(() => {});
    return results;
  }
  if (opts.loginOnly) {
    await cmd('QUIT', [221]).catch(() => {});
    await writer.close().catch(() => {});
    return mails.map(() => ({ ok: true as const, rejected: [] }));
  }

  for (const mail of mails) {
    try {
      await cmd(`MAIL FROM:<${mail.from}>`, [250]);
      const rejected: string[] = [];
      let temporary = false;
      let lastRefusal = '';
      for (const to of mail.to) {
        await write(`RCPT TO:<${to}>\r\n`);
        const r = await reply();
        if (r.code !== 250 && r.code !== 251) {
          rejected.push(to);
          if (r.code < 500) temporary = true;
          lastRefusal = `${r.code} ${r.text}`;
        }
      }
      if (rejected.length === mail.to.length) {
        await cmd('RSET', [250]);
        // 5xx: the address itself is refused, and trying again will not help.
        results.push({ ok: false, error: `הכתובת נדחתה: ${lastRefusal}`, permanent: !temporary, refusedAddress: true });
        continue;
      }
      await cmd('DATA', [354]);
      await write(`${dotStuff(mail.data)}\r\n.\r\n`);
      await expect([250]);
      results.push({ ok: true, rejected });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (!(err instanceof SmtpReplyError)) {
        // The connection broke: nothing after this point was sent.
        failRest(message);
        return results;
      }
      // A 5xx to the message itself (after DATA, say "not RFC 5322 compliant") will not pass on a retry either.
      results.push({ ok: false, error: message, permanent: err.code >= 500 });
      await cmd('RSET', [250]).catch(() => {});
    }
  }

  await cmd('QUIT', [221]).catch(() => {});
  await writer.close().catch(() => {});
  return results;
}
