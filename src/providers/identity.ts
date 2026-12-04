import type { Finding, Provider } from '../types.ts';
import { getJson, UA } from '../util/http.ts';
import { openpgpLookup, sha256 } from './signals.ts';

/** Gravatar public profile by email hash (free, no key needed for public fields). */
export const gravatarProvider: Provider = {
  id: 'gravatar',
  kind: 'free',
  description: 'Gravatar public profile from an email address',
  provides: ['email', 'name', 'title', 'company', 'location', 'photo', 'bio', 'website', 'linkedin', 'github', 'twitter'],
  needs: (q) => Boolean(q.email),
  async run(q, ctx) {
    const headers: Record<string, string> = { 'User-Agent': UA };
    if (ctx.env.GRAVATAR_API_KEY) headers.Authorization = `Bearer ${ctx.env.GRAVATAR_API_KEY}`;
    const r = await getJson(ctx.fetch, `https://api.gravatar.com/v3/profiles/${sha256(q.email!)}`, { headers });
    const p: any = r.data;
    if (!p) return [];
    const out: Finding[] = [{ field: 'email', value: q.email!, source: 'gravatar', confidence: 0.75, evidence: 'gravatar profile exists' }];
    const add = (field: Finding['field'], v: unknown, conf = 0.75) => {
      if (typeof v === 'string' && v.trim()) out.push({ field, value: v.trim(), source: 'gravatar', confidence: conf });
    };
    add('name', p.display_name);
    add('title', p.job_title);
    add('company', p.company);
    add('location', p.location);
    add('photo', p.avatar_url);
    add('bio', p.description);
    for (const a of p.verified_accounts ?? []) {
      const t = String(a.service_type ?? a.service_label ?? '').toLowerCase();
      if (t.includes('linkedin')) add('linkedin', a.url, 0.9);
      else if (t.includes('github')) add('github', a.url, 0.9);
      else if (t === 'twitter' || t === 'x') add('twitter', a.url, 0.9);
    }
    for (const l of p.links ?? []) add('website', l.url, 0.6);
    return out;
  },
};

/** keys.openpgp.org: owner-verified email + the name on the key. */
export const openpgpProvider: Provider = {
  id: 'openpgp',
  kind: 'free',
  description: 'OpenPGP keyserver (owner-verified emails and key names)',
  provides: ['email', 'name'],
  needs: (q) => Boolean(q.email),
  async run(q, ctx) {
    const uids = await openpgpLookup(ctx.fetch, q.email!);
    if (!uids) return [];
    const out: Finding[] = [{ field: 'email', value: q.email!, source: 'openpgp', confidence: 0.9, evidence: 'owner-verified key' }];
    for (const u of uids) {
      const m = u.match(/^([^<]+?)\s*</);
      if (m && u.toLowerCase().includes(q.email!)) out.push({ field: 'name', value: m[1], source: 'openpgp', confidence: 0.8 });
    }
    return out;
  },
};
