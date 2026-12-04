import type { Finding, PersonQuery, Provider, ProviderContext } from '../types.ts';
import { fetchKey, getJson, UA } from '../util/http.ts';
import { mentionsCompany, sameName } from '../util/match.ts';

/**
 * Knowledge-base sources: Wikidata, Wikipedia, Google Knowledge Graph.
 * They only know notable people, but what they know is curated. The hard part is the
 * namesake problem, so every finding needs sameName() plus a company link (or, for
 * Wikidata/Wikipedia with no company in the query, a single unambiguous human).
 */

const WD = 'https://www.wikidata.org/w/api.php';
const H = { 'User-Agent': UA };
const CONF_COMPANY = 0.85;
const CONF_NAME_ONLY = 0.6;
/** At most this many name-matching humans get the per-candidate reverse lookup. */
const MAX_CANDIDATES = 4;

const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);
const hasCompany = (q: PersonQuery) => Boolean(q.company || q.domain);
const fullName = (q: PersonQuery) => q.name ?? [q.firstName, q.lastName].filter(Boolean).join(' ');

// ---- Wikidata entity helpers ----

type Claim = { mainsnak?: { datavalue?: { value?: any } }; rank?: string; qualifiers?: Record<string, { datavalue?: { value?: any } }[]> };
type Entity = {
  id: string;
  labels?: Record<string, { value: string }>;
  aliases?: Record<string, { value: string }[]>;
  descriptions?: Record<string, { value: string }>;
  claims?: Record<string, Claim[]>;
  sitelinks?: Record<string, { title: string }>;
};

/** Non-deprecated claims of a property, preferred rank first. */
function claims(e: Entity, p: string): Claim[] {
  const cs = (e.claims?.[p] ?? []).filter((c) => c.rank !== 'deprecated');
  return [...cs.filter((c) => c.rank === 'preferred'), ...cs.filter((c) => c.rank !== 'preferred')];
}
const val = (c: Claim) => c.mainsnak?.datavalue?.value;
const itemId = (v: any): string | null => (v && typeof v === 'object' && typeof v.id === 'string' ? v.id : null);
/** A claim with an end time (P582) is a past role. */
const isCurrent = (c: Claim) => !c.qualifiers?.P582?.length;
const label = (e: Entity | undefined) => e?.labels?.en?.value;

function names(e: Entity): string[] {
  return [label(e), ...(e.aliases?.en ?? []).map((a) => a.value)].filter((x): x is string => Boolean(x));
}

async function getEntities(ctx: ProviderContext, ids: string[], props: string): Promise<Record<string, Entity>> {
  const out: Record<string, Entity> = {};
  // wbgetentities takes at most 50 ids per call.
  for (let i = 0; i < ids.length; i += 50) {
    const p = new URLSearchParams({ action: 'wbgetentities', ids: ids.slice(i, i + 50).join('|'), props, languages: 'en', sitefilter: 'enwiki', format: 'json' });
    const r = await getJson(ctx.fetch, `${WD}?${p}`, { headers: H });
    Object.assign(out, r.data?.entities ?? {});
  }
  return out;
}

/** Items that name this person as founder (P112), CEO (P169) or chair (P488). Wikidata often stores the link only on the company side. */
async function ledOrgs(ctx: ProviderContext, qid: string): Promise<string[]> {
  const p = new URLSearchParams({
    action: 'query',
    list: 'search',
    srsearch: `haswbstatement:P112=${qid}|P169=${qid}|P488=${qid}`,
    srlimit: '20',
    srprop: '',
    format: 'json',
  });
  const r = await getJson(ctx.fetch, `${WD}?${p}`, { headers: H });
  return (r.data?.query?.search ?? []).map((s: any) => String(s.title)).filter((t: string) => /^Q\d+$/.test(t));
}

export interface WikidataCandidate {
  entity: Entity;
  /** Item labels, keyed by QID, for everything this entity points at (plus orgs it leads). */
  labels: Record<string, string>;
  /** Orgs that name this person as founder/CEO/chair. */
  led: string[];
  /** Human-readable reasons this person is linked to the query's company; empty = no link. */
  companyHits: string[];
}

/** Humans on Wikidata whose name matches the query, with their company evidence. */
async function wikidataCandidates(q: PersonQuery, ctx: ProviderContext): Promise<WikidataCandidate[]> {
  const name = fullName(q);
  const sp = new URLSearchParams({ action: 'wbsearchentities', search: name, language: 'en', type: 'item', limit: '10', format: 'json' });
  const s = await getJson(ctx.fetch, `${WD}?${sp}`, { headers: H });
  const hits: string[] = (s.data?.search ?? [])
    .filter((h: any) => [h.label, h.match?.text, ...(h.aliases ?? [])].some((n) => sameName(n, name)))
    .map((h: any) => String(h.id));
  if (!hits.length) return [];

  const ents = await getEntities(ctx, hits, 'labels|aliases|descriptions|claims|sitelinks');
  const humans = Object.values(ents)
    .filter((e) => claims(e, 'P31').some((c) => itemId(val(c)) === 'Q5'))
    .filter((e) => names(e).some((n) => sameName(n, name)))
    .slice(0, MAX_CANDIDATES);
  if (!humans.length) return [];

  // Reverse links only matter when we have a company to check them against.
  const led = new Map<string, string[]>();
  if (hasCompany(q)) for (const h of humans) led.set(h.id, await ledOrgs(ctx, h.id));

  // One label call for every item we might print or match on.
  const refs = new Set<string>();
  for (const h of humans) {
    for (const p of ['P108', 'P39', 'P106', 'P463']) {
      for (const c of claims(h, p)) {
        const id = itemId(val(c));
        if (id) refs.add(id);
        for (const qs of Object.values(c.qualifiers ?? {})) for (const x of qs) { const qid = itemId(x.datavalue?.value); if (qid) refs.add(qid); }
      }
    }
    for (const o of led.get(h.id) ?? []) refs.add(o);
  }
  const labelEnts = refs.size ? await getEntities(ctx, [...refs], 'labels') : {};
  const labels: Record<string, string> = {};
  for (const [id, e] of Object.entries(labelEnts)) { const l = label(e); if (l) labels[id] = l; }

  return humans.map((e) => {
    const hits: string[] = [];
    const check = (why: string, text: string | undefined) => { if (text && mentionsCompany(text, q)) hits.push(`${why}: ${text}`); };
    for (const p of ['P108', 'P39', 'P463'] as const) {
      const why = p === 'P108' ? 'employer' : p === 'P39' ? 'position' : 'member of';
      for (const c of claims(e, p)) {
        check(why, labels[itemId(val(c)) ?? '']);
        // Qualifiers such as "of" (P642) or "employer" (P108) on a position statement.
        for (const qs of Object.values(c.qualifiers ?? {})) for (const x of qs) check(why, labels[itemId(x.datavalue?.value) ?? '']);
      }
    }
    for (const o of led.get(e.id) ?? []) check('founder/leader of', labels[o]);
    check('description', e.descriptions?.en?.value);
    for (const c of claims(e, 'P856')) check('website', str(val(c)) ?? undefined);
    return { entity: e, labels, led: led.get(e.id) ?? [], companyHits: [...new Set(hits)] };
  });
}

/**
 * The one candidate we are willing to call "this person", or null.
 * With a company: exactly one candidate linked to it. Without: exactly one human by that name.
 */
function pick(q: PersonQuery, cands: WikidataCandidate[]): { cand: WikidataCandidate; conf: number } | null {
  if (hasCompany(q)) {
    const linked = cands.filter((c) => c.companyHits.length);
    return linked.length === 1 ? { cand: linked[0], conf: CONF_COMPANY } : null;
  }
  return cands.length === 1 ? { cand: cands[0], conf: CONF_NAME_ONLY } : null;
}

/**
 * The Wikidata and Wikipedia providers both need the same lookup (3-4 requests). Share it
 * for a short while so running both costs one lookup. Keyed per fetch so tests stay isolated.
 */
const shared = new WeakMap<typeof fetch, Map<string, { at: number; p: Promise<WikidataCandidate[]> }>>();
const SHARE_MS = 60_000;

export function lookupWikidata(q: PersonQuery, ctx: ProviderContext): Promise<WikidataCandidate[]> {
  let m = shared.get(fetchKey(ctx.fetch));
  if (!m) { m = new Map(); shared.set(fetchKey(ctx.fetch), m); }
  const key = JSON.stringify([fullName(q), q.company ?? '', q.domain ?? '']);
  const now = Date.now();
  for (const [k, v] of m) if (now - v.at > SHARE_MS) m.delete(k);
  const hit = m.get(key);
  if (hit) return hit.p;
  const p = wikidataCandidates(q, ctx);
  m.set(key, { at: now, p });
  p.catch(() => m.delete(key));
  return p;
}

const commonsFile = (f: string) => `https://commons.wikimedia.org/wiki/Special:FilePath/${encodeURIComponent(f.replace(/ /g, '_'))}`;

export const wikidataProvider: Provider = {
  id: 'wikidata',
  kind: 'free',
  description: 'Wikidata (notable people: employer, position, social handles, ORCID, photo)',
  provides: ['company', 'title', 'github', 'twitter', 'linkedin', 'website', 'orcid', 'photo', 'profile', 'bio'],
  // Runs on a name alone too, but then only trusts a single unambiguous human (lower confidence).
  needs: (q) => Boolean(q.firstName && q.lastName),
  async run(q, ctx) {
    const chosen = pick(q, await lookupWikidata(q, ctx));
    if (!chosen) return [];
    const { cand, conf } = chosen;
    const e = cand.entity;
    const evidence = cand.companyHits.length ? cand.companyHits.join('; ') : 'only human with this name on Wikidata';
    const out: Finding[] = [];
    const add = (field: Finding['field'], v: unknown, c = conf) => {
      const x = str(v);
      if (x && !out.some((f) => f.field === field && f.value === x)) out.push({ field, value: x, source: 'wikidata', confidence: c, evidence });
    };
    const lab = (c: Claim) => cand.labels[itemId(val(c)) ?? ''];

    add('profile', `https://www.wikidata.org/wiki/${e.id}`);
    // Company: current employers first, then an org they found/lead that matches the query.
    for (const c of claims(e, 'P108').filter(isCurrent)) add('company', lab(c));
    for (const o of cand.led) if (mentionsCompany(cand.labels[o], q)) add('company', cand.labels[o]);
    // Title: a current held position beats an occupation ("entrepreneur" is a weak title).
    const pos = claims(e, 'P39').filter(isCurrent).map(lab).find(Boolean);
    if (pos) add('title', pos);
    else add('title', claims(e, 'P106').map(lab).find(Boolean), conf * 0.6);
    for (const c of claims(e, 'P2037').slice(0, 1)) add('github', str(val(c)) && `https://github.com/${val(c)}`);
    for (const c of claims(e, 'P2002').slice(0, 1)) add('twitter', str(val(c)) && `https://x.com/${val(c)}`);
    for (const c of claims(e, 'P6634').slice(0, 1)) add('linkedin', str(val(c)) && `https://www.linkedin.com/in/${val(c)}`);
    for (const c of claims(e, 'P856').slice(0, 1)) add('website', val(c));
    for (const c of claims(e, 'P496').slice(0, 1)) add('orcid', str(val(c)) && `https://orcid.org/${val(c)}`);
    for (const c of claims(e, 'P18').slice(0, 1)) add('photo', str(val(c)) && commonsFile(val(c)), conf * 0.9);
    add('bio', e.descriptions?.en?.value, conf * 0.8);
    return out;
  },
};

// ---- Wikipedia ----

async function summary(ctx: ProviderContext, title: string): Promise<any> {
  const r = await getJson(ctx.fetch, `https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(title.replace(/ /g, '_'))}`, { headers: H });
  return r.data?.type === 'standard' ? r.data : null;
}

const ABBR = /\b(?:[A-Z]|Jr|Sr|Dr|Mr|Mrs|Ms|Prof|St|Inc|Ltd|Corp|Co|vs|etc|No)\.$/;

/** First sentence. A stop only counts when a capital follows and it does not end an initial or abbreviation ("Jane Q. Doe Jr. is"). */
export function firstSentence(s: string): string {
  const re = /[.!?](?=\s+[A-Z(])/g;
  for (let m = re.exec(s); m; m = re.exec(s)) {
    const head = s.slice(0, m.index + 1);
    if (!ABBR.test(head)) return head.trim();
  }
  return s.trim();
}

export const wikipediaProvider: Provider = {
  id: 'wikipedia',
  kind: 'free',
  description: 'English Wikipedia summary of the matched Wikidata person (bio, photo, article URL)',
  provides: ['bio', 'photo', 'profile'],
  needs: (q) => Boolean(q.firstName && q.lastName && hasCompany(q)),
  async run(q, ctx) {
    const cands = (await lookupWikidata(q, ctx)).filter((c) => c.entity.sitelinks?.enwiki?.title);
    let chosen = pick(q, cands);
    let evidence = chosen?.cand.companyHits.join('; ') ?? '';
    let page: any = chosen ? await summary(ctx, chosen.cand.entity.sitelinks!.enwiki.title) : null;

    // No Wikidata link to the company: the article text may still name it. Accept only one such article.
    if (!page && hasCompany(q) && cands.length && cands.length <= 3) {
      const linked: { cand: WikidataCandidate; s: any }[] = [];
      for (const c of cands) {
        const s = await summary(ctx, c.entity.sitelinks!.enwiki.title);
        if (s && mentionsCompany(s.extract, q)) linked.push({ cand: c, s });
      }
      if (linked.length === 1) { page = linked[0].s; chosen = { cand: linked[0].cand, conf: CONF_COMPANY }; evidence = 'article mentions the company'; }
    }
    // Titles may carry a disambiguator: "John Smith (businessman)".
    if (!page || !chosen || !sameName(String(page.title).replace(/\s*\(.*\)\s*$/, ''), fullName(q))) return [];
    const conf = chosen.conf;
    const out: Finding[] = [];
    const add = (field: Finding['field'], v: unknown, c = conf) => { const x = str(v); if (x) out.push({ field, value: x, source: 'wikipedia', confidence: c, evidence }); };
    add('profile', page.content_urls?.desktop?.page);
    add('bio', page.extract && firstSentence(page.extract));
    // Strip Wikimedia's tracking query string from image URLs.
    add('photo', (page.originalimage?.source ?? page.thumbnail?.source)?.replace(/\?utm_.*$/, ''), conf * 0.9);
    return out;
  },
};

// ---- Google Knowledge Graph ----

/**
 * Google Knowledge Graph Search API. Free: 100,000 read calls/day per project (needs an API key
 * from a Google Cloud project with the API enabled). Returns name + short description + a
 * Wikipedia-derived detailedDescription; no employer field, so the company must appear in the text.
 */
export const googleKgProvider: Provider = {
  id: 'google-kg',
  kind: 'free-tier',
  description: 'Google Knowledge Graph Search (free: 100,000 calls/day)',
  provides: ['bio', 'website', 'profile'],
  keyEnv: 'GOOGLE_KG_API_KEY',
  quota: { limit: 100_000, period: 'day' },
  needs: (q) => Boolean(q.firstName && q.lastName && hasCompany(q)),
  async run(q, ctx) {
    const name = fullName(q);
    const p = new URLSearchParams({ query: name, types: 'Person', limit: '10', languages: 'en', key: ctx.env.GOOGLE_KG_API_KEY! });
    const r = await getJson(ctx.fetch, `https://kgsearch.googleapis.com/v1/entities:search?${p}`, { headers: H });
    const matches = (r.data?.itemListElement ?? [])
      .map((x: any) => x.result)
      .filter((x: any) => x && sameName(x.name, name))
      .filter((x: any) => mentionsCompany(x.description, q) || mentionsCompany(x.detailedDescription?.articleBody, q));
    // Two people by this name both tied to the company: cannot tell which, say nothing.
    if (matches.length !== 1) return [];
    const x = matches[0];
    const evidence = `knowledge graph ${x['@id'] ?? ''}: ${x.description ?? ''}`.trim();
    const out: Finding[] = [];
    const add = (field: Finding['field'], v: unknown, c = 0.8) => { const s = str(v); if (s) out.push({ field, value: s, source: 'google-kg', confidence: c, evidence }); };
    add('bio', x.detailedDescription?.articleBody ? firstSentence(x.detailedDescription.articleBody) : x.description, 0.7);
    add('website', x.url);
    add('profile', x.detailedDescription?.url);
    return out;
  },
};

export const KNOWLEDGE_PROVIDERS: Provider[] = [wikidataProvider, wikipediaProvider, googleKgProvider];
