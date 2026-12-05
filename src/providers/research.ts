import type { Finding, PersonQuery, Provider } from '../types.ts';
import { getJson, UA } from '../util/http.ts';
import { mentionsCompany, sameName } from '../util/match.ts';
import { slug } from '../util/names.ts';
import { localAuthors, openLocal } from '../local/openalex.ts';

/*
 * Research / academic sources. Every provider follows the same rule:
 * a record is used only if the name matches (sameName) AND an affiliation points at the query's
 * company or domain. Wrong-person data is worse than none.
 */

const H = { 'User-Agent': UA };
const STOP = new Set(['of', 'the', 'and', 'at', 'for', 'de', 'in', 'du', 'la', 'des', 'der', 'und', '&']);

function fullName(q: PersonQuery): string {
  return q.name ?? [q.firstName, q.lastName].filter(Boolean).join(' ');
}

function needsNameAndOrg(q: PersonQuery): boolean {
  const n = fullName(q);
  return Boolean(n && n.trim().includes(' ') && (q.company || q.domain));
}

function hostOf(url: string): string {
  try {
    return new URL(/^[a-z]+:\/\//i.test(url) ? url : `https://${url}`).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return '';
  }
}

/** Host or email domain equals the query domain or is a subdomain of it (cs.stanford.edu -> stanford.edu). */
export function onDomain(hostOrEmail: string | null | undefined, q: PersonQuery): boolean {
  if (!hostOrEmail || !q.domain) return false;
  const h = hostOrEmail.toLowerCase().split('@').pop()!.trim();
  return h === q.domain || h.endsWith(`.${q.domain}`);
}

export function urlOnDomain(url: string | null | undefined, q: PersonQuery): boolean {
  return Boolean(url) && onDomain(hostOf(url!), q);
}

/**
 * Does an institution name point at the query's company or domain?
 * mentionsCompany, plus forms common for universities:
 * an exact acronym token ("NYU" for nyu.edu), initials ("New York University" -> nyu),
 * and the u-prefix form ("University of Toronto" -> utoronto.ca).
 */
export function orgMatches(text: string | null | undefined, q: PersonQuery): boolean {
  if (!text) return false;
  if (mentionsCompany(text, q)) return true;
  if (!q.domain) return false;
  const root = q.domain.split('.')[0];
  if (root.length < 3) return false;
  const words = text.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').split(/[^a-z0-9]+/).filter(Boolean);
  if (words.includes(root)) return true;
  // Initials of each comma/semicolon segment ("Dept of CS, New York University" -> "nyu").
  for (const seg of text.split(/[,;]/)) {
    const w = seg.toLowerCase().split(/[^a-z]+/).filter((x) => x && !STOP.has(x));
    if (w.length >= 3 && w.map((x) => x[0]).join('') === root) return true;
  }
  if (root.startsWith('u') && root.length >= 5 && words.includes(root.slice(1)) && words.some((x) => x.startsWith('univ'))) return true;
  return false;
}

/** Plausibly this person's mailbox: local part contains the last name (or exact first/last combos for short last names). */
export function plausibleLocal(local: string, first: string, last: string): boolean {
  const l = slug(local);
  const F = slug(first);
  const L = slug(last);
  if (!l || !L) return false;
  if (L.length >= 4) return l.includes(L);
  if (!F) return false;
  return [F + L, F[0] + L, L + F, L + F[0]].includes(l);
}

function titleCase(s: string): string {
  if (s !== s.toUpperCase()) return s;
  return s
    .toLowerCase()
    .split(' ')
    .map((w, i) => (i > 0 && STOP.has(w) ? w : w.charAt(0).toUpperCase() + w.slice(1)))
    .join(' ');
}

function finder(source: string, out: Finding[]) {
  return (field: Finding['field'], value: unknown, confidence: number, evidence?: string) => {
    if (typeof value !== 'string' || !value.trim()) return;
    const v = value.trim();
    if (out.some((f) => f.field === field && f.value.toLowerCase() === v.toLowerCase())) return;
    out.push({ field, value: v, source, confidence, ...(evidence ? { evidence } : {}) });
  };
}

function orcidUrl(id: string | null | undefined): string | null {
  const m = String(id ?? '').match(/(\d{4}-\d{4}-\d{4}-\d{3}[\dX])/i);
  return m ? `https://orcid.org/${m[1].toUpperCase()}` : null;
}

/** Email found in a record: work email if at the query domain, else personal. */
function addEmail(add: ReturnType<typeof finder>, email: string, q: PersonQuery, workConf: number, personalConf: number, ev: string) {
  const e = email.toLowerCase().trim();
  if (!/^[^@\s]+@[^@\s]+\.[a-z]{2,}$/.test(e)) return;
  if (onDomain(e, q)) add('email', e, workConf, ev);
  else add('personal_email', e, personalConf, ev);
}

// ---------------------------------------------------------------- OpenAlex

/** OpenAlex authors (free; OPENALEX_API_KEY or OPENALEX_MAILTO optional for a larger budget). */
export const openalexProvider: Provider = {
  id: 'openalex',
  kind: 'free',
  description: 'OpenAlex author records: institution, ORCID (OPENALEX_API_KEY / OPENALEX_MAILTO optional)',
  provides: ['company', 'orcid', 'profile'],
  needs: needsNameAndOrg,
  async run(q, ctx) {
    const name = fullName(q);
    const local = openLocal(ctx.env);
    if (local) {
      // Local snapshot slice: same match rule, institutions already carry their homepage.
      for (const a of localAuthors(local, name)) {
        if (!sameName(a.display_name, name)) continue;
        const hit = a.institutions.find((i) => orgMatches(i.display_name, q)) ?? a.institutions.find((i) => urlOnDomain(i.homepage_url, q));
        if (hit) return openalexFindings(a, hit, 'OpenAlex snapshot (local)');
      }
      return [];
    }
    const auth = ctx.env.OPENALEX_API_KEY
      ? `&api_key=${encodeURIComponent(ctx.env.OPENALEX_API_KEY)}`
      : ctx.env.OPENALEX_MAILTO
        ? `&mailto=${encodeURIComponent(ctx.env.OPENALEX_MAILTO)}`
        : '';
    const r = await getJson(ctx.fetch, `https://api.openalex.org/authors?search=${encodeURIComponent(name)}&per_page=10${auth}`, { headers: H });
    const recent = new Date().getFullYear() - 3;
    for (const a of r.data?.results ?? []) {
      const names: string[] = [a.display_name, ...(a.display_name_alternatives ?? [])];
      if (!names.some((n) => sameName(n, name))) continue;
      const insts: any[] = [...(a.last_known_institutions ?? [])];
      for (const af of a.affiliations ?? []) if (Math.max(...(af.years ?? [0])) >= recent) insts.push(af.institution);
      let hit = insts.find((i) => orgMatches(i?.display_name, q));
      if (!hit && q.domain && insts.length) {
        const ids = [...new Set(insts.map((i) => String(i?.id ?? '').split('/').pop()).filter(Boolean))].slice(0, 20);
        const ir = await getJson(
          ctx.fetch,
          `https://api.openalex.org/institutions?filter=id:${ids.join('|')}&select=id,display_name,homepage_url${auth}`,
          { headers: H },
        );
        hit = (ir.data?.results ?? []).find((i: any) => urlOnDomain(i.homepage_url, q));
      }
      if (!hit) continue;
      return openalexFindings(a, hit, 'OpenAlex author');
    }
    return [];
  },
};

function openalexFindings(a: { id: string; orcid?: string | null }, inst: { display_name: string }, label: string): Finding[] {
  const out: Finding[] = [];
  const add = finder('openalex', out);
  const ev = `${label}, institution ${inst.display_name}`;
  add('company', inst.display_name, 0.7, ev);
  add('orcid', orcidUrl(a.orcid), 0.85, ev);
  add('profile', a.id, 0.85, ev);
  return out;
}

// ---------------------------------------------------------------- ORCID

/** ORCID public API v3 (free, no key). */
export const orcidProvider: Provider = {
  id: 'orcid',
  kind: 'free',
  description: 'ORCID public records: employment, role, researcher URLs, public emails',
  provides: ['orcid', 'company', 'title', 'website', 'profile', 'email', 'personal_email'],
  needs: needsNameAndOrg,
  async run(q, ctx) {
    const name = fullName(q);
    const first = q.firstName ?? name.split(/\s+/)[0];
    const last = q.lastName ?? name.split(/\s+/).slice(1).join(' ');
    const esc = (s: string) => `"${s.replace(/["\\]/g, '')}"`;
    let query = `given-names:${esc(first)} AND family-name:${esc(last)}`;
    if (q.company) query += ` AND affiliation-org-name:${esc(q.company)}`;
    const h = { ...H, Accept: 'application/json' };
    const r = await getJson(ctx.fetch, `https://pub.orcid.org/v3.0/expanded-search/?q=${encodeURIComponent(query)}&rows=10`, { headers: h });
    const cands = (r.data?.['expanded-result'] ?? []).filter(
      (x: any) =>
        sameName(`${x['given-names'] ?? ''} ${x['family-names'] ?? ''}`, name) &&
        ((x['institution-name'] ?? []).some((i: string) => orgMatches(i, q)) || (x.email ?? []).some((e: string) => onDomain(e, q))),
    );
    for (const c of cands.slice(0, 3)) {
      const id = c['orcid-id'];
      const rec = (await getJson(ctx.fetch, `https://pub.orcid.org/v3.0/${id}/record`, { headers: h })).data;
      if (!rec) continue;
      const emails: string[] = (rec.person?.emails?.email ?? []).map((e: any) => String(e.email ?? ''));
      const current = (rec['activities-summary']?.employments?.['affiliation-group'] ?? [])
        .flatMap((g: any) => g.summaries ?? [])
        .map((s: any) => s['employment-summary'])
        .filter((s: any) => s && !s['end-date']);
      const job = current.find((s: any) => orgMatches(s.organization?.name, q));
      // Current job at the company, or a public email at the domain. A past job alone is not enough.
      if (!job && !emails.some((e) => onDomain(e, q))) continue;
      const out: Finding[] = [];
      const add = finder('orcid', out);
      const ev = job ? `ORCID ${id}, current employment ${job.organization?.name}` : `ORCID ${id}, public email at ${q.domain}`;
      add('orcid', orcidUrl(id), 0.95, ev);
      if (job) {
        add('company', job.organization?.name, 0.85, ev);
        add('title', job['role-title'], 0.8, ev);
      }
      for (const e of emails) addEmail(add, e, q, 0.9, 0.75, `public email on ORCID ${id}`);
      const urls: string[] = (rec.person?.['researcher-urls']?.['researcher-url'] ?? []).map((u: any) => String(u.url?.value ?? ''));
      for (const [i, u] of urls.entries()) add(i === 0 ? 'website' : 'profile', u, 0.8, `researcher URL on ORCID ${id}`);
      return out;
    }
    return [];
  },
};

// ---------------------------------------------------------------- Semantic Scholar

/** Semantic Scholar author search (free; SEMANTIC_SCHOLAR_API_KEY optional, unauthenticated pool is shared and 429s). */
export const semanticScholarProvider: Provider = {
  id: 'semantic-scholar',
  kind: 'free',
  description: 'Semantic Scholar author profiles: affiliation, homepage (SEMANTIC_SCHOLAR_API_KEY optional)',
  provides: ['company', 'website', 'profile', 'orcid'],
  needs: needsNameAndOrg,
  async run(q, ctx) {
    const name = fullName(q);
    const h: Record<string, string> = { ...H };
    if (ctx.env.SEMANTIC_SCHOLAR_API_KEY) h['x-api-key'] = ctx.env.SEMANTIC_SCHOLAR_API_KEY;
    const r = await getJson(
      ctx.fetch,
      `https://api.semanticscholar.org/graph/v1/author/search?query=${encodeURIComponent(name)}&fields=name,affiliations,homepage,url,externalIds&limit=10`,
      { headers: h },
    );
    for (const a of r.data?.data ?? []) {
      if (!sameName(a.name, name)) continue;
      const aff = (a.affiliations ?? []).find((x: string) => orgMatches(x, q));
      const homeOk = urlOnDomain(a.homepage, q);
      if (!aff && !homeOk) continue;
      const out: Finding[] = [];
      const add = finder('semantic-scholar', out);
      const ev = aff ? `Semantic Scholar affiliation ${aff}` : `Semantic Scholar homepage at ${q.domain}`;
      add('company', aff, 0.6, ev);
      add('website', a.homepage, 0.7, ev);
      add('profile', a.url, 0.8, ev);
      add('orcid', orcidUrl(a.externalIds?.ORCID), 0.8, ev);
      return out;
    }
    return [];
  },
};

// ---------------------------------------------------------------- NSF awards

function usDate(s: string | undefined): number {
  const m = String(s ?? '').match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  return m ? Date.UTC(+m[3], +m[1] - 1, +m[2]) : 0;
}

/** NSF Award Search (free, no key). PI email + awardee institution. */
export const nsfAwardsProvider: Provider = {
  id: 'nsf-awards',
  kind: 'free',
  description: 'NSF awards by PI name: PI email, awardee institution',
  provides: ['email', 'personal_email', 'company', 'title'],
  needs: needsNameAndOrg,
  async run(q, ctx) {
    const name = fullName(q);
    const fields = 'id,title,awardeeName,piFirstName,piLastName,piEmail,startDate,date';
    const r = await getJson(
      ctx.fetch,
      `https://api.nsf.gov/services/v1/awards.json?pdPIName=${encodeURIComponent(`"${name}"`)}&printFields=${fields}&rpp=25`,
      { headers: H },
    );
    const hits = (r.data?.response?.award ?? [])
      .filter((a: any) => sameName(`${a.piFirstName ?? ''} ${a.piLastName ?? ''}`, name))
      .filter((a: any) => orgMatches(a.awardeeName, q) || onDomain(a.piEmail, q))
      .sort((a: any, b: any) => usDate(b.startDate ?? b.date) - usDate(a.startDate ?? a.date));
    const a = hits[0];
    if (!a) return [];
    const out: Finding[] = [];
    const add = finder('nsf-awards', out);
    const ev = `NSF award ${a.id} (${a.startDate ?? a.date ?? '?'}), awardee ${a.awardeeName}`;
    if (a.piEmail) addEmail(add, a.piEmail, q, 0.85, 0.6, ev);
    if (orgMatches(a.awardeeName, q)) add('company', a.awardeeName, 0.7, ev);
    add('title', 'Principal Investigator', 0.4, ev);
    return out;
  },
};

// ---------------------------------------------------------------- NIH RePORTER

/** NIH RePORTER v2 (free, no key). Organisation only: PI emails are not exposed. */
export const nihReporterProvider: Provider = {
  id: 'nih-reporter',
  kind: 'free',
  description: 'NIH RePORTER projects by PI name: organisation',
  provides: ['company'],
  needs: needsNameAndOrg,
  async run(q, ctx) {
    const name = fullName(q);
    const first = q.firstName ?? name.split(/\s+/)[0];
    const last = q.lastName ?? name.split(/\s+/).slice(1).join(' ');
    const body = {
      criteria: { pi_names: [{ first_name: first, last_name: last }] },
      include_fields: ['ProjectNum', 'Organization', 'PrincipalInvestigators', 'FiscalYear'],
      limit: 25,
      sort_field: 'fiscal_year',
      sort_order: 'desc',
    };
    const r = await getJson(ctx.fetch, 'https://api.reporter.nih.gov/v2/projects/search', {
      method: 'POST',
      headers: { ...H, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body),
    });
    const hits = (r.data?.results ?? [])
      .filter((p: any) => (p.principal_investigators ?? []).some((pi: any) => sameName(`${pi.first_name ?? ''} ${pi.last_name ?? ''}`, name)))
      .filter((p: any) => orgMatches(p.organization?.org_name, q))
      .sort((a: any, b: any) => (b.fiscal_year ?? 0) - (a.fiscal_year ?? 0));
    const p = hits[0];
    if (!p) return [];
    return [{
      field: 'company',
      value: titleCase(p.organization.org_name),
      source: 'nih-reporter',
      confidence: 0.65,
      evidence: `NIH project ${p.project_num} (FY${p.fiscal_year})`,
    }];
  },
};

// ---------------------------------------------------------------- Europe PMC

const EMAIL_RE = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi;

/** Europe PMC (free, no key). Author affiliation strings, which often carry the author's email. */
export const europePmcProvider: Provider = {
  id: 'europe-pmc',
  kind: 'free',
  description: 'Europe PMC author affiliations: work email (when printed with the affiliation), institution, ORCID',
  provides: ['email', 'company', 'orcid'],
  needs: needsNameAndOrg,
  async run(q, ctx) {
    const name = fullName(q);
    const first = q.firstName ?? name.split(/\s+/)[0];
    const last = q.lastName ?? name.split(/\s+/).slice(1).join(' ');
    const affs = [q.company, q.domain].filter(Boolean).map((a) => `AFF:"${a!.replace(/"/g, '')}"`);
    const query = `AUTH:"${last.replace(/"/g, '')} ${first[0]}" AND (${affs.join(' OR ')}) sort_date:y`;
    const r = await getJson(
      ctx.fetch,
      `https://www.ebi.ac.uk/europepmc/webservices/rest/search?query=${encodeURIComponent(query)}&resultType=core&format=json&pageSize=25`,
      { headers: H },
    );
    const out: Finding[] = [];
    const add = finder('europe-pmc', out);
    for (const w of r.data?.resultList?.result ?? []) {
      for (const a of w.authorList?.author ?? []) {
        if (!a.firstName || !sameName(`${a.firstName} ${a.lastName ?? ''}`, name)) continue;
        const affStrings: string[] = (a.authorAffiliationDetailsList?.authorAffiliation ?? []).map((x: any) => String(x.affiliation ?? ''));
        const ev = `Europe PMC ${w.source ?? ''}${w.id ?? ''} (${w.firstPublicationDate ?? w.pubYear ?? '?'})`;
        let matched = false;
        for (const s of affStrings) {
          const seg = s.split(/[,;]|\band\b/).map((x) => x.trim()).find((x) => orgMatches(x, q));
          const emails = (s.match(EMAIL_RE) ?? []).map((e) => e.replace(/\.$/, '').toLowerCase());
          const own = emails.filter((e) => onDomain(e, q) && plausibleLocal(e.split('@')[0], first, last));
          if (!seg && own.length === 0) continue;
          matched = true;
          if (seg) add('company', seg, 0.5, ev);
          for (const e of own) add('email', e, 0.8, `${ev}: printed in author affiliation`);
        }
        if (matched && a.authorId?.type === 'ORCID') add('orcid', orcidUrl(a.authorId.value), 0.8, ev);
      }
      if (out.some((f) => f.field === 'email')) break;
    }
    return out;
  },
};

// ---------------------------------------------------------------- OpenReview

/** OpenReview profiles. Search now requires a logged-in token (OPENREVIEW_TOKEN); guests get 403. */
export const openreviewProvider: Provider = {
  id: 'openreview',
  kind: 'free',
  keyEnv: 'OPENREVIEW_TOKEN',
  description: 'OpenReview profiles: current position and institution, confirmed email domains (needs OPENREVIEW_TOKEN)',
  provides: ['title', 'company', 'profile', 'website', 'orcid'],
  needs: needsNameAndOrg,
  async run(q, ctx) {
    const name = fullName(q);
    const r = await getJson(ctx.fetch, `https://api2.openreview.net/profiles/search?fullname=${encodeURIComponent(name)}`, {
      headers: { ...H, Authorization: `Bearer ${ctx.env.OPENREVIEW_TOKEN}` },
    });
    const year = new Date().getFullYear();
    for (const p of r.data?.profiles ?? []) {
      const c = p.content ?? {};
      if (!(c.names ?? []).some((n: any) => sameName(n.fullname, name))) continue;
      const history: any[] = c.history ?? [];
      const current = history.filter((h) => !h.end || Number(h.end) >= year);
      const job = current.find((h) => onDomain(h.institution?.domain, q) || orgMatches(h.institution?.name, q));
      const masked: string[] = [...(c.emails ?? []), ...(c.emailsConfirmed ?? []), c.preferredEmail].filter(Boolean);
      const emailOk = masked.some((e) => onDomain(e, q));
      if (!job && !emailOk) continue;
      const out: Finding[] = [];
      const add = finder('openreview', out);
      const ev = job ? `OpenReview ${p.id}, current: ${job.institution?.name}` : `OpenReview ${p.id}, confirmed email at ${q.domain}`;
      add('profile', `https://openreview.net/profile?id=${encodeURIComponent(p.id)}`, 0.85, ev);
      if (job) {
        add('company', job.institution?.name, 0.75, ev);
        add('title', job.position, 0.75, ev);
      }
      add('website', c.homepage, 0.7, ev);
      add('orcid', orcidUrl(c.orcid), 0.85, ev);
      return out;
    }
    return [];
  },
};

// ---------------------------------------------------------------- INSPIRE-HEP

/** INSPIRE-HEP authors (free, no key). High-energy physics. */
export const inspireHepProvider: Provider = {
  id: 'inspire-hep',
  kind: 'free',
  description: 'INSPIRE-HEP author records: current institution, public emails, ORCID, links',
  provides: ['company', 'email', 'personal_email', 'orcid', 'profile', 'website', 'twitter', 'linkedin'],
  needs: needsNameAndOrg,
  async run(q, ctx) {
    const name = fullName(q);
    const r = await getJson(
      ctx.fetch,
      `https://inspirehep.net/api/authors?q=${encodeURIComponent(name)}&size=10&fields=name,ids,email_addresses,positions,urls,control_number`,
      { headers: H },
    );
    for (const hit of r.data?.hits?.hits ?? []) {
      const m = hit.metadata ?? {};
      if (![m.name?.value, m.name?.preferred_name].some((n) => sameName(n, name))) continue;
      const current = (m.positions ?? []).filter((p: any) => p.current);
      const emails: string[] = (m.email_addresses ?? []).filter((e: any) => !e.hidden).map((e: any) => String(e.value ?? ''));
      let pos = current.find((p: any) => orgMatches(p.institution, q));
      if (!pos && q.domain) {
        for (const p of current.slice(0, 2)) {
          const ref = p.record?.$ref;
          if (!ref || !String(ref).startsWith('https://inspirehep.net/api/institutions/')) continue;
          const inst = (await getJson(ctx.fetch, `${ref}?fields=urls`, { headers: H })).data;
          if ((inst?.metadata?.urls ?? []).some((u: any) => urlOnDomain(u.value, q))) { pos = p; break; }
        }
      }
      const emailOk = emails.some((e) => onDomain(e, q));
      if (!pos && !emailOk) continue;
      const out: Finding[] = [];
      const add = finder('inspire-hep', out);
      const ev = pos ? `INSPIRE author ${m.control_number}, current: ${pos.institution}` : `INSPIRE author ${m.control_number}, email at ${q.domain}`;
      add('profile', `https://inspirehep.net/authors/${m.control_number}`, 0.85, ev);
      if (pos) add('company', pos.institution, 0.7, ev);
      for (const e of emails) addEmail(add, e, q, 0.85, 0.6, ev);
      for (const id of m.ids ?? []) {
        if (id.schema === 'ORCID') add('orcid', orcidUrl(id.value), 0.9, ev);
        else if (id.schema === 'TWITTER') add('twitter', `https://x.com/${id.value}`, 0.8, ev);
        else if (id.schema === 'LINKEDIN') add('linkedin', `https://www.linkedin.com/in/${id.value}`, 0.8, ev);
      }
      for (const u of m.urls ?? []) add('website', u.value, 0.7, ev);
      return out;
    }
    return [];
  },
};

/*
 * Skipped:
 * - dblp: the search API sits behind an Anubis bot challenge (HTTP 202 + HTML) for non-browser clients.
 * - Crossref, Zenodo: author search on works is too noisy to tie to one person.
 */
export const RESEARCH_PROVIDERS: Provider[] = [
  orcidProvider,
  openalexProvider,
  semanticScholarProvider,
  inspireHepProvider,
  nsfAwardsProvider,
  nihReporterProvider,
  europePmcProvider,
  openreviewProvider,
];
