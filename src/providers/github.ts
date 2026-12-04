import type { Finding, PersonQuery, Provider, ProviderContext } from '../types.ts';
import { getJson, UA } from '../util/http.ts';
import { CLAIMED, LINKED, linksBack, sameName as samePerson } from '../util/match.ts';

const API = 'https://api.github.com';
const NOREPLY = /noreply|users\.noreply\.github\.com|localhost|\.local$/i;

function headers(ctx: ProviderContext): Record<string, string> {
  const h: Record<string, string> = { 'User-Agent': UA, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' };
  if (ctx.env.GITHUB_TOKEN) h.Authorization = `Bearer ${ctx.env.GITHUB_TOKEN}`;
  return h;
}

/** Same first and last name as the query, compared word by word ("YannLeCun25" is not "Yann LeCun"). */
function sameName(a: string | null | undefined, q: PersonQuery): boolean {
  return Boolean(q.firstName && q.lastName) && samePerson(a ?? undefined, `${q.firstName} ${q.lastName}`);
}

function mentions(text: string | null | undefined, q: PersonQuery): boolean {
  if (!text) return false;
  const t = text.toLowerCase();
  if (q.domain && t.includes(q.domain.split('.')[0])) return true;
  if (q.company && t.includes(q.company.toLowerCase())) return true;
  return false;
}

/**
 * GitHub (free; GITHUB_TOKEN optional, raises search limit 10 -> 30/min).
 * - email given: find the account that authored commits with it
 * - name + domain: find commit author emails at that domain
 * - then read the public profile (name, company, location, blog, twitter, bio)
 */
export const githubProvider: Provider = {
  id: 'github',
  kind: 'free',
  description: 'GitHub public profiles and commit author emails',
  provides: ['email', 'personal_email', 'github', 'name', 'company', 'location', 'website', 'twitter', 'bio', 'photo'],
  needs: (q) => Boolean(q.github || q.email || (q.firstName && q.lastName && (q.domain || q.company))),
  async run(q, ctx) {
    const h = headers(ctx);
    const out: Finding[] = [];
    let login = q.github ?? null;
    let matchConf = login ? 0.95 : 0;

    if (!login && q.email) {
      const r = await getJson(ctx.fetch, `${API}/search/commits?q=${encodeURIComponent(`author-email:${q.email}`)}&per_page=5`, { headers: h });
      const a = r.data?.items?.find((i: any) => i.author?.login)?.author?.login;
      if (a) { login = a; matchConf = 0.9; }
    }

    if (!login && q.firstName && q.lastName && q.domain) {
      const r = await getJson(
        ctx.fetch,
        `${API}/search/commits?q=${encodeURIComponent(`author-name:"${q.firstName} ${q.lastName}"`)}&per_page=50`,
        { headers: h },
      );
      const atDomain = new Map<string, string | null>();
      for (const it of r.data?.items ?? []) {
        const em = String(it.commit?.author?.email ?? '').toLowerCase();
        if (!em || NOREPLY.test(em)) continue;
        if (em.endsWith(`@${q.domain}`) && sameName(it.commit?.author?.name, q)) atDomain.set(em, it.author?.login ?? null);
      }
      for (const [em, l] of atDomain) {
        out.push({ field: 'email', value: em, source: 'github', confidence: 0.85, evidence: 'commit author email' });
        if (l && !login) { login = l; matchConf = 0.85; }
      }
    }

    if (!login && q.firstName && q.lastName && (q.domain || q.company)) {
      const r = await getJson(
        ctx.fetch,
        `${API}/search/users?q=${encodeURIComponent(`fullname:"${q.firstName} ${q.lastName}"`)}&per_page=5`,
        { headers: h },
      );
      for (const u of r.data?.items ?? []) {
        const p = (await getJson(ctx.fetch, `${API}/users/${u.login}`, { headers: h })).data;
        if (p && sameName(p.name, q) && (mentions(p.company, q) || mentions(p.blog, q) || (q.domain && p.email?.endsWith(`@${q.domain}`)))) {
          // Name + company is only claimed: copycat accounts copy both. The person's own site linking
          // back to this account is what a copycat cannot fake.
          login = p.login;
          matchConf = (await linksBack(ctx.fetch, p.blog, `github.com/${p.login}`)) ? LINKED : CLAIMED;
          break;
        }
      }
    }

    if (!login) return out;
    const p = (await getJson(ctx.fetch, `${API}/users/${login}`, { headers: h })).data;
    if (!p) return out;
    const c = matchConf;
    const add = (field: Finding['field'], value: unknown, conf = c) => {
      if (typeof value === 'string' && value.trim()) out.push({ field, value: value.trim(), source: 'github', confidence: conf });
    };
    add('github', p.html_url);
    add('name', p.name);
    add('company', p.company?.replace(/^@/, ''));
    add('location', p.location);
    if (/(twitter|x)\.com\//i.test(p.blog ?? '')) add('twitter', p.blog);
    else add('website', p.blog);
    add('twitter', p.twitter_username ? `https://x.com/${p.twitter_username}` : null);
    add('bio', p.bio);
    add('photo', p.avatar_url, c * 0.9);
    if (p.email && !NOREPLY.test(p.email)) {
      const em = String(p.email).toLowerCase();
      // A profile email at another domain (e.g. gmail) is not the work email we were asked for.
      add(q.domain && !em.endsWith(`@${q.domain}`) ? 'personal_email' : 'email', em, Math.min(0.95, c));
    }
    return out;
  },
};
