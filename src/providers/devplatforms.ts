import type { Field, Finding, PersonQuery, Provider } from '../types.ts';
import { getJson, HttpError, QuotaExceeded, UA } from '../util/http.ts';
import { mentionsCompany, sameName } from '../util/match.ts';
import { slug } from '../util/names.ts';

/*
 * Developer platforms. Two input styles:
 * - by handle: q.github / q.usernames (router-filled). The same handle on another site is NOT proof of the
 *   same person, so every hit must either link back to q.github (0.85+) or carry a matching display name (0.6).
 * - by name: name search, accepted only with sameName() plus a company or profile cross-check.
 */

const H = { 'User-Agent': UA };
const NOREPLY = /noreply|no-reply|localhost|\.local$|example\.(com|org)$/i;
const EMAIL_RE = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi;

type Out = Finding[];

/** Candidate handles, GitHub login first, de-duplicated case-insensitively, at most 3 (be polite). */
export function handles(q: PersonQuery): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const h of [q.github, ...(q.usernames ?? [])]) {
    if (!h || !/^[A-Za-z0-9._-]{2,39}$/.test(h) || seen.has(h.toLowerCase())) continue;
    seen.add(h.toLowerCase());
    out.push(h);
  }
  return out.slice(0, 3);
}

const byHandle = (q: PersonQuery) => Boolean(q.github || q.usernames?.length);
const byName = (q: PersonQuery) => Boolean(q.firstName && q.lastName);
const fullName = (q: PersonQuery) => q.name ?? [q.firstName, q.lastName].filter(Boolean).join(' ');

/** Does some text link to the query's GitHub account (github.com/<login> or <login>.github.io)? */
export function linksGithub(text: string | null | undefined, q: PersonQuery): boolean {
  if (!text || !q.github) return false;
  const l = q.github.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`github\\.com/${l}(?![a-z0-9-])|\\b${l}\\.github\\.io`, 'i').test(text);
}

/** Does text name the person ("Jane Doe", or "janedoe" as in janedoe.com)? */
function mentionsName(text: string, q: PersonQuery): boolean {
  if (!q.firstName || !q.lastName) return false;
  const f = slug(q.firstName);
  const l = slug(q.lastName);
  if (f.length < 2 || l.length < 2) return false;
  return slug(text).includes(f + l) || new RegExp(`\\b${q.firstName}\\s+${q.lastName}\\b`, 'i').test(text);
}

/**
 * The confidence rule shared by every handle-based source.
 * 0.9 links back to q.github; 0.75 name matches and company mentioned; 0.6 name matches; 0 otherwise.
 */
export function judge(q: PersonQuery, name: string | null | undefined, texts: (string | null | undefined)[]): number {
  if (texts.some((t) => linksGithub(t, q))) return 0.9;
  if (!sameName(name ?? undefined, fullName(q))) return 0;
  return texts.some((t) => mentionsCompany(t, q)) ? 0.75 : 0.6;
}

function adder(out: Out, source: string, conf: number) {
  return (field: Field, value: unknown, c = conf, evidence?: string) => {
    if (typeof value !== 'string' || !value.trim()) return;
    const v = value.trim();
    if (out.some((f) => f.field === field && f.value.toLowerCase() === v.toLowerCase())) return;
    out.push({ field, value: v, source, confidence: c, ...(evidence ? { evidence } : {}) });
  };
}

/** An email is the work email only when it sits at the query's domain. */
function emailField(q: PersonQuery, em: string): Field {
  return q.domain && em.toLowerCase().endsWith(`@${q.domain}`) ? 'email' : 'personal_email';
}

function addEmail(add: ReturnType<typeof adder>, q: PersonQuery, em: unknown, conf: number, evidence?: string) {
  if (typeof em !== 'string' || !em.includes('@') || NOREPLY.test(em)) return;
  add(emailField(q, em), em.toLowerCase(), conf, evidence);
}

/** URL-ish string to a usable URL; twitter/x URLs go to the twitter field. */
function addLink(add: ReturnType<typeof adder>, url: unknown, conf: number) {
  if (typeof url !== 'string' || !url.trim()) return;
  const u = /^https?:\/\//i.test(url) ? url : `https://${url}`;
  if (/keybase\.io\/[^/]+\/sigs\//i.test(u)) return; // proof statements, not a profile
  if (/(twitter|x)\.com\//i.test(u)) add('twitter', u, conf);
  else if (/keybase\.io\/|reddit\.com\/user|news\.ycombinator\.com\/user|mastodon|bsky\.app\/profile/i.test(u)) add('profile', u, conf);
  else if (/linkedin\.com\//i.test(u)) add('linkedin', u, conf);
  else if (/github\.com\//i.test(u)) add('github', u, conf);
  else add('website', u, conf);
}

function decodeHtml(s: string): string {
  return s
    .replace(/<p>/gi, '\n')
    .replace(/<a [^>]*href="([^"]+)"[^>]*>[^<]*<\/a>/gi, ' $1 ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)))
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

/** Try each candidate handle until one passes judge(). */
async function firstMatch<T>(
  q: PersonQuery,
  fetchOne: (h: string) => Promise<T | null>,
  score: (p: T) => number,
  list = handles(q),
): Promise<{ h: string; p: T; c: number } | null> {
  for (const h of list) {
    const p = await fetchOne(h);
    if (!p) continue;
    const c = score(p);
    if (c > 0) return { h, p, c };
  }
  return null;
}

// ---------------------------------------------------------------------------

/** GitLab: username lookup works without a key (name only); GITLAB_TOKEN unlocks name search and full profiles. */
export const gitlabProvider: Provider = {
  id: 'gitlab',
  kind: 'free',
  description: 'GitLab.com public profiles (GITLAB_TOKEN optional, enables name search and full profile)',
  provides: ['profile', 'name', 'company', 'title', 'location', 'website', 'linkedin', 'twitter', 'bio', 'photo', 'personal_email', 'email'],
  needs: (q) => byHandle(q) || (byName(q) && Boolean(q.domain || q.company)),
  async run(q, ctx) {
    const h: Record<string, string> = { ...H };
    if (ctx.env.GITLAB_TOKEN) h['PRIVATE-TOKEN'] = ctx.env.GITLAB_TOKEN;
    const API = 'https://gitlab.com/api/v4';
    const full = async (u: any) =>
      ctx.env.GITLAB_TOKEN ? ((await getJson(ctx.fetch, `${API}/users/${u.id}`, { headers: h })).data ?? u) : u;
    const texts = (p: any) => [p.website_url, p.bio, p.organization, p.twitter ? `https://x.com/${p.twitter}` : null];
    const score = (p: any) => judge(q, p.name, texts(p));

    let hit = await firstMatch(
      q,
      async (u) => {
        const r = (await getJson<any[]>(ctx.fetch, `${API}/users?username=${encodeURIComponent(u)}`, { headers: h })).data;
        return r?.[0] ? full(r[0]) : null;
      },
      score,
    );
    if (!hit && ctx.env.GITLAB_TOKEN && byName(q) && (q.domain || q.company)) {
      const r = (await getJson<any[]>(ctx.fetch, `${API}/users?search=${encodeURIComponent(fullName(q))}&per_page=5`, { headers: h })).data ?? [];
      for (const u of r.filter((x) => sameName(x.name, fullName(q))).slice(0, 3)) {
        const p = await full(u);
        const c = score(p);
        // Name search needs more than the name: a company mention or a link back.
        if (c >= 0.75) { hit = { h: p.username, p, c }; break; }
      }
    }
    if (!hit) return [];
    const { p, c } = hit;
    const out: Out = [];
    const add = adder(out, 'gitlab', c);
    add('profile', p.web_url ?? `https://gitlab.com/${p.username}`);
    add('name', p.name);
    add('company', p.organization);
    add('title', p.job_title);
    add('location', p.location);
    addLink(add, p.website_url, c);
    if (p.linkedin) add('linkedin', /^https?:/.test(p.linkedin) ? p.linkedin : `https://www.linkedin.com/in/${p.linkedin}`);
    if (p.twitter) add('twitter', `https://x.com/${p.twitter}`);
    add('bio', p.bio);
    add('photo', p.avatar_url, c * 0.9);
    addEmail(add, q, p.public_email, c);
    return out;
  },
};

// ---------------------------------------------------------------------------

/** Stack Exchange filter: default user fields + about_me, minus badges/collectives. */
const SE_FILTER = '!2.Lw3JRM6rB4qH0Q-WV9v';

export const stackexchangeProvider: Provider = {
  id: 'stackexchange',
  kind: 'free',
  description: 'Stack Overflow users by name, accepted only with name + company/GitHub cross-check (STACKEXCHANGE_KEY optional)',
  provides: ['profile', 'location', 'website', 'photo'],
  needs: (q) => byName(q) && Boolean(q.domain || q.company || q.github),
  async run(q, ctx) {
    const key = ctx.env.STACKEXCHANGE_KEY ? `&key=${encodeURIComponent(ctx.env.STACKEXCHANGE_KEY)}` : '';
    const url = `https://api.stackexchange.com/2.3/users?inname=${encodeURIComponent(fullName(q))}&site=stackoverflow&pagesize=10&order=desc&sort=reputation&filter=${SE_FILTER}${key}`;
    let data: any;
    try {
      data = (await getJson(ctx.fetch, url, { headers: H })).data;
    } catch (e) {
      if (e instanceof HttpError && /throttle_violation|quota/i.test(e.body)) throw new QuotaExceeded(`stackexchange: ${e.body.slice(0, 120)}`);
      throw e;
    }
    if (!data) return [];
    if (data.quota_remaining === 0) ctx.log('stackexchange: daily quota used up');
    if (data.backoff) ctx.log(`stackexchange: asked to back off ${data.backoff}s`);
    for (const u of data.items ?? []) {
      const name = decodeHtml(String(u.display_name ?? ''));
      if (!sameName(name, fullName(q))) continue;
      const about = u.about_me ? decodeHtml(String(u.about_me)) : '';
      const texts = [u.website_url, u.location, about];
      let c = 0;
      if (texts.some((t) => linksGithub(t, q))) c = 0.85;
      else if (texts.some((t) => mentionsCompany(t, q))) c = 0.7;
      if (!c) continue;
      const out: Out = [];
      const add = adder(out, 'stackexchange', c);
      add('profile', u.link);
      add('location', u.location ? decodeHtml(u.location) : null);
      addLink(add, u.website_url, c);
      add('photo', u.profile_image, c * 0.9);
      return out;
    }
    return [];
  },
};

// ---------------------------------------------------------------------------

export const hackernewsProvider: Provider = {
  id: 'hackernews',
  kind: 'free',
  description: 'Hacker News profile "about" text by username (links, name, email)',
  provides: ['profile', 'personal_email', 'email', 'website'],
  needs: byHandle,
  async run(q, ctx) {
    const hit = await firstMatch(
      q,
      async (u) => (await getJson(ctx.fetch, `https://hacker-news.firebaseio.com/v0/user/${encodeURIComponent(u)}.json`, { headers: H })).data,
      (p: any) => {
        const about = decodeHtml(String(p.about ?? ''));
        if (!about) return 0;
        if (linksGithub(about, q)) return 0.85;
        if (!mentionsName(about, q)) return 0;
        return mentionsCompany(about, q) ? 0.75 : 0.6;
      },
    );
    if (!hit) return [];
    const about = decodeHtml(String(hit.p.about ?? ''));
    const out: Out = [];
    const add = adder(out, 'hackernews', hit.c);
    add('profile', `https://news.ycombinator.com/user?id=${hit.p.id}`);
    // Only bracketed obfuscation ("jane [at] x [dot] com"); a bare " at " is ordinary prose.
    const deob = about.replace(/\s*[[(]at[\])]\s*/gi, '@').replace(/\s*[[(]dot[\])]\s*/gi, '.');
    for (const em of new Set(deob.match(EMAIL_RE) ?? [])) addEmail(add, q, em, hit.c, 'hacker news about');
    for (const m of about.match(/https?:\/\/[^\s<>"')]+/gi) ?? []) {
      if (/news\.ycombinator\.com/i.test(m)) continue;
      addLink(add, m.replace(/[.,;]+$/, ''), hit.c * 0.9);
    }
    return out;
  },
};

// ---------------------------------------------------------------------------

export const devtoProvider: Provider = {
  id: 'devto',
  kind: 'free',
  description: 'DEV Community profiles by username (GitHub/X usernames are OAuth-linked)',
  provides: ['profile', 'name', 'bio', 'location', 'website', 'github', 'twitter', 'photo'],
  needs: byHandle,
  async run(q, ctx) {
    const hit = await firstMatch(
      q,
      async (u) => (await getJson(ctx.fetch, `https://dev.to/api/users/by_username?url=${encodeURIComponent(u)}`, { headers: H })).data,
      (p: any) => {
        if (q.github && String(p.github_username ?? '').toLowerCase() === q.github.toLowerCase()) return 0.9;
        return judge(q, p.name, [p.website_url, p.summary]);
      },
    );
    if (!hit) return [];
    const { p, c } = hit;
    const out: Out = [];
    const add = adder(out, 'devto', c);
    add('profile', `https://dev.to/${p.username}`);
    add('name', p.name);
    add('bio', p.summary);
    add('location', p.location);
    addLink(add, p.website_url, c);
    if (p.github_username) add('github', `https://github.com/${p.github_username}`);
    if (p.twitter_username) add('twitter', `https://x.com/${p.twitter_username}`);
    add('photo', p.profile_image, c * 0.9);
    return out;
  },
};

// ---------------------------------------------------------------------------

/** Keybase: proofs are signed statements published on each service, so linked accounts are verified. */
export const keybaseProvider: Provider = {
  id: 'keybase',
  kind: 'free',
  description: 'Keybase cryptographically verified account links (GitHub, X, websites, HN, Reddit)',
  provides: ['name', 'github', 'twitter', 'website', 'profile', 'location', 'bio'],
  needs: byHandle,
  async run(q, ctx) {
    const look = async (svc: string, u: string) =>
      (await getJson(ctx.fetch, `https://keybase.io/_/api/1.0/user/lookup.json?${svc}=${encodeURIComponent(u)}&fields=basics,profile,proofs_summary`, { headers: H }))
        .data?.them?.[0] ?? null;
    let user: any = null;
    let c = 0;
    if (q.github) {
      user = await look('github', q.github);
      if (user) c = 0.9;
    }
    if (!user) {
      // Other handles might be X handles. A proven X account is still only ours if the name matches.
      for (const u of handles(q).filter((h) => h !== q.github)) {
        const t = await look('twitter', u);
        if (t && sameName(t.profile?.full_name, fullName(q))) { user = t; c = 0.85; break; }
      }
    }
    if (!user) return [];
    const out: Out = [];
    const add = adder(out, 'keybase', c);
    add('profile', `https://keybase.io/${user.basics?.username}`);
    add('name', user.profile?.full_name);
    add('location', user.profile?.location);
    add('bio', user.profile?.bio);
    for (const pr of user.proofs_summary?.all ?? []) {
      if (pr.state !== 1 || !pr.service_url) continue; // 1 = proof currently verified
      const t = String(pr.proof_type);
      if (t === 'github') add('github', pr.service_url, 0.9);
      else if (t === 'twitter') add('twitter', String(pr.service_url).replace('twitter.com', 'x.com'), 0.9);
      else if (t === 'dns' || t === 'generic_web_site') add('website', String(pr.service_url).replace(/^http:/, 'https:'), 0.9);
      else add('profile', pr.service_url, 0.9);
    }
    return out;
  },
};

// ---------------------------------------------------------------------------

/**
 * npm: packages maintained by <username>; maintainer entries carry the npm account email.
 * The npm user is accepted when its packages live under github.com/<q.github>/, or its email names the person.
 */
export const npmProvider: Provider = {
  id: 'npm',
  kind: 'free',
  description: 'npm registry maintainer emails (accepted via package repo links or a name-bearing email)',
  provides: ['personal_email', 'email', 'profile'],
  needs: byHandle,
  async run(q, ctx) {
    for (const u of handles(q)) {
      const r = (await getJson(ctx.fetch, `https://registry.npmjs.org/-/v1/search?text=maintainer:${encodeURIComponent(u)}&size=20`, { headers: H })).data;
      const pkgs: any[] = (r?.objects ?? []).map((o: any) => o.package).filter(Boolean);
      const emails = new Set<string>();
      for (const p of pkgs)
        for (const m of p.maintainers ?? [])
          if (String(m.username).toLowerCase() === u.toLowerCase() && m.email) emails.add(String(m.email).toLowerCase());
      if (!emails.size) continue;
      const repoLinked = pkgs.some(
        (p) => (p.maintainers ?? []).some((m: any) => String(m.username).toLowerCase() === u.toLowerCase()) && (linksGithub(p.links?.repository, q) || linksGithub(p.links?.homepage, q)),
      );
      const out: Out = [];
      for (const em of emails) {
        const local = slug(em.split('@')[0]);
        const named = Boolean(q.lastName && slug(q.lastName).length >= 3 && local.includes(slug(q.lastName)) && q.firstName && local.includes(slug(q.firstName)[0]));
        const atDomain = Boolean(q.domain && em.endsWith(`@${q.domain}`) && named);
        if (!(repoLinked || named || atDomain)) continue;
        const add = adder(out, 'npm', 0.7);
        addEmail(add, q, em, 0.7, repoLinked ? `npm maintainer of github.com/${q.github} packages` : 'npm maintainer email matches name');
        add('profile', `https://www.npmjs.com/~${u}`);
      }
      if (out.length) return out;
    }
    return [];
  },
};

// ---------------------------------------------------------------------------

/** crates.io accounts are GitHub OAuth logins, so the GitHub login maps to exactly one crates.io user. */
export const cratesProvider: Provider = {
  id: 'crates',
  kind: 'free',
  description: 'crates.io user for the GitHub login (accounts are GitHub OAuth)',
  provides: ['profile', 'name', 'photo'],
  needs: (q) => Boolean(q.github),
  async run(q, ctx) {
    const u = (await getJson(ctx.fetch, `https://crates.io/api/v1/users/${encodeURIComponent(q.github!)}`, { headers: H })).data?.user;
    if (!u || (u.github_username_matches === false)) return [];
    const out: Out = [];
    const add = adder(out, 'crates', 0.9);
    add('profile', `https://crates.io/users/${u.login}`);
    add('name', u.name, 0.85);
    add('photo', u.avatar, 0.8);
    return out;
  },
};

// ---------------------------------------------------------------------------

/** RubyGems: profile shows the email only if public; accepted via gems hosted under github.com/<q.github>/ or a name-bearing email. */
export const rubygemsProvider: Provider = {
  id: 'rubygems',
  kind: 'free',
  description: 'RubyGems public profile email (accepted via gem repo links or a name-bearing email)',
  provides: ['personal_email', 'email', 'profile'],
  needs: byHandle,
  async run(q, ctx) {
    for (const u of handles(q)) {
      const p = (await getJson(ctx.fetch, `https://rubygems.org/api/v1/profiles/${encodeURIComponent(u)}.json`, { headers: H })).data;
      if (!p?.email) continue;
      const em = String(p.email).toLowerCase();
      const local = slug(em.split('@')[0]);
      let c = 0;
      if (q.github) {
        const gems: any[] = (await getJson(ctx.fetch, `https://rubygems.org/api/v1/owners/${encodeURIComponent(u)}/gems.json`, { headers: H })).data ?? [];
        if (gems.some((g) => linksGithub(g.source_code_uri, q) || linksGithub(g.homepage_uri, q))) c = 0.7;
      }
      if (!c && q.firstName && q.lastName && slug(q.lastName).length >= 3 && local.includes(slug(q.lastName)) && local.includes(slug(q.firstName)[0])) c = 0.6;
      if (!c) continue;
      const out: Out = [];
      const add = adder(out, 'rubygems', c);
      addEmail(add, q, em, c, 'rubygems public profile');
      add('profile', `https://rubygems.org/profiles/${p.handle}`);
      return out;
    }
    return [];
  },
};

// ---------------------------------------------------------------------------

/** MetaCPAN (CPAN authors): name search; profiles list GitHub/X/LinkedIn, plus emails and websites. */
export const metacpanProvider: Provider = {
  id: 'metacpan',
  kind: 'free',
  description: 'MetaCPAN author profiles by name (emails, websites, linked accounts)',
  provides: ['email', 'personal_email', 'website', 'location', 'github', 'twitter', 'linkedin', 'profile', 'photo'],
  needs: byName,
  async run(q, ctx) {
    const url = `https://fastapi.metacpan.org/v1/author/_search?q=${encodeURIComponent(`name:"${fullName(q)}"`)}&size=10`;
    const hits: any[] = ((await getJson(ctx.fetch, url, { headers: H })).data?.hits?.hits ?? [])
      .map((h: any) => h._source)
      .filter((a: any) => a && sameName(a.name, fullName(q)));
    const scored = hits.map((a) => {
      const gh = (a.profile ?? []).find((p: any) => p.name === 'github')?.id;
      const texts = [...(a.website ?? []), ...(a.blog ?? []).map((b: any) => b.url), ...(a.email ?? [])];
      let c = 0.6;
      if (q.github && gh && String(gh).toLowerCase() === q.github.toLowerCase()) c = 0.85;
      else if (texts.some((t) => mentionsCompany(t, q))) c = 0.7;
      return { a, c };
    });
    // A bare name match is only trusted when it is the only author with that name.
    const best = scored.sort((x, y) => y.c - x.c)[0];
    if (!best || (best.c === 0.6 && scored.length > 1)) return [];
    const { a, c } = best;
    const out: Out = [];
    const add = adder(out, 'metacpan', c);
    add('profile', `https://metacpan.org/author/${a.pauseid}`);
    for (const em of a.email ?? []) addEmail(add, q, em, Math.min(c, 0.7), 'metacpan author email');
    for (const w of a.website ?? []) addLink(add, w, c * 0.9);
    add('location', [a.city, a.region, a.country].filter(Boolean).join(', '));
    add('photo', a.gravatar_url, c * 0.8);
    for (const p of a.profile ?? []) {
      const id = String(p.id ?? '');
      if (!id) continue;
      if (p.name === 'github') add('github', `https://github.com/${id}`);
      else if (p.name === 'twitter') add('twitter', `https://x.com/${id}`);
      else if (p.name === 'linkedin') add('linkedin', /^https?:/.test(id) ? id : `https://www.linkedin.com/in/${id}`);
      else if (p.name === 'stackoverflow') add('profile', `https://stackoverflow.com/users/${id}`);
    }
    return out;
  },
};

// ---------------------------------------------------------------------------

/** Launchpad: confirms an email belongs to a registered person (getByEmail), or finds a person by name. */
export const launchpadProvider: Provider = {
  id: 'launchpad',
  kind: 'free',
  description: 'Launchpad (Ubuntu) people: email ownership check and name search',
  provides: ['email', 'name', 'profile', 'bio'],
  needs: (q) => Boolean(q.email || q.emailCandidates?.length || byName(q)),
  async run(q, ctx) {
    const API = 'https://api.launchpad.net/1.0/people';
    const out: Out = [];
    const emails = [q.email, ...(q.emailCandidates ?? [])].filter((e): e is string => Boolean(e)).slice(0, 3);
    for (const em of emails) {
      const p = (await getJson(ctx.fetch, `${API}?ws.op=getByEmail&email=${encodeURIComponent(em)}`, { headers: H })).data;
      if (!p || p.is_team) continue;
      const hasName = Boolean(q.firstName && q.lastName);
      if (hasName && !sameName(p.display_name, fullName(q))) continue;
      const c = hasName ? 0.85 : 0.7;
      const add = adder(out, 'launchpad', c);
      add('email', em, c, 'registered Launchpad account email');
      add('profile', p.web_link);
      add('name', p.display_name);
      return out;
    }
    if (!byName(q)) return out;
    const r = (await getJson(ctx.fetch, `${API}?ws.op=findPerson&text=${encodeURIComponent(fullName(q))}&ws.size=5`, { headers: H })).data;
    const people = (r?.entries ?? []).filter((p: any) => !p.is_team && sameName(p.display_name, fullName(q)));
    // Name search: only a unique name match, and only with a company or GitHub cross-check.
    if (people.length !== 1) return out;
    const p = people[0];
    const c = linksGithub(p.description, q) ? 0.85 : mentionsCompany(p.description, q) ? 0.7 : 0;
    if (!c) return out;
    const add = adder(out, 'launchpad', c);
    add('profile', p.web_link);
    add('bio', p.description);
    return out;
  },
};

// ---------------------------------------------------------------------------

export const huggingfaceProvider: Provider = {
  id: 'huggingface',
  kind: 'free',
  description: 'Hugging Face user overview by username (name must match)',
  provides: ['profile', 'bio', 'photo'],
  needs: byHandle,
  async run(q, ctx) {
    const hit = await firstMatch(
      q,
      async (u) => (await getJson(ctx.fetch, `https://huggingface.co/api/users/${encodeURIComponent(u)}/overview`, { headers: H })).data,
      (p: any) => (p.type && p.type !== 'user' ? 0 : judge(q, p.fullname, [p.details])),
    );
    if (!hit) return [];
    const { p, c } = hit;
    const out: Out = [];
    const add = adder(out, 'huggingface', c);
    add('profile', `https://huggingface.co/${p.user ?? hit.h}`);
    add('bio', p.details);
    if (p.avatarUrl && !/\.svg$/.test(p.avatarUrl)) add('photo', String(p.avatarUrl).replace(/^\//, 'https://huggingface.co/'), c * 0.9);
    return out;
  },
};

// ---------------------------------------------------------------------------

export const codebergProvider: Provider = {
  id: 'codeberg',
  kind: 'free',
  description: 'Codeberg (Forgejo) user profiles by username',
  provides: ['profile', 'name', 'website', 'location', 'bio', 'photo', 'personal_email', 'email'],
  needs: byHandle,
  async run(q, ctx) {
    const hit = await firstMatch(
      q,
      async (u) => (await getJson(ctx.fetch, `https://codeberg.org/api/v1/users/${encodeURIComponent(u)}`, { headers: H })).data,
      (p: any) => judge(q, p.full_name, [p.website, p.description]),
    );
    if (!hit) return [];
    const { p, c } = hit;
    const out: Out = [];
    const add = adder(out, 'codeberg', c);
    add('profile', p.html_url ?? `https://codeberg.org/${p.login}`);
    add('name', p.full_name);
    addLink(add, p.website, c);
    add('location', p.location);
    add('bio', p.description);
    add('photo', p.avatar_url, c * 0.9);
    addEmail(add, q, p.email, c);
    return out;
  },
};

// ---------------------------------------------------------------------------

export const dockerhubProvider: Provider = {
  id: 'dockerhub',
  kind: 'free',
  description: 'Docker Hub user profiles by username',
  provides: ['profile', 'name', 'company', 'location', 'website'],
  needs: byHandle,
  async run(q, ctx) {
    const hit = await firstMatch(
      q,
      async (u) => (await getJson(ctx.fetch, `https://hub.docker.com/v2/users/${encodeURIComponent(u)}/`, { headers: H })).data,
      (p: any) => (p.type && p.type !== 'User' ? 0 : judge(q, p.full_name, [p.profile_url, p.company])),
    );
    if (!hit) return [];
    const { p, c } = hit;
    const out: Out = [];
    const add = adder(out, 'dockerhub', c);
    add('profile', `https://hub.docker.com/u/${p.username}`);
    add('name', p.full_name);
    add('company', p.company);
    add('location', p.location);
    addLink(add, p.profile_url, c);
    return out;
  },
};

export const DEV_PROVIDERS: Provider[] = [
  gitlabProvider,
  stackexchangeProvider,
  hackernewsProvider,
  devtoProvider,
  keybaseProvider,
  npmProvider,
  cratesProvider,
  rubygemsProvider,
  metacpanProvider,
  launchpadProvider,
  huggingfaceProvider,
  codebergProvider,
  dockerhubProvider,
];
