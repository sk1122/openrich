import { createHash } from 'node:crypto';
import { resolveMx } from 'node:dns/promises';
import { UA } from '../util/http.ts';

/** Free, keyless checks that say "this email address really exists". */

export function sha256(s: string): string {
  return createHash('sha256').update(s.trim().toLowerCase()).digest('hex');
}

export async function mxHosts(domain: string): Promise<string[]> {
  try {
    const mx = await resolveMx(domain);
    return mx.sort((a, b) => a.priority - b.priority).map((m) => m.exchange.toLowerCase());
  } catch {
    return [];
  }
}

/** Gravatar: an avatar for this email exists. */
export async function gravatarExists(f: typeof fetch, email: string): Promise<boolean> {
  try {
    const res = await f(`https://gravatar.com/avatar/${sha256(email)}?d=404&s=1`, {
      method: 'HEAD',
      headers: { 'User-Agent': UA },
      signal: AbortSignal.timeout(8000),
    });
    return res.status === 200;
  } catch {
    return false;
  }
}

/** keys.openpgp.org only publishes user IDs whose email the owner confirmed. Returns the user ID names. */
export async function openpgpLookup(f: typeof fetch, email: string): Promise<string[] | null> {
  try {
    const res = await f(`https://keys.openpgp.org/vks/v1/by-email/${encodeURIComponent(email)}`, {
      headers: { 'User-Agent': UA },
      signal: AbortSignal.timeout(8000),
    });
    if (res.status !== 200) return null;
    return userIdsFromArmored(await res.text());
  } catch {
    return null;
  }
}

/** Minimal OpenPGP packet walk: return User ID packet strings (tag 13). */
export function userIdsFromArmored(armored: string): string[] {
  const body = armored
    .split('\n')
    .filter((l) => l && !l.startsWith('-----') && !l.includes(':') && !l.startsWith('='))
    .join('');
  const buf = Buffer.from(body, 'base64');
  const out: string[] = [];
  let i = 0;
  while (i < buf.length) {
    const h = buf[i];
    if (!(h & 0x80)) break;
    let tag: number;
    let len: number;
    let hdr: number;
    if (h & 0x40) {
      tag = h & 0x3f;
      const o = buf[i + 1];
      if (o < 192) { len = o; hdr = 2; }
      else if (o < 224) { len = ((o - 192) << 8) + buf[i + 2] + 192; hdr = 3; }
      else if (o === 255) { len = buf.readUInt32BE(i + 2); hdr = 6; }
      else break; // partial lengths: not used for key packets
    } else {
      tag = (h >> 2) & 0x0f;
      const lt = h & 3;
      if (lt === 0) { len = buf[i + 1]; hdr = 2; }
      else if (lt === 1) { len = buf.readUInt16BE(i + 1); hdr = 3; }
      else if (lt === 2) { len = buf.readUInt32BE(i + 1); hdr = 5; }
      else break;
    }
    if (tag === 13) out.push(buf.subarray(i + hdr, i + hdr + len).toString('utf8'));
    i += hdr + len;
  }
  return out;
}

export interface ReacherResult {
  reachable: 'safe' | 'risky' | 'invalid' | 'unknown';
  catchAll: boolean | null;
}

/** Self-hosted Reacher (github.com/reacherhq/check-if-email-exists). Needs outbound port 25. */
export async function reacherCheck(f: typeof fetch, base: string, email: string): Promise<ReacherResult> {
  const res = await f(`${base.replace(/\/$/, '')}/v0/check_email`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ to_email: email }),
    signal: AbortSignal.timeout(60000),
  });
  if (!res.ok) throw new Error(`Reacher HTTP ${res.status}`);
  const j: any = await res.json();
  return { reachable: j.is_reachable ?? 'unknown', catchAll: j.smtp?.is_catch_all ?? null };
}
