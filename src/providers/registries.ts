import type { Finding, PersonQuery, Provider, ProviderContext } from '../types.ts';
import { fetchKey, getJson, UA } from '../util/http.ts';
import { sameName } from '../util/match.ts';
import { slug, splitName } from '../util/names.ts';

/*
 * Official company registers that list directors and officers.
 * Given a person + company, they confirm the person's role at that company.
 * Privacy: we never output date of birth or home address, even when the register has them.
 */

type Strength = 'exact' | 'partial';

const LEGAL = new Set([
  'inc', 'incorporated', 'llc', 'llp', 'ltd', 'limited', 'plc', 'gmbh', 'ag', 'sa', 'sas', 'sasu', 'sarl', 'se', 'asa', 'as',
  'ab', 'oy', 'nv', 'bv', 'corp', 'corporation', 'co', 'company', 'the',
]);

/** "Stripe Payments UK Ltd." -> "stripe payments uk" */
export function normCompany(s: string): string {
  return s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/\([^)]*\)/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .split(' ')
    .filter((w) => w && !LEGAL.has(w))
    .join(' ');
}

function domainRoot(q: PersonQuery): string | undefined {
  const r = q.domain?.split('.')[0];
  return r && r.length >= 2 ? r : undefined;
}

/** The term we search the register with: the company name, else the domain root ("stripe" from stripe.com). */
function companyTerm(q: PersonQuery): string | undefined {
  return q.company?.trim() || domainRoot(q);
}

/**
 * Does a registered company name match the query's company?
 * exact: same name once legal suffixes are gone (or equal to the domain root, spaces ignored).
 * partial: the registered name starts with the query name as whole words ("stripe payments uk" for "Stripe").
 */
export function companyMatch(registered: string | undefined | null, q: PersonQuery): Strength | null {
  if (!registered) return null;
  const r = normCompany(registered);
  if (!r) return null;
  const wants = [q.company ? normCompany(q.company) : '', domainRoot(q) ?? ''].filter((w) => w.length >= 2);
  for (const w of wants) if (r === w || r.replace(/ /g, '') === w.replace(/ /g, '')) return 'exact';
  for (const w of wants) if (w.length >= 3 && r.startsWith(`${w} `)) return 'partial';
  return null;
}

/**
 * Person match. exact: sameName(). nick: same last name and one first name is a prefix of the other
 * ("Tim" / "Timothy"), only trusted because we are already inside one company's officer list.
 */
export function personMatch(registered: string | undefined | null, q: PersonQuery): 'exact' | 'nick' | null {
  const full = q.name ?? [q.firstName, q.lastName].filter(Boolean).join(' ');
  if (!registered || !full) return null;
  if (sameName(registered, full)) return 'exact';
  const parts = (s: string) => {
    const { first, last } = splitName(s.includes(',') ? s.split(',').reverse().join(' ') : s);
    return { first: slug(first), last: slug(last.split(/\s+/).pop() ?? '') };
  };
  const a = parts(registered);
  const b = parts(full);
  if (!a.last || a.last !== b.last || a.first.length < 3 || b.first.length < 3) return null;
  return a.first.startsWith(b.first) || b.first.startsWith(a.first) ? 'nick' : null;
}

function conf(company: Strength, person: 'exact' | 'nick', top: number): number {
  let c = top;
  if (company === 'partial') c -= 0.15;
  if (person === 'nick') c -= 0.1;
  return Math.round(c * 100) / 100;
}

const needsPersonAndCompany = (q: PersonQuery) => Boolean(q.firstName && q.lastName && (q.company || q.domain));

function cap(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

function roleFindings(
  source: string,
  o: { title: string; company: string; profile?: string; location?: string; evidence: string; confidence: number },
): Finding[] {
  const out: Finding[] = [
    { field: 'title', value: o.title, source, confidence: o.confidence, evidence: o.evidence },
    { field: 'company', value: o.company, source, confidence: o.confidence, evidence: o.evidence },
  ];
  if (o.profile) out.push({ field: 'profile', value: o.profile, source, confidence: o.confidence, evidence: o.evidence });
  if (o.location) out.push({ field: 'location', value: o.location, source, confidence: Math.round(o.confidence * 0.8 * 100) / 100, evidence: `${o.evidence} (country of residence)` });
  return out;
}

// ---------------------------------------------------------------- UK Companies House

const CH_API = 'https://api.company-information.service.gov.uk';
const CH_WEB = 'https://find-and-update.company-information.service.gov.uk';

/** "director" -> "Director", "llp-designated-member" -> "LLP designated member" */
function chRole(r: string): string {
  return cap(r.replace(/-/g, ' ').replace(/\bllp\b/g, 'LLP'));
}

/** UK Companies House (free key, basic auth "key:"; 600 requests / 5 min). */
export const ukCompaniesHouseProvider: Provider = {
  id: 'uk-companies-house',
  kind: 'free',
  description: 'UK Companies House officers (directors, secretaries) of a company',
  provides: ['title', 'company', 'location', 'profile'],
  keyEnv: 'COMPANIES_HOUSE_API_KEY',
  needs: needsPersonAndCompany,
  async run(q, ctx) {
    const term = companyTerm(q);
    const key = ctx.env.COMPANIES_HOUSE_API_KEY;
    if (!term || !key) return [];
    const headers = { 'User-Agent': UA, Authorization: `Basic ${Buffer.from(`${key}:`).toString('base64')}` };
    const s = await getJson(ctx.fetch, `${CH_API}/search/companies?q=${encodeURIComponent(term)}&items_per_page=10`, { headers });
    const companies = ((s.data?.items ?? []) as any[])
      .filter((c) => c.company_status === 'active')
      .map((c) => ({ c, m: companyMatch(c.title, q) }))
      .filter((x): x is { c: any; m: Strength } => x.m !== null)
      .sort((a, b) => (a.m === b.m ? 0 : a.m === 'exact' ? -1 : 1))
      .slice(0, 3);
    const out: Finding[] = [];
    for (const { c, m } of companies) {
      const r = await getJson(ctx.fetch, `${CH_API}/company/${encodeURIComponent(c.company_number)}/officers?items_per_page=100`, { headers });
      for (const o of (r.data?.items ?? []) as any[]) {
        if (o.resigned_on) continue;
        const pm = personMatch(o.name, q);
        if (!pm) continue;
        const role = chRole(String(o.officer_role ?? 'officer'));
        const occ = typeof o.occupation === 'string' && o.occupation.trim() && !/^none$/i.test(o.occupation) ? o.occupation.trim() : '';
        const link = o.links?.officer?.appointments;
        out.push(
          ...roleFindings('uk-companies-house', {
            title: occ ? `${role}, ${occ}` : role,
            company: String(c.title),
            profile: link ? `${CH_WEB}${link}` : `${CH_WEB}/company/${c.company_number}/officers`,
            location: typeof o.country_of_residence === 'string' ? o.country_of_residence : undefined,
            evidence: `Companies House officer of ${c.title} (${c.company_number})`,
            confidence: conf(m, pm, 0.85),
          }),
        );
      }
      if (out.length) break;
    }
    return out;
  },
};

// ---------------------------------------------------------------- France, Recherche d'entreprises

const FR_API = 'https://recherche-entreprises.api.gouv.fr/search';

/** French company register via api.gouv.fr (free, no key, ~7 req/s). Titles are in French ("Président de SAS"). */
export const frRechercheEntreprisesProvider: Provider = {
  id: 'fr-recherche-entreprises',
  kind: 'free',
  description: 'French company register (dirigeants) via recherche-entreprises.api.gouv.fr',
  provides: ['title', 'company', 'profile'],
  needs: needsPersonAndCompany,
  async run(q, ctx) {
    const term = companyTerm(q);
    if (!term) return [];
    const url = `${FR_API}?q=${encodeURIComponent(term)}&nom_personne=${encodeURIComponent(q.lastName!)}&per_page=10`;
    const r = await getJson(ctx.fetch, url, { headers: { 'User-Agent': UA, Accept: 'application/json' } });
    const out: Finding[] = [];
    for (const e of (r.data?.results ?? []) as any[]) {
      if (e.etat_administratif && e.etat_administratif !== 'A') continue;
      const m = companyMatch(e.nom_complet, q) ?? companyMatch(e.nom_raison_sociale, q) ?? companyMatch(e.sigle, q);
      if (!m) continue;
      for (const d of (e.dirigeants ?? []) as any[]) {
        if (d.type_dirigeant !== 'personne physique' || !d.nom || !d.prenoms || !d.qualite) continue;
        const noms = [String(d.nom).replace(/\([^)]*\)/g, '').trim(), ...(String(d.nom).match(/\(([^)]+)\)/)?.slice(1) ?? [])];
        const pm = noms.map((n) => personMatch(`${n}, ${d.prenoms}`, q)).find(Boolean);
        if (!pm) continue;
        out.push(
          ...roleFindings('fr-recherche-entreprises', {
            title: String(d.qualite),
            company: String(e.nom_complet),
            profile: `https://annuaire-entreprises.data.gouv.fr/entreprise/${e.siren}`,
            evidence: `French register: dirigeant of ${e.nom_complet} (SIREN ${e.siren})`,
            confidence: conf(m, pm, 0.85),
          }),
        );
      }
    }
    return out;
  },
};

// ---------------------------------------------------------------- Norway, Brønnøysund register

const NO_API = 'https://data.brreg.no/enhetsregisteret/api';

const NO_ROLES: Record<string, string> = {
  DAGL: 'Chief Executive (daglig leder)',
  LEDE: 'Chair of the Board',
  NEST: 'Deputy Chair of the Board',
  MEDL: 'Board Member',
  VARA: 'Deputy Board Member',
  OBS: 'Board Observer',
  KONT: 'Contact Person',
  INNH: 'Owner (sole proprietor)',
  DTPR: 'Partner',
  DTSO: 'Partner',
  BEST: 'Managing Shipowner',
  FFØR: 'Business Manager',
  KOMP: 'General Partner',
};

function noDomainMatch(site: string | undefined, q: PersonQuery): boolean {
  if (!site || !q.domain) return false;
  return site.toLowerCase().replace(/^[a-z]+:\/\//, '').replace(/^www\./, '').replace(/\/.*$/, '') === q.domain;
}

/** Norwegian Brønnøysund Register Centre (free, no key). */
export const noBrregProvider: Provider = {
  id: 'no-brreg',
  kind: 'free',
  description: 'Norwegian company register (Brønnøysund) roles: CEO, board',
  provides: ['title', 'company', 'profile'],
  needs: needsPersonAndCompany,
  async run(q, ctx) {
    const term = companyTerm(q);
    if (!term) return [];
    const headers = { 'User-Agent': UA, Accept: 'application/json' };
    const s = await getJson(ctx.fetch, `${NO_API}/enheter?navn=${encodeURIComponent(term)}&size=10`, { headers });
    const units = ((s.data?._embedded?.enheter ?? []) as any[])
      .filter((u) => !u.konkurs && !u.underAvvikling && !u.slettedato)
      .map((u) => ({ u, m: noDomainMatch(u.hjemmeside, q) ? ('exact' as Strength) : companyMatch(u.navn, q) }))
      .filter((x): x is { u: any; m: Strength } => x.m !== null)
      .sort((a, b) => (a.m === b.m ? 0 : a.m === 'exact' ? -1 : 1))
      .slice(0, 3);
    const out: Finding[] = [];
    for (const { u, m } of units) {
      const r = await getJson(ctx.fetch, `${NO_API}/enheter/${u.organisasjonsnummer}/roller`, { headers });
      for (const g of (r.data?.rollegrupper ?? []) as any[]) {
        for (const role of (g.roller ?? []) as any[]) {
          const p = role.person;
          if (!p?.navn || p.erDoed || role.avregistrert || role.fratraadt) continue;
          const pm = personMatch(`${p.navn.etternavn}, ${[p.navn.fornavn, p.navn.mellomnavn].filter(Boolean).join(' ')}`, q);
          if (!pm) continue;
          const code = String(role.type?.kode ?? '');
          out.push(
            ...roleFindings('no-brreg', {
              title: NO_ROLES[code] ?? String(role.type?.beskrivelse ?? code),
              company: String(u.navn),
              profile: `https://virksomhet.brreg.no/nb/oppslag/enheter/${u.organisasjonsnummer}`,
              evidence: `Brønnøysund register: ${role.type?.beskrivelse ?? code} of ${u.navn} (${u.organisasjonsnummer})`,
              confidence: conf(m, pm, 0.85),
            }),
          );
        }
      }
      if (out.length) break;
    }
    return out;
  },
};

// ---------------------------------------------------------------- US SEC EDGAR (Form 4 insiders)

const tickerCache = new WeakMap<typeof fetch, Promise<{ cik: number; title: string }[]>>();

function tickers(ctx: ProviderContext, headers: Record<string, string>): Promise<{ cik: number; title: string }[]> {
  let p = tickerCache.get(fetchKey(ctx.fetch));
  if (!p) {
    p = getJson(ctx.fetch, 'https://www.sec.gov/files/company_tickers.json', { headers }, 30000).then((r) => {
      const seen = new Map<number, string>();
      for (const v of Object.values((r.data ?? {}) as Record<string, any>)) if (!seen.has(v.cik_str)) seen.set(v.cik_str, String(v.title));
      return [...seen].map(([cik, title]) => ({ cik, title }));
    });
    p.catch(() => tickerCache.delete(fetchKey(ctx.fetch)));
    tickerCache.set(fetchKey(ctx.fetch), p);
  }
  return p;
}

/** "COOK TIMOTHY D  (CIK 0001214156)" -> { name: "COOK, TIMOTHY D", cik: "0001214156" }. Form 4 names are "LAST FIRST MIDDLE". */
export function edgarOwner(display: string): { name: string; cik: string } | null {
  const m = display.match(/^(.+?)\s+\(CIK (\d+)\)\s*$/);
  if (!m) return null;
  const toks = m[1].trim().split(/\s+/);
  if (toks.length < 2) return null;
  return { name: `${toks[0]}, ${toks.slice(1).join(' ')}`, cik: m[2] };
}

function xmlTag(block: string, tag: string): string | undefined {
  const m = block.match(new RegExp(`<${tag}>\\s*([^<]*?)\\s*</${tag}>`));
  return m?.[1] || undefined;
}

/**
 * SEC EDGAR (free; SEC rejects requests without a contact User-Agent, so SEC_USER_AGENT="Name you@example.com" is required).
 * company -> CIK via company_tickers.json (exact name or domain root only), then the person's latest Form 4 at that issuer
 * in the last two years via full-text search, then officerTitle / isDirector from the Form 4 XML.
 */
export const secEdgarProvider: Provider = {
  id: 'sec-edgar',
  kind: 'free',
  description: 'SEC EDGAR Form 4 insider filings (US public company officers and directors)',
  provides: ['title', 'company', 'profile'],
  keyEnv: 'SEC_USER_AGENT',
  // SEC wants a contact in the User-Agent: SEC_USER_AGENT, or ENRICH_CONTACT if it is an email.
  enabled: (env) => Boolean(env.SEC_USER_AGENT || /@/.test(env.ENRICH_CONTACT ?? '')),
  needs: needsPersonAndCompany,
  async run(q, ctx) {
    const ua = ctx.env.SEC_USER_AGENT || (/@/.test(ctx.env.ENRICH_CONTACT ?? '') ? `openrich ${ctx.env.ENRICH_CONTACT}` : '');
    if (!ua) return [];
    const headers = { 'User-Agent': ua, Accept: 'application/json' };
    const issuers = (await tickers(ctx, headers)).filter((t) => companyMatch(t.title, q) === 'exact').slice(0, 2);
    const since = new Date(Date.now() - 2 * 365 * 864e5).toISOString().slice(0, 10);
    const until = new Date().toISOString().slice(0, 10);
    for (const iss of issuers) {
      const cik10 = String(iss.cik).padStart(10, '0');
      const url =
        `https://efts.sec.gov/LATEST/search-index?q=${encodeURIComponent(`"${q.lastName}"`)}&forms=4&ciks=${cik10}` +
        `&dateRange=custom&startdt=${since}&enddt=${until}`;
      const r = await getJson(ctx.fetch, url, { headers });
      const hits = ((r.data?.hits?.hits ?? []) as any[])
        .map((h) => {
          const owner = ((h._source?.display_names ?? []) as string[])
            .map(edgarOwner)
            .find((o) => o && o.cik !== cik10 && personMatch(o.name, q));
          return owner ? { h, owner } : null;
        })
        .filter((x): x is { h: any; owner: { name: string; cik: string } } => x !== null)
        .sort((a, b) => String(b.h._source.file_date).localeCompare(String(a.h._source.file_date)));
      const best = hits[0];
      if (!best) continue;
      const [adsh, file] = String(best.h._id).split(':');
      if (!adsh || !file) continue;
      const xmlUrl = `https://www.sec.gov/Archives/edgar/data/${iss.cik}/${adsh.replace(/-/g, '')}/${file}`;
      const res = await ctx.fetch(xmlUrl, { headers: { 'User-Agent': ua }, signal: AbortSignal.timeout(15000) });
      if (!res.ok) continue;
      const xml = await res.text();
      const issuerName = xmlTag(xml, 'issuerName') ?? iss.title;
      for (const block of xml.match(/<reportingOwner>[\s\S]*?<\/reportingOwner>/g) ?? []) {
        const ownerName = xmlTag(block, 'rptOwnerName');
        const pm = ownerName ? personMatch(edgarOwner(`${ownerName} (CIK 0)`)?.name ?? ownerName, q) : null;
        if (!pm) continue;
        const isTrue = (t: string) => /^(1|true)$/i.test(xmlTag(block, t) ?? '');
        const title = (isTrue('isOfficer') && xmlTag(block, 'officerTitle')) || (isTrue('isDirector') ? 'Director' : '');
        if (!title) continue; // a 10% owner is not a role at the company
        return roleFindings('sec-edgar', {
          title,
          company: issuerName,
          profile: `https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=${best.owner.cik}&type=4`,
          evidence: `SEC Form 4 filed ${best.h._source.file_date} for ${issuerName}`,
          confidence: conf('exact', pm, 0.9),
        });
      }
    }
    return [];
  },
};

// ---------------------------------------------------------------- UK Parliament

const isParliamentQuery = (q: PersonQuery) =>
  Boolean(q.domain?.endsWith('parliament.uk') || (q.company && /\b(uk parliament|parliament of the united kingdom|house of (commons|lords))\b/i.test(q.company)));

/** UK Parliament Members API (free, no key). Only for queries about Parliament itself. */
export const ukParliamentProvider: Provider = {
  id: 'uk-parliament',
  kind: 'free',
  description: 'UK Parliament members (MPs and Lords)',
  provides: ['title', 'company', 'profile', 'photo'],
  needs: (q) => Boolean(q.firstName && q.lastName && isParliamentQuery(q)),
  async run(q, ctx) {
    const name = `${q.firstName} ${q.lastName}`;
    const r = await getJson(ctx.fetch, `https://members-api.parliament.uk/api/Members/Search?Name=${encodeURIComponent(name)}&take=20`, {
      headers: { 'User-Agent': UA, Accept: 'application/json' },
    });
    const ms = ((r.data?.items ?? []) as any[]).map((i) => i.value).filter((v) => v && sameName(v.nameDisplayAs, name));
    if (ms.length !== 1) return []; // none, or two members with the same name: do not guess
    const m = ms[0];
    const h = m.latestHouseMembership ?? {};
    const ended = h.membershipEndDate && new Date(h.membershipEndDate).getTime() < Date.now();
    const party = m.latestParty?.name ? ` (${m.latestParty.name})` : '';
    const role = h.house === 2 ? 'Member of the House of Lords' : `Member of Parliament for ${h.membershipFrom ?? 'unknown'}`;
    const out = roleFindings('uk-parliament', {
      title: `${ended ? 'Former ' : ''}${role}${party}`,
      company: h.house === 2 ? 'House of Lords' : 'House of Commons',
      profile: `https://members.parliament.uk/member/${m.id}`,
      evidence: `UK Parliament member ${m.id}`,
      confidence: 0.85,
    });
    if (m.thumbnailUrl) out.push({ field: 'photo', value: m.thumbnailUrl, source: 'uk-parliament', confidence: 0.8 });
    return out;
  },
};

export const REGISTRY_PROVIDERS: Provider[] = [
  ukCompaniesHouseProvider,
  frRechercheEntreprisesProvider,
  noBrregProvider,
  secEdgarProvider,
  ukParliamentProvider,
];
