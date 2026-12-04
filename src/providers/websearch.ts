import type { Finding, PersonQuery, Provider, ProviderContext } from '../types.ts';
import { HttpError, QuotaExceeded } from '../util/http.ts';
import { CLAIMED, mentionsCompany, sameName } from '../util/match.ts';
import { McpClient, McpError } from '../mcp/client.ts';

/**
 * AI web-search APIs that find a person's public profile (mostly LinkedIn) and, with the paid tiers,
 * contact fields. They search the web; they are not a people database we copy.
 * - parallel-search: Parallel's hosted MCP web_search, free with no account (rate limited, for personal use)
 * - parallel-entity / parallel-task: Parallel API ($5 free credit/month with a card on file)
 * - exa-people / exa-websets: Exa API ($10 free credit/month, no card)
 */

const company = (q: PersonQuery) => q.company ?? q.domain ?? '';
const needsNameCompany = (q: PersonQuery) => Boolean(q.name && q.lastName && (q.company || q.domain));

/** "Garry Tan - President & CEO - Y Combinator | LinkedIn" -> name + headline parts. */
export function parseLinkedinTitle(title: string): { name: string; headline: string[] } | null {
  const t = title.replace(/\s*\|\s*LinkedIn\s*$/i, '').trim();
  const parts = t.split(/\s+[-–—|]\s+/).map((x) => x.trim()).filter(Boolean);
  if (parts.length === 0) return null;
  return { name: parts[0], headline: parts.slice(1) };
}

/** linkedin.com/in/<slug> profile URL, normalised; null for posts, companies, jobs. */
export function linkedinProfile(url: string): string | null {
  const m = url.match(/^https?:\/\/(?:[a-z]{2,3}\.)?(?:www\.)?linkedin\.com\/in\/([^/?#]+)/i);
  return m ? `https://www.linkedin.com/in/${decodeURIComponent(m[1]).toLowerCase()}` : null;
}

/** "San Francisco, California, United States Contact Info" style line in a LinkedIn page excerpt. */
function locationFrom(text: string): string | null {
  const m = text.match(/(?:^|\n)\s*([A-Z][\w .'-]+(?:, [A-Z][\w .'-]+){1,3})\s+Contact Info/);
  return m ? m[1].trim() : null;
}

/** Findings from one LinkedIn search hit, at the given confidence and evidence. */
function linkedinFindings(q: PersonQuery, li: string, headline: string, text: string, source: string, conf: number, evidence: string): Finding[] {
  const out: Finding[] = [{ field: 'linkedin', value: li, source, confidence: conf, evidence }];
  if (headline) out.push({ field: 'title', value: headline, source, confidence: conf - 0.15, evidence: 'LinkedIn headline' });
  const loc = locationFrom(text);
  if (loc) out.push({ field: 'location', value: loc, source, confidence: conf - 0.1 });
  return out;
}

/** One LinkedIn search hit, when the name on it is the person's and the company is on it too (claimed). */
export function fromLinkedinHit(q: PersonQuery, url: string, title: string, text: string, source: string, base: number): Finding[] {
  const li = linkedinProfile(url);
  const parsed = parseLinkedinTitle(title);
  if (!li || !parsed || !sameName(parsed.name, q.name)) return [];
  if (!mentionsCompany(`${title}\n${text}`, q)) return [];
  return linkedinFindings(q, li, parsed.headline.join(' - '), text, source, Math.min(base, CLAIMED), 'name + company on profile');
}

/** Name-only matches are weaker still: kept only when the results hold exactly one profile with that name. */
export const NAME_ONLY_UNIQUE = 0.5;

/**
 * Pick the person's LinkedIn profile from search hits (the query already named the company).
 * 1. a hit with the name and the company on it: claimed (0.7)
 * 2. else, if exactly one distinct profile carries the name: name only, unique (0.5)
 * 3. else (no match, or two namesakes): nothing
 */
export function pickLinkedin(q: PersonQuery, hits: { url: string; title: string; text: string }[], source: string, base: number): Finding[] {
  const named = new Map<string, { title: string; text: string; headline: string }>();
  for (const h of hits) {
    const got = fromLinkedinHit(q, h.url, h.title, h.text, source, base);
    if (got.length) return got;
    const li = linkedinProfile(h.url);
    const parsed = parseLinkedinTitle(h.title);
    if (li && parsed && sameName(parsed.name, q.name) && !named.has(li)) named.set(li, { ...h, headline: parsed.headline.join(' - ') });
  }
  if (named.size !== 1) return [];
  const [[li, h]] = [...named];
  return linkedinFindings(q, li, h.headline, h.text, source, NAME_ONLY_UNIQUE, 'name only, the one profile with that name in the results');
}

// ---------------------------------------------------------------- Parallel

const PARALLEL_MCP = 'https://mcp.parallel.ai/mcp';
const PARALLEL_API = 'https://api.parallel.ai';

/** Parallel errors: 402 no credit, 429 rate limit -> stop for the period. */
async function parallelJson(ctx: ProviderContext, path: string, init: RequestInit & { timeoutMs?: number } = {}): Promise<any> {
  const res = await ctx.fetch(`${PARALLEL_API}${path}`, {
    ...init,
    headers: { 'x-api-key': ctx.env.PARALLEL_API_KEY!, 'content-type': 'application/json', ...(init.headers ?? {}) },
    signal: init.signal ?? AbortSignal.timeout(init.timeoutMs ?? 30000),
  });
  if (res.status === 402 || res.status === 429) throw new QuotaExceeded(`parallel HTTP ${res.status}`);
  const text = await res.text();
  if (!res.ok) throw new HttpError(res.status, text, res.url);
  return text ? JSON.parse(text) : null;
}

export const parallelSearchProvider: Provider = {
  id: 'parallel-search',
  kind: 'free',
  description: "Parallel web search via its hosted MCP (free, no account; uses PARALLEL_API_KEY if set). Finds the LinkedIn profile. PARALLEL_KEYLESS=off disables keyless use",
  provides: ['linkedin', 'title', 'location'],
  enabled: (env) => Boolean(env.PARALLEL_API_KEY) || env.PARALLEL_KEYLESS !== 'off',
  needs: needsNameCompany,
  async run(q, ctx) {
    const mcp = new McpClient(PARALLEL_MCP, ctx.env.PARALLEL_API_KEY ?? '', ctx.fetch);
    let r;
    try {
      r = await mcp.callTool('web_search', {
        objective: `Find the LinkedIn profile and current job title of ${q.name}, who works at ${company(q)}`,
        search_queries: [`${q.name} ${q.company ?? q.domain} LinkedIn`, `${q.name} ${q.domain ?? q.company}`],
      });
    } catch (e) {
      if (e instanceof McpError && e.status === 429) throw new QuotaExceeded('parallel keyless MCP rate limited');
      throw e;
    }
    if (r.isError) throw new Error(`parallel web_search: ${r.text.slice(0, 200)}`);
    const results: any[] = r.data?.results ?? [];
    return pickLinkedin(q, results.map((it) => ({ url: String(it.url ?? ''), title: String(it.title ?? ''), text: (it.excerpts ?? []).join('\n') })), 'parallel-search', 0.8);
  },
};

export const parallelEntityProvider: Provider = {
  id: 'parallel-entity',
  kind: 'free-tier',
  description: 'Parallel Entity Search, people ($0.005/lookup from $5 free credit/month, card on file; 1-3 s)',
  provides: ['linkedin', 'title', 'bio'],
  keyEnv: 'PARALLEL_API_KEY',
  quota: { limit: 1000, period: 'month' },
  needs: needsNameCompany,
  async run(q, ctx) {
    const d = await parallelJson(ctx, '/v1beta/findall/entity-search', {
      method: 'POST',
      body: JSON.stringify({ entity_type: 'people', objective: `${q.name}, who works at ${company(q)}`, match_limit: 5 }),
    });
    for (const e of d?.entities ?? []) {
      if (!sameName(e.name, q.name)) continue;
      const desc = String(e.description ?? '');
      const atCompany = mentionsCompany(desc, q);
      if (!atCompany) continue;
      const out: Finding[] = [];
      const li = linkedinProfile(String(e.url ?? ''));
      if (li) out.push({ field: 'linkedin', value: li, source: 'parallel-entity', confidence: 0.8 });
      else if (e.url) out.push({ field: 'profile', value: String(e.url), source: 'parallel-entity', confidence: 0.7 });
      if (desc) out.push({ field: 'bio', value: desc.slice(0, 300), source: 'parallel-entity', confidence: 0.6 });
      return out;
    }
    return [];
  },
};

/** Task API basis confidence -> our confidence, per field. AI-found emails stay below 0.8 so a verifier can confirm them. */
const TASK_CONF: Record<string, Record<string, number>> = {
  high: { email: 0.7, other: 0.85 },
  medium: { email: 0.45, other: 0.65 },
  low: { email: 0, other: 0.35 },
};

export const parallelTaskProvider: Provider = {
  id: 'parallel-task',
  kind: 'free-tier',
  description: 'Parallel Task API, base processor: web research for email, LinkedIn, title, location ($0.01/run from $5 free credit/month; ~1 min)',
  provides: ['email', 'linkedin', 'title', 'company', 'location'],
  keyEnv: 'PARALLEL_API_KEY',
  quota: { limit: 500, period: 'month' },
  needs: (q) => needsNameCompany(q) && !q.email,
  async run(q, ctx) {
    const schema = {
      type: 'object',
      properties: {
        work_email: { type: 'string', description: `Work email address of the person at ${company(q)}, only if published on the web; empty if not found` },
        linkedin_url: { type: 'string', description: 'URL of the personal LinkedIn profile (linkedin.com/in/...); empty if not found' },
        job_title: { type: 'string', description: 'Current job title at the company' },
        company: { type: 'string', description: 'Current employer name' },
        location: { type: 'string', description: 'City and country where the person is based' },
      },
      required: ['work_email', 'linkedin_url', 'job_title', 'company', 'location'],
      additionalProperties: false,
    };
    const run = await parallelJson(ctx, '/v1/tasks/runs', {
      method: 'POST',
      body: JSON.stringify({
        processor: 'base',
        input: { full_name: q.name, company: q.company ?? '', company_domain: q.domain ?? '' },
        task_spec: { output_schema: { type: 'json', json_schema: schema } },
      }),
    });
    const id = run?.run_id;
    if (!id) return [];
    let res: any = null;
    for (let i = 0; i < 4 && !res; i++) {
      const r = await ctx.fetch(`${PARALLEL_API}/v1/tasks/runs/${id}/result?timeout=60`, {
        headers: { 'x-api-key': ctx.env.PARALLEL_API_KEY! },
        signal: AbortSignal.timeout(70000),
      });
      if (r.status === 408) continue; // still running
      if (r.status === 404) return []; // run failed (not billed)
      if (r.status === 402 || r.status === 429) throw new QuotaExceeded(`parallel HTTP ${r.status}`);
      if (!r.ok) throw new HttpError(r.status, await r.text(), r.url);
      res = await r.json();
    }
    if (!res) { ctx.log('parallel-task: gave up waiting for result'); return []; }
    return taskFindings(q, res.output);
  },
};

export function taskFindings(q: PersonQuery, output: any): Finding[] {
  const c = output?.content ?? {};
  const basis = new Map<string, string>((output?.basis ?? []).map((b: any) => [b.field, String(b.confidence ?? 'medium')]));
  const conf = (field: string, kind: 'email' | 'other') => TASK_CONF[basis.get(field) ?? 'medium']?.[kind] ?? 0.4;
  const out: Finding[] = [];
  const add = (field: Finding['field'], key: string, v: unknown, kind: 'email' | 'other' = 'other') => {
    const x = typeof v === 'string' ? v.trim() : '';
    const c2 = conf(key, kind);
    if (x && c2 > 0) out.push({ field, value: x, source: 'parallel-task', confidence: c2, evidence: `basis ${basis.get(key) ?? 'n/a'}` });
  };
  const em = String(c.work_email ?? '').toLowerCase();
  if (/^[^@\s]+@[^@\s]+\.[a-z]{2,}$/.test(em)) {
    if (!q.domain || em.endsWith(`@${q.domain}`)) add('email', 'work_email', em, 'email');
  }
  const li = linkedinProfile(String(c.linkedin_url ?? ''));
  if (li) add('linkedin', 'linkedin_url', li);
  add('title', 'job_title', c.job_title);
  add('company', 'company', c.company);
  add('location', 'location', c.location);
  return out;
}

// ---------------------------------------------------------------- Exa

const EXA = 'https://api.exa.ai';

async function exaJson(ctx: ProviderContext, path: string, init: RequestInit = {}, timeoutMs = 20000): Promise<any> {
  const res = await ctx.fetch(`${EXA}${path}`, {
    ...init,
    headers: { 'x-api-key': ctx.env.EXA_API_KEY!, 'content-type': 'application/json', ...(init.headers ?? {}) },
    signal: init.signal ?? AbortSignal.timeout(timeoutMs),
  });
  if (res.status === 402 || res.status === 429) throw new QuotaExceeded(`exa HTTP ${res.status}`);
  const text = await res.text();
  if (!res.ok) throw new HttpError(res.status, text, res.url);
  return text ? JSON.parse(text) : null;
}

export const exaPeopleProvider: Provider = {
  id: 'exa-people',
  kind: 'free-tier',
  description: 'Exa people search, lite ($0.004/search from $10 free credit/month, no card): LinkedIn profile, title, location',
  provides: ['linkedin', 'title', 'location', 'photo'],
  keyEnv: 'EXA_API_KEY',
  quota: { limit: 2000, period: 'month' },
  needs: needsNameCompany,
  async run(q, ctx) {
    const d = await exaJson(ctx, '/search', {
      method: 'POST',
      body: JSON.stringify({ query: `${q.name} ${company(q)}`, category: 'people', type: 'lite', numResults: 5, contents: { text: { maxCharacters: 1500 } } }),
    });
    const results: any[] = d?.results ?? [];
    const got = pickLinkedin(q, results.map((r) => {
      const person = (r.entities ?? []).find((e: any) => e?.type === 'person')?.properties ?? null;
      return { url: String(r.url ?? ''), title: String(r.title ?? ''), text: [r.text, person && JSON.stringify(person)].filter(Boolean).join('\n') };
    }), 'exa-people', 0.85);
    const li = got.find((f) => f.field === 'linkedin')?.value;
    const image = results.find((r) => li && linkedinProfile(String(r.url ?? '')) === li)?.image;
    if (image) got.push({ field: 'photo', value: String(image), source: 'exa-people', confidence: 0.6 });
    return got;
  },
};

export const exaWebsetsProvider: Provider = {
  id: 'exa-websets',
  kind: 'free-tier',
  description: 'Exa Websets: find the person + email enrichment (~$0.03-0.05 per hit incl. $0.02/email, from $10 free credit/month; async ~1 min)',
  provides: ['email', 'linkedin', 'title', 'location'],
  keyEnv: 'EXA_API_KEY',
  quota: { limit: 150, period: 'month' },
  chargesOnMiss: true,
  needs: (q) => needsNameCompany(q) && !q.email,
  async run(q, ctx) {
    const ws = await exaJson(ctx, '/websets/v0/websets', {
      method: 'POST',
      body: JSON.stringify({
        search: {
          query: `${q.name} at ${company(q)}`,
          count: 1,
          entity: { type: 'person' },
          criteria: [{ description: `The person is ${q.name} and currently works at ${company(q)}` }],
        },
        enrichments: [{ description: `Work email address of this person at ${company(q)}`, format: 'email' }],
      }),
    });
    const id = ws?.id;
    if (!id) return [];
    try {
      for (let i = 0; i < 30; i++) {
        await new Promise((r) => setTimeout(r, i < 5 ? 2000 : 4000));
        const w = await exaJson(ctx, `/websets/v0/websets/${id}?expand=items`);
        const items: any[] = w?.items ?? [];
        const pending = items.some((it) => (it.enrichments ?? []).some((e: any) => e.status === 'pending'));
        if (w?.status !== 'idle' || pending) continue;
        for (const it of items) {
          const p = it.properties?.person ?? {};
          if (!sameName(p.name, q.name)) continue;
          const out: Finding[] = [];
          const li = linkedinProfile(String(it.properties?.url ?? ''));
          if (li) out.push({ field: 'linkedin', value: li, source: 'exa-websets', confidence: 0.8 });
          if (p.position) out.push({ field: 'title', value: String(p.position), source: 'exa-websets', confidence: 0.7 });
          if (p.location) out.push({ field: 'location', value: String(p.location), source: 'exa-websets', confidence: 0.65 });
          for (const e of it.enrichments ?? []) {
            for (const v of e.result ?? []) {
              const em = String(v).toLowerCase().trim();
              if (!/^[^@\s]+@[^@\s]+$/.test(em)) continue;
              const atDomain = !q.domain || em.endsWith(`@${q.domain}`);
              out.push({ field: atDomain ? 'email' : 'personal_email', value: em, source: 'exa-websets', confidence: atDomain ? 0.75 : 0.5, evidence: 'Exa contact enrichment' });
            }
          }
          return out;
        }
        return [];
      }
      ctx.log('exa-websets: gave up waiting');
      return [];
    } finally {
      // Do not leave one-person websets piling up in the account.
      await ctx.fetch(`${EXA}/websets/v0/websets/${id}`, { method: 'DELETE', headers: { 'x-api-key': ctx.env.EXA_API_KEY! }, signal: AbortSignal.timeout(10000) }).catch(() => {});
    }
  },
};

export const WEBSEARCH_FREE: Provider[] = [parallelSearchProvider];
/** In waterfall order: cheap and fast profile finders first, slower email research last. */
export const WEBSEARCH_FREE_TIER: Provider[] = [exaPeopleProvider, parallelEntityProvider, parallelTaskProvider, exaWebsetsProvider];
