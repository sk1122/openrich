import type { Finding, Provider } from '../types.ts';
import { getJson, HttpError, QuotaExceeded } from '../util/http.ts';
import { McpClient, McpError } from '../mcp/client.ts';

/**
 * Free-tier APIs. Each uses the user's OWN key on the provider's free plan.
 * One account per user; never rotate keys across accounts (that breaks every provider's terms).
 * Quotas below are the free-plan numbers from research/people-sources.md (Dec 2026); the router
 * also stops a provider for the period as soon as it answers 402/429.
 */

const s = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);

export const hunterProvider: Provider = {
  id: 'hunter',
  kind: 'free-tier',
  description: 'Hunter.io Email Finder (free plan: 50 credits/month)',
  provides: ['email', 'title', 'linkedin', 'twitter', 'phone', 'company'],
  keyEnv: 'HUNTER_API_KEY',
  quota: { limit: 50, period: 'month' },
  needs: (q) => Boolean(q.firstName && q.lastName && (q.domain || q.company) && !q.email),
  async run(q, ctx) {
    const p = new URLSearchParams({ first_name: q.firstName!, last_name: q.lastName!, api_key: ctx.env.HUNTER_API_KEY! });
    if (q.domain) p.set('domain', q.domain);
    else p.set('company', q.company!);
    const r = await getJson(ctx.fetch, `https://api.hunter.io/v2/email-finder?${p}`);
    const d: any = r.data?.data;
    if (!d?.email) return [];
    const conf = Math.min(0.95, (d.score ?? 50) / 100) * (d.accept_all ? 0.7 : 1);
    const out: Finding[] = [{ field: 'email', value: d.email.toLowerCase(), source: 'hunter', confidence: conf, evidence: `score ${d.score}${d.accept_all ? ', accept-all domain' : ''}` }];
    const add = (field: Finding['field'], v: unknown) => { const x = s(v); if (x) out.push({ field, value: x, source: 'hunter', confidence: 0.7 }); };
    add('title', d.position);
    add('linkedin', d.linkedin_url);
    add('twitter', d.twitter ? `https://x.com/${d.twitter}` : null);
    add('phone', d.phone_number);
    add('company', d.company);
    return out;
  },
};

export const pdlProvider: Provider = {
  id: 'pdl',
  kind: 'free-tier',
  description: 'People Data Labs Person Enrichment (free plan: 100/month; contact fields may be withheld on free)',
  provides: ['title', 'company', 'location', 'linkedin', 'github', 'twitter', 'email', 'phone', 'name'],
  keyEnv: 'PDL_API_KEY',
  quota: { limit: 100, period: 'month' },
  needs: (q) => Boolean(q.email || (q.name && (q.domain || q.company))),
  async run(q, ctx) {
    const p = new URLSearchParams({ min_likelihood: '6' });
    if (q.email) p.set('email', q.email);
    if (q.name) p.set('name', q.name);
    if (q.domain) p.set('company', q.domain);
    else if (q.company) p.set('company', q.company);
    const r = await getJson(ctx.fetch, `https://api.peopledatalabs.com/v5/person/enrich?${p}`, {
      headers: { 'X-Api-Key': ctx.env.PDL_API_KEY! },
    });
    const d: any = r.data?.data;
    if (!d) return [];
    const conf = Math.min(0.95, ((r.data as any).likelihood ?? 6) / 10);
    const out: Finding[] = [];
    const add = (field: Finding['field'], v: unknown, c = conf) => { const x = s(v); if (x) out.push({ field, value: x, source: 'pdl', confidence: c }); };
    add('name', d.full_name);
    add('title', d.job_title);
    add('company', d.job_company_name);
    add('location', d.location_name);
    add('linkedin', d.linkedin_url ? `https://${String(d.linkedin_url).replace(/^https?:\/\//, '')}` : null);
    add('github', d.github_url ? `https://${String(d.github_url).replace(/^https?:\/\//, '')}` : null);
    add('twitter', d.twitter_url ? `https://${String(d.twitter_url).replace(/^https?:\/\//, '')}` : null);
    add('email', typeof d.work_email === 'string' ? d.work_email.toLowerCase() : null);
    add('phone', d.mobile_phone);
    return out;
  },
};

export const ENROW_MCP_URL = 'https://mcp.enrow.io/mcp';

/** Turns an Enrow result (same shape from the API and from the MCP tool) into findings. */
export function enrowFindings(d: any, via: string): Finding[] {
  if ((d?.qualification === 'valid' || d?.qualification === 'found') && d.email) {
    return [{ field: 'email', value: String(d.email).toLowerCase(), source: 'enrow', confidence: 0.88, evidence: `qualification ${d.qualification} (${via})` }];
  }
  return [];
}

const ongoing = (d: any) => !d || d.qualification === 'ongoing' || (!d.qualification && /operating|ongoing|pending/i.test(String(d.message ?? '')));

export const enrowProvider: Provider = {
  id: 'enrow',
  kind: 'free-tier',
  description: 'Enrow Email Finder (free plan: 50 credits/month through its MCP server; API key on paid plans)',
  provides: ['email'],
  keyEnv: 'ENROW_API_KEY',
  enabled: (env) => Boolean(env.ENROW_API_KEY || env.ENROW_MCP_TOKEN),
  quota: { limit: 50, period: 'month' },
  needs: (q) => Boolean(q.name && (q.domain || q.company) && !q.email),
  async run(q, ctx) {
    const body: Record<string, string> = { fullname: q.name! };
    if (q.domain) body.company_domain = q.domain;
    else body.company_name = q.company!;
    const wait = (i: number) => new Promise((r) => setTimeout(r, i < 5 ? 1000 : 3000));

    // Free plan: call Enrow's own MCP server like an API, signed in with `openrich login enrow`.
    if (!ctx.env.ENROW_API_KEY) {
      const mcp = new McpClient(ENROW_MCP_URL, ctx.env.ENROW_MCP_TOKEN!, ctx.fetch);
      try {
        const start = await mcp.callTool('find_email', body);
        if (start.isError) {
          if (/credit|quota|limit/i.test(start.text)) throw new QuotaExceeded(`enrow: ${start.text}`);
          throw new Error(`enrow find_email: ${start.text.slice(0, 200)}`);
        }
        const id = start.data?.id;
        if (!id) return enrowFindings(start.data, 'mcp');
        for (let i = 0; i < 30; i++) {
          await wait(i);
          const r = await mcp.callTool('get_email_result', { id });
          if (r.isError) throw new Error(`enrow get_email_result: ${r.text.slice(0, 200)}`);
          if (ongoing(r.data)) continue;
          return enrowFindings(r.data, 'mcp');
        }
      } catch (e) {
        if (e instanceof McpError && e.status === 401) throw new Error('enrow: MCP sign-in expired, run `openrich login enrow`');
        if (e instanceof McpError && (e.status === 402 || e.status === 429)) throw new QuotaExceeded(`enrow MCP HTTP ${e.status}`);
        throw e;
      }
      ctx.log('enrow: gave up waiting for result');
      return [];
    }

    // Paid plan: REST API.
    const headers = { 'x-api-key': ctx.env.ENROW_API_KEY!, 'content-type': 'application/json' };
    const start = await getJson(ctx.fetch, 'https://api.enrow.io/email/find/single', { method: 'POST', headers, body: JSON.stringify(body) });
    const id = (start.data as any)?.id;
    if (!id) return [];
    for (let i = 0; i < 30; i++) {
      await wait(i);
      const res = await ctx.fetch(`https://api.enrow.io/email/find/single?id=${encodeURIComponent(id)}`, {
        headers,
        signal: AbortSignal.timeout(15000),
      });
      if (res.status === 202) continue;
      if (res.status === 402) throw new QuotaExceeded('enrow: insufficient credits');
      if (!res.ok) throw new HttpError(res.status, await res.text(), res.url);
      const d: any = await res.json();
      if (ongoing(d)) continue;
      return enrowFindings(d, 'api');
    }
    ctx.log('enrow: gave up waiting for result');
    return [];
  },
};

export const getprospectProvider: Provider = {
  id: 'getprospect',
  kind: 'free-tier',
  description: 'GetProspect Email Finder (free plan: 50 valid emails/month, API included)',
  provides: ['email'],
  keyEnv: 'GETPROSPECT_API_KEY',
  quota: { limit: 50, period: 'month' },
  needs: (q) => Boolean(q.firstName && q.lastName && (q.domain || q.company) && !q.email),
  async run(q, ctx) {
    const data: Record<string, string> = { first_name: q.firstName!, last_name: q.lastName! };
    if (q.domain) data.domain = q.domain;
    else data.company = q.company!;
    const res = await ctx.fetch('https://api.getprospect.com/v2/email/find', {
      method: 'POST',
      headers: { 'x-api-key': ctx.env.GETPROSPECT_API_KEY!, 'content-type': 'application/json' },
      body: JSON.stringify({ data }),
      signal: AbortSignal.timeout(100000), // docs: searches can take > 1 minute
    });
    if (res.status === 402 || res.status === 429) throw new QuotaExceeded(`getprospect HTTP ${res.status}`);
    if (res.status === 408) { ctx.log('getprospect: search still running (408), not charged'); return []; }
    const j: any = await res.json().catch(() => null);
    if (!res.ok && j?.data?.status !== 'not_found') throw new HttpError(res.status, JSON.stringify(j), res.url);
    if (j?.success && j.data?.email && j.data.status === 'valid') {
      return [{ field: 'email', value: String(j.data.email).toLowerCase(), source: 'getprospect', confidence: 0.88, evidence: `status ${j.data.status}` }];
    }
    return [];
  },
};

export const prospeoProvider: Provider = {
  id: 'prospeo',
  kind: 'free-tier',
  description: 'Prospeo Enrich Person (free plan; 1 credit per email found, misses free, API on free plan)',
  provides: ['email', 'title', 'linkedin', 'location', 'company', 'name'],
  keyEnv: 'PROSPEO_API_KEY',
  // Free plan: 100 credits/month (account-information endpoint, Dec 2026), API capped at 50 requests/day. Router also stops on 429.
  quota: { limit: 100, period: 'month' },
  needs: (q) => Boolean(q.email || (q.name && (q.domain || q.company))),
  async run(q, ctx) {
    const data: Record<string, string> = {};
    if (q.firstName && q.lastName) { data.first_name = q.firstName; data.last_name = q.lastName; }
    else if (q.name) data.full_name = q.name;
    if (q.domain) data.company_website = q.domain;
    if (q.company) data.company_name = q.company;
    if (q.email) data.email = q.email;
    const res = await ctx.fetch('https://api.prospeo.io/enrich-person', {
      method: 'POST',
      headers: { 'X-KEY': ctx.env.PROSPEO_API_KEY!, 'content-type': 'application/json' },
      body: JSON.stringify({ data }),
      signal: AbortSignal.timeout(30000),
    });
    const j: any = await res.json().catch(() => null);
    const code = String(j?.error_code ?? '');
    if (res.status === 429 || /RATE_LIMIT|INSUFFICIENT_CREDITS/i.test(code)) throw new QuotaExceeded(`prospeo ${code || res.status}`);
    if (j?.error) {
      if (/NO_MATCH|NOT_FOUND/i.test(code)) return [];
      throw new HttpError(res.status, JSON.stringify(j), res.url);
    }
    const p = j?.person;
    if (!p) return [];
    const out: Finding[] = [];
    const add = (field: Finding['field'], v: unknown, c = 0.8) => { const x = s(v); if (x) out.push({ field, value: x, source: 'prospeo', confidence: c }); };
    const em = p.email?.email;
    if (typeof em === 'string' && !em.includes('*')) add('email', em.toLowerCase(), p.email.status === 'VERIFIED' ? 0.9 : 0.6);
    add('name', p.full_name);
    add('title', p.current_job_title);
    add('linkedin', p.linkedin_url);
    add('location', [p.location?.city, p.location?.state, p.location?.country].filter(Boolean).join(', '));
    add('company', j.company?.name);
    return out;
  },
};
