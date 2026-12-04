import { connect, type Socket } from 'node:net';
import { randomBytes } from 'node:crypto';
import { hostname } from 'node:os';

/**
 * Built-in SMTP mailbox check (the method Reacher uses), no dependencies.
 * Connects to the domain's MX on port 25, asks RCPT TO for each address, never sends mail.
 * One random address is probed first: if the server accepts it, the domain is catch-all and
 * SMTP cannot tell real mailboxes apart.
 *
 * Opt-in (SMTP_CHECK=on): needs outbound port 25, and heavy use from one IP can get it blocklisted.
 */
export interface SmtpResult {
  catchAll: boolean | null;
  /** email -> true (accepted), false (rejected), null (unknown / temp failure) */
  verdicts: Map<string, boolean | null>;
}

class Conn {
  sock: Socket;
  buf = '';
  waiters: ((line: string) => void)[] = [];
  constructor(sock: Socket) {
    this.sock = sock;
    sock.setEncoding('utf8');
    sock.on('data', (d: string) => {
      this.buf += d;
      // A full reply ends with a line "NNN " (space, not dash).
      const m = this.buf.match(/(?:^|\r?\n)(\d{3}) [^\r\n]*\r?\n$/);
      if (m) {
        const reply = this.buf;
        this.buf = '';
        this.waiters.shift()?.(reply);
      }
    });
  }
  read(timeoutMs: number): Promise<string> {
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('smtp timeout')), timeoutMs);
      this.waiters.push((l) => { clearTimeout(t); resolve(l); });
    });
  }
  async cmd(line: string, timeoutMs: number): Promise<number> {
    return (await this.cmdText(line, timeoutMs)).code;
  }
  async cmdText(line: string, timeoutMs: number): Promise<{ code: number; text: string }> {
    const p = this.read(timeoutMs);
    this.sock.write(line + '\r\n');
    const reply = await p;
    const lines = reply.trim().split(/\r?\n/);
    const last = lines[lines.length - 1];
    return { code: Number(last.slice(0, 3)), text: last };
  }
}

export async function smtpCheck(
  mx: string,
  domain: string,
  emails: string[],
  opts: { helo?: string; from?: string; timeoutMs?: number } = {},
): Promise<SmtpResult> {
  const timeout = opts.timeoutMs ?? 15000;
  const helo = opts.helo ?? hostname();
  const from = opts.from ?? `verify@${helo.includes('.') ? helo : 'example.com'}`;
  const verdicts = new Map<string, boolean | null>(emails.map((e) => [e, null]));
  const sock = connect({ host: mx, port: 25 });
  const c = new Conn(sock);
  await new Promise<void>((res, rej) => {
    sock.once('connect', () => res());
    sock.once('error', rej);
    setTimeout(() => rej(new Error('smtp connect timeout')), timeout);
  });
  sock.on('error', () => {});
  let catchAll: boolean | null = null;
  try {
    const greet = await c.read(timeout);
    if (!greet.startsWith('220')) throw new Error(`smtp greeting: ${greet.slice(0, 80)}`);
    let code = await c.cmd(`EHLO ${helo}`, timeout);
    if (code !== 250) code = await c.cmd(`HELO ${helo}`, timeout);
    if (code !== 250) throw new Error(`smtp helo rejected (${code})`);
    code = await c.cmd(`MAIL FROM:<${from}>`, timeout);
    if (code !== 250) throw new Error(`smtp mail from rejected (${code})`);
    const probe = `zz${randomBytes(6).toString('hex')}@${domain}`;
    const pr = await c.cmdText(`RCPT TO:<${probe}>`, timeout);
    if (isPolicyBlock(pr.text)) throw new Error(`smtp blocked by policy (bad sender IP?): ${pr.text.slice(0, 120)}`);
    if (pr.code >= 200 && pr.code < 300) catchAll = true;
    else if (isMailboxReject(pr)) catchAll = false;
    if (catchAll === false) {
      for (const e of emails) {
        const r = await c.cmdText(`RCPT TO:<${e}>`, timeout);
        verdicts.set(e, r.code >= 200 && r.code < 300 ? true : isMailboxReject(r) ? false : null);
      }
    }
    sock.write('QUIT\r\n');
  } finally {
    sock.end();
    setTimeout(() => sock.destroy(), 1000).unref();
  }
  return { catchAll, verdicts };
}

/** 5.7.x = policy (blocklisted IP, no PTR, etc.): says nothing about the mailbox. */
export function isPolicyBlock(text: string): boolean {
  return /\b5\.7\.\d+\b/.test(text) || /spamhaus|blocked|blacklist|blocklist|reputation|policy/i.test(text);
}

/** A real "no such mailbox" answer: 5.1.x, or a 550 that talks about the user/mailbox. */
export function isMailboxReject(r: { code: number; text: string }): boolean {
  if (r.code < 500 || isPolicyBlock(r.text)) return false;
  return /\b5\.1\.\d+\b/.test(r.text) || /user|mailbox|recipient|address|unknown|not exist|no such/i.test(r.text);
}
