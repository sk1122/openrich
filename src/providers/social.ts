import { createHash } from 'node:crypto';
import type { Finding, PersonQuery, Provider, ProviderContext } from '../types.ts';
import { getJson, UA } from '../util/http.ts';
import { sameName, mentionsCompany } from '../util/match.ts';
import { slug } from '../util/names.ts';
import { detectPattern } from '../util/patterns.ts';
import { sha256, userIdsFromArmored } from './signals.ts';

/**
 * Keyless public sources: social profiles (Bluesky, Mastodon, Medium), domain-controlled
 * signals (WKD, WebFinger, NIP-05, humans.txt) and the company's own team page.
 * Rule everywhere: no finding unless the match rule holds. Wrong-person data is worse than none.
 */

// ---------- small helpers ----------

/** fetch that turns network errors and timeouts into null (optional URLs are misses, not errors). */
async function tryFetch(ctx: ProviderContext, url: string, init: RequestInit = {}, timeoutMs = 10000): Promise<Response | null> {
  try {
    return await ctx.fetch(url, {
      ...init,
      headers: { 'User-Agent': UA, ...(init.headers as Record<string, string> | undefined) },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    return null;
  }
}

/** Read a body up to maxBytes (pages can be huge). */
async function readCapped(res: Response, maxBytes = 1_000_000): Promise<Uint8Array> {
  if (!res.body) return new Uint8Array(await res.arrayBuffer()).subarray(0, maxBytes);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let n = 0;
  while (n < maxBytes) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    n += value.length;
  }
  if (n >= maxBytes) await reader.cancel().catch(() => {});
  const out = new Uint8Array(Math.min(n, maxBytes));
  let o = 0;
  for (const c of chunks) {
    const take = Math.min(c.length, out.length - o);
    out.set(c.subarray(0, take), o);
    o += take;
    if (o >= out.length) break;
  }
  return out;
}

async function textCapped(res: Response, maxBytes = 1_000_000): Promise<string> {
  return new TextDecoder().decode(await readCapped(res, maxBytes));
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', middot: '·', bull: '•', rsquo: '’', lsquo: '‘' };

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const cp = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(cp) && cp > 0 && cp < 0x110000 ? String.fromCodePoint(cp) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

function stripHtml(s: string): string {
  return decodeEntities(s.replace(/<br\s*\/?>/gi, '\n').replace(/<\/p>/gi, '\n').replace(/<[^>]+>/g, ''))
    .replace(/[ \t]+/g, ' ')
    .trim();
}

/** Lowercased, deduped emails worth checking: q.email first, then router candidates. */
function emailsToCheck(q: PersonQuery, max = 3): string[] {
  const all = [q.email, ...(q.emailCandidates ?? [])].filter((e): e is string => Boolean(e && e.includes('@')));
  return [...new Set(all.map((e) => e.trim().toLowerCase()))].slice(0, max);
}

function hostOf(url: string): string | null {
  try {
    return new URL(url.startsWith('http') ? url : `https://${url}`).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return null;
  }
}

function onDomain(host: string | null, domain: string | undefined): boolean {
  if (!host || !domain) return false;
  return host === domain || host.endsWith(`.${domain}`);
}

/** Does an email local part plausibly belong to this person (pattern of first/last name)? */
function localPartMatches(email: string, q: PersonQuery): boolean {
  if (!q.firstName || !q.lastName) return false;
  if (detectPattern(email, q.firstName, q.lastName)) return true;
  const local = slug(email.split('@')[0]);
  const last = slug(q.lastName);
  return last.length >= 3 && local.includes(last);
}

// ---------- z-base-32 (RFC 6189 alphabet, used by WKD) ----------

const ZB32 = 'ybndrfg8ejkmcpqxot1uwisza345h769';

export function zbase32(buf: Uint8Array): string {
  let out = '';
  let bits = 0;
  let acc = 0;
  for (const b of buf) {
    acc = (acc << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += ZB32[(acc >>> (bits - 5)) & 31];
      bits -= 5;
    }
    acc &= (1 << bits) - 1;
  }
  if (bits > 0) out += ZB32[(acc << (5 - bits)) & 31];
  return out;
}

/** WKD hashed local part: z-base-32(SHA-1(lowercase local part)). */
export function wkdHash(localPart: string): string {
  return zbase32(createHash('sha1').update(localPart.toLowerCase()).digest());
}

// ---------- bech32 (for nostr npub) ----------

const BECH = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';

function bech32Polymod(values: number[]): number {
  const G = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  let chk = 1;
  for (const v of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) if ((top >>> i) & 1) chk ^= G[i];
  }
  return chk;
}

export function npub(hex: string): string {
  const bytes = Buffer.from(hex, 'hex');
  const data: number[] = [];
  let acc = 0;
  let bits = 0;
  for (const b of bytes) {
    acc = (acc << 8) | b;
    bits += 8;
    while (bits >= 5) {
      data.push((acc >>> (bits - 5)) & 31);
      bits -= 5;
    }
    acc &= (1 << bits) - 1;
  }
  if (bits > 0) data.push((acc << (5 - bits)) & 31);
  const hrp = 'npub';
  const exp = [...[...hrp].map((c) => c.charCodeAt(0) >> 5), 0, ...[...hrp].map((c) => c.charCodeAt(0) & 31)];
  const mod = bech32Polymod([...exp, ...data, 0, 0, 0, 0, 0, 0]) ^ 1;
  const chk = Array.from({ length: 6 }, (_, i) => (mod >>> (5 * (5 - i))) & 31);
  return `${hrp}1${[...data, ...chk].map((d) => BECH[d]).join('')}`;
}

// ---------- 1. Bluesky ----------

export const blueskyProvider: Provider = {
  id: 'bluesky',
  kind: 'free',
  description: 'Bluesky public profile (handle on the company domain, or name + company in bio)',
  provides: ['profile', 'bio', 'photo', 'website'],
  needs: (q) => Boolean(q.name && (q.domain || q.company)),
  async run(q, ctx) {
    const url = `https://public.api.bsky.app/xrpc/app.bsky.actor.searchActors?q=${encodeURIComponent(q.name!)}&limit=25`;
    const r = await getJson(ctx.fetch, url, { headers: { 'User-Agent': UA } }, 10000);
    const actors: any[] = r.data?.actors ?? [];
    const last = slug(q.lastName ?? '');
    let best: { a: any; conf: number; why: string } | null = null;
    for (const a of actors) {
      const handle = String(a.handle ?? '').toLowerCase();
      const name = sameName(a.displayName, q.name, true);
      const label = slug(handle.split('.')[0]);
      // Handles are DNS-verified: a handle on the company domain was granted by the domain owner.
      if (onDomain(handle, q.domain) && (name || (last.length >= 3 && label.includes(last)))) {
        const c = { a, conf: 0.9, why: `handle ${handle} on ${q.domain}` };
        if (!best || best.conf < c.conf) best = c;
      } else if (name && mentionsCompany(a.description, q)) {
        const c = { a, conf: 0.7, why: 'display name matches, bio mentions company' };
        if (!best) best = c;
      }
    }
    if (!best) return [];
    const { a, conf, why } = best;
    const handle = String(a.handle).toLowerCase();
    const out: Finding[] = [{ field: 'profile', value: `https://bsky.app/profile/${handle}`, source: 'bluesky', confidence: conf, evidence: why }];
    if (a.description?.trim()) out.push({ field: 'bio', value: a.description.trim(), source: 'bluesky', confidence: conf - 0.1 });
    if (a.avatar) out.push({ field: 'photo', value: a.avatar, source: 'bluesky', confidence: conf - 0.1 });
    // A custom-domain handle the person owns is their website (not when it is just a company subdomain).
    if (!handle.endsWith('.bsky.social') && !onDomain(handle, q.domain)) {
      out.push({ field: 'website', value: `https://${handle}`, source: 'bluesky', confidence: conf - 0.1, evidence: 'DNS-verified handle' });
    }
    return out;
  },
};

// ---------- 2. Mastodon / fediverse ----------

function verifiedLinks(fields: any[]): string[] {
  return (fields ?? [])
    .filter((f) => f?.verified_at)
    .map((f) => String(f.value ?? '').match(/href="([^"]+)"/)?.[1])
    .filter((u): u is string => Boolean(u));
}

function linksToKnown(url: string, q: PersonQuery): boolean {
  const host = hostOf(url);
  if (onDomain(host, q.domain)) return true;
  if (q.github && host === 'github.com') {
    const login = url.replace(/^https?:\/\/(www\.)?github\.com\//i, '').split(/[/?#]/)[0];
    return login.toLowerCase() === q.github.toLowerCase();
  }
  return false;
}

async function fediverseFindings(q: PersonQuery, acct: any, why: string, conf: number): Promise<Finding[]> {
  const out: Finding[] = [{ field: 'profile', value: acct.url, source: 'mastodon', confidence: conf, evidence: why }];
  const bio = acct.note ? stripHtml(acct.note) : acct.summary ? stripHtml(acct.summary) : '';
  if (bio) out.push({ field: 'bio', value: bio, source: 'mastodon', confidence: 0.6 });
  const photo = acct.avatar ?? acct.icon?.url;
  if (photo && !/missing\.png$/.test(photo)) out.push({ field: 'photo', value: photo, source: 'mastodon', confidence: 0.6 });
  return out;
}

export const mastodonProvider: Provider = {
  id: 'mastodon',
  kind: 'free',
  description: 'Mastodon: WebFinger on the company domain, or mastodon.social search with verified rel=me links',
  provides: ['profile', 'bio', 'photo'],
  needs: (q) => Boolean(q.name && (q.domain || q.github)),
  async run(q, ctx) {
    // a) The company runs its own fediverse server: acct:<local>@domain for name-shaped local parts.
    if (q.domain) {
      const locals = emailsToCheck(q)
        .filter((e) => e.endsWith(`@${q.domain}`) && localPartMatches(e, q))
        .map((e) => e.split('@')[0]);
      for (const local of locals) {
        const wf = await tryFetch(ctx, `https://${q.domain}/.well-known/webfinger?resource=${encodeURIComponent(`acct:${local}@${q.domain}`)}`, { headers: { Accept: 'application/jrd+json' } }, 8000);
        if (!wf) break;
        // No fediverse server on this domain (HTML 404 page, homepage redirect): stop after one request.
        const body = await textCapped(wf, 100_000);
        let jrd: any = null;
        try {
          jrd = JSON.parse(body);
        } catch {
          break;
        }
        if (wf.status !== 200) continue;
        const self = jrd?.links?.find((l: any) => l.rel === 'self' && /activity\+json|ld\+json/.test(l.type ?? ''))?.href;
        if (!self) continue;
        const ar = await tryFetch(ctx, self, { headers: { Accept: 'application/activity+json' } }, 8000);
        let actor: any = ar && ar.ok ? await ar.json().catch(() => null) : null;
        let name = actor?.name;
        if (!actor) {
          // Servers with signed fetch refuse the actor; the Mastodon API lookup is public.
          const u = new URL(self);
          const lk = await tryFetch(ctx, `${u.origin}/api/v1/accounts/lookup?acct=${encodeURIComponent(u.pathname.split('/').pop() ?? local)}`, {}, 8000);
          actor = lk && lk.ok ? await lk.json().catch(() => null) : null;
          name = actor?.display_name;
        }
        if (actor && sameName(name, q.name)) {
          return fediverseFindings(q, { ...actor, url: actor.url ?? self }, `acct:${local}@${q.domain} via WebFinger`, 0.9);
        }
      }
    }
    // b) mastodon.social account search; only accept a display-name match with a verified link we already trust.
    const r = await getJson(ctx.fetch, `https://mastodon.social/api/v2/search?q=${encodeURIComponent(q.name!)}&type=accounts&limit=10`, { headers: { 'User-Agent': UA } }, 10000);
    for (const a of r.data?.accounts ?? []) {
      if (!sameName(a.display_name, q.name)) continue;
      const link = verifiedLinks(a.fields).find((u) => linksToKnown(u, q));
      if (link) return fediverseFindings(q, a, `verified rel=me link to ${link}`, 0.85);
    }
    return [];
  },
};

// ---------- 3. OpenPGP Web Key Directory ----------

/** Fetch a WKD key for an address (advanced then direct method). Returns user IDs, or null on miss. */
export async function wkdLookup(ctx: ProviderContext, email: string): Promise<string[] | null> {
  const [local, domain] = email.toLowerCase().split('@');
  if (!local || !domain) return null;
  const h = wkdHash(local);
  const l = encodeURIComponent(local);
  const urls = [
    `https://openpgpkey.${domain}/.well-known/openpgpkey/${domain}/hu/${h}?l=${l}`,
    `https://${domain}/.well-known/openpgpkey/hu/${h}?l=${l}`,
  ];
  for (const url of urls) {
    const res = await tryFetch(ctx, url, {}, 8000);
    if (!res || res.status !== 200) continue;
    const ct = res.headers.get('content-type') ?? '';
    if (/text\/html/i.test(ct)) continue; // catch-all web servers
    const bin = await readCapped(res, 500_000);
    if (!bin.length || !(bin[0] & 0x80)) continue; // not an OpenPGP packet stream
    const uids = userIdsFromArmored(Buffer.from(bin).toString('base64'));
    if (uids.length) return uids;
  }
  return null;
}

export const wkdProvider: Provider = {
  id: 'wkd',
  kind: 'free',
  description: 'OpenPGP Web Key Directory: the email domain published a key for this exact address',
  provides: ['email', 'name'],
  needs: (q) => emailsToCheck(q).length > 0,
  async run(q, ctx) {
    const out: Finding[] = [];
    for (const email of emailsToCheck(q)) {
      const uids = await wkdLookup(ctx, email);
      if (!uids) continue;
      const mine = uids.filter((u) => u.toLowerCase().includes(`<${email}>`) || u.toLowerCase() === email);
      if (!mine.length) continue;
      const names = mine.map((u) => u.match(/^([^<]+?)\s*</)?.[1]).filter((n): n is string => Boolean(n));
      // A named key for someone else at this address means the guess is the wrong person.
      if (q.name && names.length && !names.some((n) => sameName(n, q.name, true))) continue;
      out.push({ field: 'email', value: email, source: 'wkd', confidence: 0.9, evidence: 'domain publishes an OpenPGP key for this address (WKD)' });
      const n = names.find((x) => !q.name || sameName(x, q.name, true));
      if (n) out.push({ field: 'name', value: n, source: 'wkd', confidence: 0.8 });
      break;
    }
    return out;
  },
};

// ---------- 4. Libravatar ----------

export const libravatarProvider: Provider = {
  id: 'libravatar',
  kind: 'free',
  description: 'Libravatar: an avatar is registered for this email (exists signal)',
  provides: ['email', 'photo'],
  needs: (q) => emailsToCheck(q).length > 0,
  async run(q, ctx) {
    for (const email of emailsToCheck(q)) {
      const url = `https://seccdn.libravatar.org/avatar/${sha256(email)}?d=404&s=200`;
      const res = await tryFetch(ctx, url, {}, 8000);
      if (!res || res.status !== 200 || !/^image\//.test(res.headers.get('content-type') ?? '')) continue;
      await res.body?.cancel().catch(() => {});
      return [
        { field: 'email', value: email, source: 'libravatar', confidence: 0.5, evidence: 'libravatar avatar registered' },
        { field: 'photo', value: url.replace('?d=404&s=200', '?s=200'), source: 'libravatar', confidence: 0.5 },
      ];
    }
    return [];
  },
};

// ---------- 5. Nostr NIP-05 ----------

export const nostrProvider: Provider = {
  id: 'nostr-nip05',
  kind: 'free',
  description: 'Nostr NIP-05: the company domain vouches for a name-shaped identifier',
  provides: ['profile'],
  needs: (q) => Boolean(q.domain && q.lastName && nostrLocals(q).length),
  async run(q, ctx) {
    const locals = nostrLocals(q);
    const res = await tryFetch(ctx, `https://${q.domain}/.well-known/nostr.json?name=${encodeURIComponent(locals[0])}`, {}, 8000);
    if (!res || res.status !== 200) return [];
    const j: any = await res.json().catch(() => null);
    const names: Record<string, unknown> = j?.names && typeof j.names === 'object' ? j.names : {};
    // Servers often return all names at once, so one request covers every candidate.
    for (const local of locals) {
      const pk = names[local];
      if (typeof pk === 'string' && /^[0-9a-f]{64}$/i.test(pk)) {
        return [{ field: 'profile', value: `https://njump.me/${npub(pk.toLowerCase())}`, source: 'nostr-nip05', confidence: 0.6, evidence: `${local}@${q.domain} (NIP-05)` }];
      }
    }
    return [];
  },
};

function nostrLocals(q: PersonQuery): string[] {
  const out = new Set<string>();
  // Only identifiers that contain the last name: "jack@..." on a shared host could be anyone.
  const last = slug(q.lastName ?? '');
  for (const e of emailsToCheck(q)) if (q.domain && e.endsWith(`@${q.domain}`) && last.length >= 3 && slug(e.split('@')[0]).includes(last)) out.add(e.split('@')[0]);
  for (const u of q.usernames ?? []) if (last.length >= 3 && slug(u).includes(last)) out.add(u.toLowerCase());
  return [...out].slice(0, 4);
}

// ---------- 6. humans.txt ----------

export interface HumansEntry { title?: string; email?: string; twitter?: string; location?: string }

/** Find the person's block in a humans.txt and pull role, contact, twitter and location from it. */
export function parseHumansTxt(txt: string, name: string): HumansEntry | null {
  const blocks = txt.replace(/\r/g, '').split(/\n\s*\n|\/\*[^*]*\*\//);
  for (const block of blocks) {
    const lines = block.split('\n').map((l) => l.trim()).filter(Boolean);
    const kv = lines.map((l) => {
      const m = l.match(/^([^:]{1,40}):\s*(.+)$/);
      return m ? { k: m[1].trim().toLowerCase(), v: m[2].trim() } : { k: '', v: l };
    });
    const hit = kv.find((x) => sameName(x.v, name));
    if (!hit) continue;
    const e: HumansEntry = {};
    const get = (re: RegExp) => kv.find((x) => re.test(x.k))?.v;
    const role = get(/^(role|title|position|job)/);
    if (role) e.title = role;
    else if (hit.k && !/^(name|author|team|member|people)/.test(hit.k)) e.title = hit.k.replace(/\b\w/g, (c) => c.toUpperCase());
    const contact = get(/^(contact|e-?mail|mail)/);
    if (contact) {
      const em = contact.replace(/\s*[[(]\s*at\s*[\])]\s*/gi, '@').replace(/\s*[[(]\s*dot\s*[\])]\s*/gi, '.').match(/[\w.+-]+@[\w-]+(\.[\w-]+)+/);
      if (em) e.email = em[0].toLowerCase();
    }
    const tw = get(/^twitter|^x$/)?.match(/@?([A-Za-z0-9_]{1,15})\b/)?.[1];
    if (tw) e.twitter = `https://x.com/${tw}`;
    const loc = get(/^(location|from|city|based)/);
    if (loc) e.location = loc;
    return e;
  }
  return null;
}

export const humansTxtProvider: Provider = {
  id: 'humans-txt',
  kind: 'free',
  description: "The company's humans.txt team list",
  provides: ['title', 'email', 'twitter', 'location'],
  needs: (q) => Boolean(q.name && q.lastName && q.domain),
  async run(q, ctx) {
    const res = await tryFetch(ctx, `https://${q.domain}/humans.txt`);
    if (!res || res.status !== 200 || /text\/html/i.test(res.headers.get('content-type') ?? '')) return [];
    const e = parseHumansTxt(await textCapped(res, 200_000), q.name!);
    if (!e) return [];
    const src = 'humans-txt';
    const ev = `${q.domain}/humans.txt`;
    const out: Finding[] = [];
    if (e.title && e.title.length <= 80) out.push({ field: 'title', value: e.title, source: src, confidence: 0.6, evidence: ev });
    if (e.email && localPartMatches(e.email, q)) out.push({ field: 'email', value: e.email, source: src, confidence: 0.85, evidence: ev });
    if (e.twitter) out.push({ field: 'twitter', value: e.twitter, source: src, confidence: 0.7, evidence: ev });
    if (e.location) out.push({ field: 'location', value: e.location, source: src, confidence: 0.6, evidence: ev });
    return out;
  },
};

// ---------- 7. Team / about page ----------

const TITLE_WORDS =
  /\b(ceo|cto|cfo|coo|cmo|cio|cpo|cro|ciso|vp|svp|evp|founder|co-?founder|owner|president|chair(man|woman|person)?|director|head|manager|lead|chief|officer|partner|principal|engineer|developer|designer|architect|scientist|analyst|consultant|advisor|adviser|associate|specialist|coordinator|administrator|assistant|executive|editor|writer|counsel|attorney|lawyer|accountant|controller|treasurer|secretary|recruiter|marketing|sales|operations|product|engineering|finance|research(er)?|professor|physician|doctor|dentist|nurse|therapist|agent|broker|realtor|strategist|producer|intern|member|board|investor|general manager|gm|md|managing)\b/i;

const BLOCK_TAGS = /<\/?(div|p|h[1-6]|li|ul|ol|br|tr|td|th|section|article|header|footer|figure|figcaption|dd|dt|dl|blockquote|table|main|aside|nav|button)\b[^>]*>/gi;

/** HTML -> lines of text, with links kept as [[url]] markers so we can find a card's mailto/LinkedIn. */
export function htmlToLines(html: string): string[] {
  const s = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|svg|noscript|template|head)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<a\b[^>]*?href\s*=\s*["']([^"']+)["'][^>]*>/gi, (_, href: string) => {
      const h = decodeEntities(href).trim();
      return /^mailto:|linkedin\.com\/in\//i.test(h) ? ` [[${h}]] ` : ' ';
    })
    .replace(BLOCK_TAGS, '\n')
    .replace(/<[^>]+>/g, ' ');
  return decodeEntities(s)
    .split('\n')
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
}

function looksLikeTitle(line: string, name: string): boolean {
  const t = line.replace(/\[\[[^\]]*\]\]/g, '').trim();
  if (!t || t.length > 70 || t.split(/\s+/).length > 9) return false;
  if (sameName(t, name)) return false;
  return TITLE_WORDS.test(t);
}

function cleanTitle(s: string): string {
  return s.replace(/\[\[[^\]]*\]\]/g, '').replace(/^[\s,|:–—-]+|[\s,|:–—-]+$/g, '').trim();
}

export interface TeamCard { title?: string; titleConfidence?: number; email?: string; linkedin?: string }

/** Find the person on a team/about page: nearby job title, and a mailto/LinkedIn in the same card. */
export function parseTeamPage(html: string, q: PersonQuery): TeamCard | null {
  const name = q.name!;
  const lines = htmlToLines(html);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const plain = line.replace(/\[\[[^\]]*\]\]/g, ' ').trim();
    if (plain.length > 120) continue;
    // "Jane Doe", "Jane Doe, CEO", "Jane Doe | Head of Sales", "Jane Doe - Founder"
    const parts = plain.split(/\s+[|–—-]\s+|,\s+|\s*:\s+|\s*·\s*/).map((p) => p.trim()).filter(Boolean);
    const idx = parts.findIndex((p) => p.split(/\s+/).length <= 5 && sameName(p, name));
    if (idx < 0) continue;

    const card: TeamCard = {};
    const rest = parts.filter((_, k) => k !== idx).join(', ');
    if (rest && looksLikeTitle(rest, name)) {
      card.title = cleanTitle(rest);
      card.titleConfidence = 0.7;
    } else {
      // Card layout: title is usually the next short line; fall back to the line before (lower confidence).
      for (let k = i + 1; k <= i + 2 && k < lines.length; k++) {
        const c = lines[k].replace(/\[\[[^\]]*\]\]/g, '').trim();
        if (!c) continue;
        if (looksLikeTitle(c, name)) {
          card.title = cleanTitle(c);
          card.titleConfidence = 0.7;
          break;
        }
        if (c.split(/\s+/).length <= 4 && /^[A-Z][a-z]+ [A-Z]/.test(c)) break; // next person's name
      }
      if (!card.title && i > 0 && looksLikeTitle(lines[i - 1], name)) {
        card.title = cleanTitle(lines[i - 1]);
        card.titleConfidence = 0.6;
      }
    }

    // Links within ~200 chars around the name; only accept ones that are clearly this person's.
    const before = lines.slice(Math.max(0, i - 3), i).join(' ').slice(-150);
    const after = lines.slice(i, i + 8).join(' ').slice(0, 260 + line.length);
    const first = slug(q.firstName ?? '');
    const last = slug(q.lastName ?? '');
    for (const m of `${before} ${after}`.matchAll(/\[\[([^\]]+)\]\]/g)) {
      const href = m[1];
      if (/^mailto:/i.test(href) && !card.email) {
        const em = decodeURIComponent(href.slice(7).split('?')[0]).trim().toLowerCase();
        if (/^[^@\s]+@[^@\s]+\.[a-z]{2,}$/.test(em) && localPartMatches(em, q)) card.email = em;
      } else if (/linkedin\.com\/in\//i.test(href) && !card.linkedin) {
        const s = slug(href.split(/linkedin\.com\/in\//i)[1].split(/[/?#]/)[0]);
        if ((last.length >= 3 && s.includes(last)) || (first.length >= 3 && s.startsWith(first) && last && s.includes(last[0]))) {
          card.linkedin = href.replace(/^http:/, 'https:').split(/[?#]/)[0];
        }
      }
    }
    if (card.title || card.email || card.linkedin) return card;
  }
  return null;
}

const TEAM_PATHS = ['/team', '/about', '/about-us', '/company', '/people', '/leadership'];
const TEAM_LINK = /\b(team|people|leadership|staff|management|founders|our-team|meet-the-team|who-we-are)\b/i;

/** Same-site links that look like a team page (by path or by link text), absolute URLs. */
export function teamLinks(html: string, base: string, domain: string): string[] {
  const out = new Set<string>();
  for (const m of html.matchAll(/<a\b[^>]*?href\s*=\s*["']([^"'#]+)["'][^>]*>([\s\S]{0,200}?)<\/a>/gi)) {
    const text = m[2].replace(/<[^>]+>/g, ' ');
    let path: string;
    try {
      const u = new URL(decodeEntities(m[1]), base);
      if (!onDomain(u.hostname.replace(/^www\./, ''), domain)) continue;
      u.hash = '';
      path = u.toString();
    } catch {
      continue;
    }
    if (TEAM_LINK.test(new URL(path).pathname.replace(/[-_/]/g, ' ')) || TEAM_LINK.test(text)) out.add(path);
  }
  return [...out];
}

export const teamPageProvider: Provider = {
  id: 'team-page',
  kind: 'free',
  description: "The company's own team / about page: job title, email and LinkedIn next to the person's name",
  provides: ['title', 'email', 'linkedin'],
  needs: (q) => Boolean(q.name && q.lastName && q.domain),
  async run(q, ctx) {
    const queue = TEAM_PATHS.map((p) => `https://${q.domain}${p}`);
    const seen = new Set<string>();
    let requests = 0;
    let okPages = 0;
    while (queue.length && requests < 6 && okPages < 3) {
      const url = queue.shift()!;
      if (seen.has(url)) continue;
      seen.add(url);
      requests++;
      const res = await tryFetch(ctx, url, { headers: { Accept: 'text/html' } });
      if (!res || res.status !== 200 || !/html/i.test(res.headers.get('content-type') ?? 'text/html')) continue;
      const finalUrl = res.url || url;
      if ((finalUrl !== url && seen.has(finalUrl)) || !onDomain(hostOf(finalUrl), q.domain)) {
        await res.body?.cancel().catch(() => {});
        continue;
      }
      seen.add(finalUrl);
      okPages++;
      const html = await textCapped(res);
      const card = parseTeamPage(html, q);
      if (!card) {
        // An about page often links to the real team page under another path: try those next.
        queue.unshift(...teamLinks(html, finalUrl, q.domain!).filter((u) => !seen.has(u)).slice(0, 2));
        continue;
      }
      const out: Finding[] = [];
      if (card.title) out.push({ field: 'title', value: card.title, source: 'team-page', confidence: card.titleConfidence ?? 0.7, evidence: finalUrl });
      if (card.email) out.push({ field: 'email', value: card.email, source: 'team-page', confidence: 0.85, evidence: finalUrl });
      if (card.linkedin) out.push({ field: 'linkedin', value: card.linkedin, source: 'team-page', confidence: 0.8, evidence: finalUrl });
      return out;
    }
    return [];
  },
};

// ---------- 8. Medium ----------

export const mediumProvider: Provider = {
  id: 'medium',
  kind: 'free',
  description: 'Medium author feed for a known username (author name must match)',
  provides: ['profile'],
  needs: (q) => Boolean(q.name && q.usernames?.length),
  async run(q, ctx) {
    for (const u of (q.usernames ?? []).slice(0, 2)) {
      if (!/^[A-Za-z0-9._-]{2,30}$/.test(u)) continue;
      const res = await tryFetch(ctx, `https://medium.com/feed/@${u}`, {}, 8000);
      if (!res || res.status !== 200) continue;
      const xml = await textCapped(res, 300_000);
      const title = xml.match(/<channel>[\s\S]*?<title>(?:<!\[CDATA\[)?\s*Stories by (.+?) on Medium/)?.[1];
      if (title && sameName(decodeEntities(title), q.name)) {
        return [{ field: 'profile', value: `https://medium.com/@${u}`, source: 'medium', confidence: 0.7, evidence: `Medium feed author "${title}"` }];
      }
    }
    return [];
  },
};

export const SOCIAL_PROVIDERS: Provider[] = [
  teamPageProvider,
  humansTxtProvider,
  wkdProvider,
  libravatarProvider,
  blueskyProvider,
  mastodonProvider,
  nostrProvider,
  mediumProvider,
];
