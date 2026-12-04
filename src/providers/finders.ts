import type { Finding, PersonQuery, Provider, ProviderContext } from '../types.ts';
import { getJson, HttpError, QuotaExceeded } from '../util/http.ts';
import { mentionsCompany, sameName } from '../util/match.ts';

/**
 * More email finders on their free plans. Each uses the user's OWN key, one account, no rotation.
 * Built from each vendor's official API docs (Dec 2026); none has been live-verified with a real key.
 * Quota = hits per period (the router counts only calls that returned findings), taken from the
 * vendor's free plan. One-time signup credits are modelled as a month and say "one-time".
 *
 * Confidence: verified/valid 0.88-0.9, risky/catch-all 0.5, unknown 0.4, extra fields 0.7.
 * Masked or partial emails are dropped.
 */

/** Waits between polls. Tests replace `timing.sleep` so they run without real delays. */
export const timing = { sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)), maxWaitMs: 60_000 };

const s = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);
const isEmail = (v: unknown): v is string => typeof v === 'string' && /^[^\s@*]+@[^\s@*]+\.[^\s@*]+$/.test(v.trim());
const url = (v: unknown) => { const x = s(v); return x ? (/^https?:\/\//.test(x) ? x : `https://${x}`) : null; };
const place = (...parts: unknown[]) => parts.map(s).filter(Boolean).join(', ') || null;
const needsNameDomain = (q: PersonQuery) => Boolean(q.firstName && q.lastName && q.domain && !q.email);
const needsNameCompany = (q: PersonQuery) => Boolean(q.name && (q.domain || q.company) && !q.email);

/** Collects findings for one source; skips empty values and non-emails. */
function collector(source: string) {
  const out: Finding[] = [];
  return {
    out,
    email(v: unknown, confidence: number, evidence?: string) {
      if (isEmail(v)) out.push({ field: 'email', value: v.trim().toLowerCase(), source, confidence, evidence });
    },
    add(field: Finding['field'], v: unknown, confidence = 0.7) {
      const x = s(v);
      if (x) out.push({ field, value: x, source, confidence });
    },
  };
}

/**
 * Polls `step` with backoff until it returns a value (not undefined), for at most timing.maxWaitMs.
 * Returns null when it gave up.
 */
async function poll<T>(step: () => Promise<T | undefined>, firstMs = 1000, maxStepMs = 8000): Promise<T | null> {
  let waited = 0;
  let ms = firstMs;
  while (waited < timing.maxWaitMs) {
    await timing.sleep(ms);
    waited += ms;
    const r = await step();
    if (r !== undefined) return r;
    ms = Math.min(maxStepMs, ms * 2);
  }
  return null;
}

/** fetch + JSON body without throwing on HTTP status (for APIs that put errors in the body). */
async function call(ctx: ProviderContext, u: string, init: RequestInit = {}, timeoutMs = 30000): Promise<{ status: number; j: any; text: string }> {
  const res = await ctx.fetch(u, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  const text = await res.text();
  let j: any = null;
  try { j = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
  return { status: res.status, j, text };
}

const CREDITS = /credit|quota|limit reached|insufficient|exceeded/i;

// ---------------------------------------------------------------- Tomba
// Docs: https://docs.tomba.io/api/finder  GET /v1/email-finder, headers X-Tomba-Key / X-Tomba-Secret.
export const tombaProvider: Provider = {
  id: 'tomba',
  kind: 'free-tier',
  description: 'Tomba Email Finder (free plan: 25 searches/month, API included)',
  provides: ['email', 'title', 'linkedin', 'company', 'location', 'twitter'],
  keyEnv: 'TOMBA_KEY',
  enabled: (env) => Boolean(env.TOMBA_KEY && env.TOMBA_SECRET),
  quota: { limit: 25, period: 'month' },
  needs: (q) => Boolean(q.name && (q.domain || q.company) && !q.email),
  async run(q, ctx) {
    const p = new URLSearchParams();
    if (q.domain) p.set('domain', q.domain); else p.set('company', q.company!);
    if (q.firstName && q.lastName) { p.set('first_name', q.firstName); p.set('last_name', q.lastName); }
    else p.set('full_name', q.name!);
    const r = await getJson(ctx.fetch, `https://api.tomba.io/v1/email-finder?${p}`, {
      headers: { 'X-Tomba-Key': ctx.env.TOMBA_KEY!, 'X-Tomba-Secret': ctx.env.TOMBA_SECRET! },
    });
    const d: any = (r.data as any)?.data;
    if (!d?.email) return [];
    const st = String(d.verification?.status ?? '').toLowerCase();
    const conf = st === 'valid' ? 0.88 : st === 'accept_all' || d.accept_all ? 0.5 : st === 'invalid' ? 0 : 0.4;
    const c = collector('tomba');
    if (conf > 0) c.email(d.email, conf, `verification ${st || 'none'}, score ${d.score ?? '?'}`);
    c.add('title', d.position);
    c.add('linkedin', url(d.linkedin));
    c.add('twitter', d.twitter ? url(String(d.twitter).includes('/') ? d.twitter : `x.com/${d.twitter}`) : null);
    c.add('company', d.company);
    c.add('location', d.country);
    return c.out;
  },
};

// ---------------------------------------------------------------- Snov.io
// Docs: https://snov.io/api  OAuth client credentials, then v2 emails-by-domain-by-name start + result (async).
const snovTokens = new Map<string, { token: string; until: number }>();

async function snovToken(ctx: ProviderContext): Promise<string> {
  const id = ctx.env.SNOV_CLIENT_ID!;
  const hit = snovTokens.get(id);
  if (hit && hit.until > Date.now()) return hit.token;
  const r = await getJson(ctx.fetch, 'https://api.snov.io/v1/oauth/access_token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'client_credentials', client_id: id, client_secret: ctx.env.SNOV_CLIENT_SECRET! }).toString(),
  });
  const token = (r.data as any)?.access_token;
  if (!token) throw new Error('snov: no access_token in OAuth reply');
  snovTokens.set(id, { token, until: Date.now() + (Number((r.data as any).expires_in ?? 3600) - 60) * 1000 });
  return token;
}

export const snovProvider: Provider = {
  id: 'snov',
  kind: 'free-tier',
  description: 'Snov.io Email Finder v2 (free plan: 50 credits/month, renews monthly)',
  provides: ['email'],
  keyEnv: 'SNOV_CLIENT_ID',
  enabled: (env) => Boolean(env.SNOV_CLIENT_ID && env.SNOV_CLIENT_SECRET),
  quota: { limit: 50, period: 'month' },
  needs: needsNameDomain,
  async run(q, ctx) {
    const headers = { authorization: `Bearer ${await snovToken(ctx)}`, 'content-type': 'application/json' };
    const start = await getJson(ctx.fetch, 'https://api.snov.io/v2/emails-by-domain-by-name/start', {
      method: 'POST', headers, body: JSON.stringify({ rows: [{ first_name: q.firstName, last_name: q.lastName, domain: q.domain }] }),
    });
    const hash = (start.data as any)?.data?.task_hash;
    if (!hash) return [];
    const done = await poll(async () => {
      const r = await getJson(ctx.fetch, `https://api.snov.io/v2/emails-by-domain-by-name/result?task_hash=${encodeURIComponent(hash)}`, { headers });
      const d: any = r.data;
      if (d?.status === 'not_enough_credits') throw new QuotaExceeded('snov: not enough credits');
      if (d?.status === 'in_progress' || !d) return undefined;
      return d;
    });
    if (!done) { ctx.log('snov: gave up waiting for result'); return []; }
    const c = collector('snov');
    for (const row of done.data ?? []) {
      for (const e of row.result ?? []) {
        const st = String(e.smtp_status ?? '');
        if (st === 'valid') c.email(e.email, 0.88, 'smtp valid');
        else if (st === 'unknown') c.email(e.email, e.unknown_status_reason === 'catchall' ? 0.5 : 0.4, `smtp unknown (${e.unknown_status_reason ?? '?'})`);
      }
    }
    return c.out;
  },
};

// ---------------------------------------------------------------- Skrapp
// Docs: https://skrapp.io/api  GET /api/v3/people/email, header X-Access-Key.
export const skrappProvider: Provider = {
  id: 'skrapp',
  kind: 'free-tier',
  description: 'Skrapp Email Finder (free plan: about 50 email credits/month, API included; 150 searches/day cap)',
  provides: ['email', 'company'],
  keyEnv: 'SKRAPP_API_KEY',
  quota: { limit: 50, period: 'month' },
  needs: needsNameCompany,
  async run(q, ctx) {
    const p = new URLSearchParams();
    if (q.firstName && q.lastName) { p.set('firstName', q.firstName); p.set('lastName', q.lastName); } else p.set('fullName', q.name!);
    if (q.domain) p.set('domain', q.domain); else p.set('company', q.company!);
    const r = await call(ctx, `https://api.skrapp.io/api/v3/people/email?${p}`, { headers: { 'X-Access-Key': ctx.env.SKRAPP_API_KEY! } });
    if (r.status === 429 || r.j?.email_limit_exeeded || (r.status === 403 && /forbidden|insufficient/i.test(r.text))) {
      throw new QuotaExceeded(`skrapp HTTP ${r.status}`);
    }
    if (r.status === 404) return [];
    if (r.status === 408) { ctx.log('skrapp: search timed out (408), not charged'); return []; }
    if (r.status >= 400) throw new HttpError(r.status, r.text, 'https://api.skrapp.io/');
    const st = String(r.j?.quality?.status ?? '').toLowerCase();
    const conf = st === 'valid' ? 0.88 : st === 'catch-all' ? 0.5 : st === 'unknown' ? 0.4 : 0;
    const c = collector('skrapp');
    if (conf > 0) c.email(r.j?.email, conf, `quality ${st}`);
    if (c.out.length) c.add('company', r.j?.companyData?.name);
    return c.out;
  },
};

// ---------------------------------------------------------------- VoilaNorbert
// Docs: https://api.voilanorbert.com/2018-01-08/  POST /search/name (Basic auth, key as password), poll /contacts/{id}.
const NORBERT = 'https://api.voilanorbert.com/2018-01-08';
function norbertFindings(d: any): Finding[] {
  const e = d?.email;
  const c = collector('voilanorbert');
  if (!e?.email) return [];
  const score = Number(e.score ?? 0);
  c.email(e.email, score >= 100 ? 0.88 : score >= 80 ? 0.5 : 0.4, `score ${score}`);
  return c.out;
}

export const voilanorbertProvider: Provider = {
  id: 'voilanorbert',
  kind: 'free-tier',
  description: 'VoilaNorbert Search by name (free: first 50 leads, one-time; misses not charged)',
  provides: ['email'],
  keyEnv: 'VOILANORBERT_API_KEY',
  quota: { limit: 50, period: 'month' },
  needs: needsNameCompany,
  async run(q, ctx) {
    const auth = `Basic ${Buffer.from(`any:${ctx.env.VOILANORBERT_API_KEY}`).toString('base64')}`;
    const body = new URLSearchParams({ name: q.name! });
    if (q.domain) body.set('domain', q.domain); else body.set('company', q.company!);
    const start = await getJson(ctx.fetch, `${NORBERT}/search/name`, {
      method: 'POST', headers: { authorization: auth, 'content-type': 'application/x-www-form-urlencoded' }, body: body.toString(),
    });
    const d: any = start.data;
    if (!d) return [];
    if (!d.searching) return norbertFindings(d);
    const done = await poll(async () => {
      const r = await getJson(ctx.fetch, `${NORBERT}/contacts/${encodeURIComponent(d.id)}`, { headers: { authorization: auth } });
      return (r.data as any)?.searching === false ? r.data : undefined;
    }, 2000, 10000);
    if (!done) { ctx.log('voilanorbert: gave up waiting for result'); return []; }
    return norbertFindings(done);
  },
};

// ---------------------------------------------------------------- Dropcontact
// Docs: https://developer.dropcontact.com/  POST /v1/enrich/all, poll GET /v1/enrich/all/{request_id}, header X-Access-Token.
export const dropcontactProvider: Provider = {
  id: 'dropcontact',
  kind: 'free-tier',
  description: 'Dropcontact enrich (trial: 50 credits, one-time; charged only for a verified email; API on trial unclear)',
  provides: ['email', 'title', 'linkedin', 'company', 'phone'],
  keyEnv: 'DROPCONTACT_API_KEY',
  quota: { limit: 50, period: 'month' },
  needs: (q) => Boolean(q.firstName && q.lastName && (q.domain || q.company) && !q.email),
  async run(q, ctx) {
    const headers = { 'X-Access-Token': ctx.env.DROPCONTACT_API_KEY!, 'content-type': 'application/json' };
    const rec: Record<string, string> = { first_name: q.firstName!, last_name: q.lastName! };
    if (q.domain) rec.website = q.domain;
    if (q.company) rec.company = q.company;
    const start = await call(ctx, 'https://api.dropcontact.com/v1/enrich/all', {
      method: 'POST', headers, body: JSON.stringify({ data: [rec], siren: false, language: 'en' }),
    });
    if (start.status === 429 || start.status === 402 || (start.status === 403 && CREDITS.test(String(start.j?.reason ?? start.text)))) {
      throw new QuotaExceeded(`dropcontact: ${start.j?.reason ?? `HTTP ${start.status}`}`);
    }
    if (start.status >= 400 || start.j?.error) throw new HttpError(start.status, start.text, 'https://api.dropcontact.com/');
    const id = start.j?.request_id;
    if (!id) return [];
    const done = await poll(async () => {
      const r = await call(ctx, `https://api.dropcontact.com/v1/enrich/all/${encodeURIComponent(id)}`, { headers });
      if (r.status === 429) return undefined; // rate limited while polling: keep waiting
      if (r.status >= 400) throw new HttpError(r.status, r.text, 'https://api.dropcontact.com/');
      return r.j?.success && Array.isArray(r.j.data) ? r.j : undefined; // success:false = not ready yet
    }, 5000, 15000);
    if (!done) { ctx.log('dropcontact: gave up waiting for result'); return []; }
    const d = done.data[0];
    if (!d) return [];
    const c = collector('dropcontact');
    for (const e of Array.isArray(d.email) ? d.email : []) {
      const qual = String(e?.qualification ?? '').toLowerCase();
      if (/^(nominative|nominatif)@pro/.test(qual)) c.email(e.email, 0.9, `qualification ${qual}`);
      else if (/catch/.test(qual) && /@pro/.test(qual)) c.email(e.email, 0.5, `qualification ${qual}`);
    }
    if (!c.out.length) return [];
    c.add('title', d.job);
    c.add('linkedin', url(d.linkedin));
    c.add('company', d.company);
    c.add('phone', d.mobile_phone);
    return c.out;
  },
};

// ---------------------------------------------------------------- Icypeas
// Docs: https://api-doc.icypeas.com/  POST /api/email-search, poll POST /api/bulk-single-searchs/read {id}.
const ICY = 'https://app.icypeas.com/api';
const ICY_PENDING = new Set(['NONE', 'SCHEDULED', 'IN_PROGRESS']);

export const icypeasProvider: Provider = {
  id: 'icypeas',
  kind: 'free-tier',
  description: 'Icypeas Email Search (free: 50 signup credits, one-time; 1 credit per email found; API on free credits unclear)',
  provides: ['email'],
  keyEnv: 'ICYPEAS_API_KEY',
  quota: { limit: 50, period: 'month' },
  needs: (q) => Boolean((q.firstName || q.lastName) && (q.domain || q.company) && !q.email),
  async run(q, ctx) {
    const headers = { authorization: ctx.env.ICYPEAS_API_KEY!, 'content-type': 'application/json' };
    const check = (r: { status: number; j: any; text: string }) => {
      const code = JSON.stringify(r.j?.validationErrors ?? r.j?.message ?? r.j?.error ?? '');
      if (r.status === 429 || r.status === 402 || /insufficient|unpaid|rate_limit/i.test(code)) throw new QuotaExceeded(`icypeas: ${code || r.status}`);
      if (r.status >= 400 || r.j?.success === false) throw new HttpError(r.status, r.text, `${ICY}/`);
    };
    const start = await call(ctx, `${ICY}/email-search`, {
      method: 'POST', headers, body: JSON.stringify({ firstname: q.firstName ?? '', lastname: q.lastName ?? '', domainOrCompany: q.domain ?? q.company }),
    });
    check(start);
    const id = start.j?.item?._id;
    if (!id) return [];
    // read endpoint is limited to 30 requests/minute: start at 2s, back off to 8s.
    const item = await poll(async () => {
      const r = await call(ctx, `${ICY}/bulk-single-searchs/read`, { method: 'POST', headers, body: JSON.stringify({ id }) });
      if (r.status === 429) return undefined;
      check(r);
      const it = r.j?.items?.[0];
      return it && !ICY_PENDING.has(it.status) ? it : undefined;
    }, 2000);
    if (!item) { ctx.log('icypeas: gave up waiting for result'); return []; }
    if (item.status === 'INSUFFICIENT_FUNDS') throw new QuotaExceeded('icypeas: insufficient funds');
    if (item.status !== 'FOUND' && item.status !== 'DEBITED') return [];
    const c = collector('icypeas');
    for (const e of item.results?.emails ?? []) {
      const cert = String(e.certainty ?? '');
      if (cert === 'ultra_sure' || cert === 'very_sure') c.email(e.email, 0.9, `certainty ${cert}`);
      else if (cert === 'sure') c.email(e.email, 0.88, `certainty ${cert}`);
      else if (cert === 'probable') c.email(e.email, 0.5, `certainty ${cert}`);
    }
    return c.out;
  },
};

// ---------------------------------------------------------------- CUFinder
// Docs: https://apidoc.cufinder.io/apis/person-enrichment.md (fields, errors). Path /v2/tep and
// form encoding come from CUFinder's official TypeScript SDK (@cufinder/cufinder-ts 1.6.0); the docs page omits the path.
export const cufinderProvider: Provider = {
  id: 'cufinder',
  kind: 'free-tier',
  description: 'CUFinder Person Enrichment (free plan: 50 credits/month, about 16 hits since a hit with work email costs 3; API on free plan unclear)',
  provides: ['email', 'title', 'linkedin', 'location', 'company', 'phone'],
  keyEnv: 'CUFINDER_API_KEY',
  quota: { limit: 16, period: 'month' },
  needs: needsNameCompany,
  async run(q, ctx) {
    const r = await call(ctx, 'https://api.cufinder.io/v2/tep', {
      method: 'POST',
      headers: { 'x-api-key': ctx.env.CUFINDER_API_KEY!, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ full_name: q.name!, company: q.domain ?? q.company! }).toString(),
    });
    const code = String(r.j?.error?.code ?? r.j?.message ?? '');
    if (r.status === 402 || r.status === 429 || /insufficient_credits|rate_limited/.test(code) || (r.status === 400 && CREDITS.test(r.text))) {
      throw new QuotaExceeded(`cufinder: ${code || r.status}`);
    }
    if (code === 'not_found' || r.status === 404) return [];
    if (r.status >= 400 || r.j?.success === false) throw new HttpError(r.status, r.text, 'https://api.cufinder.io/');
    const p = r.j?.data?.person ?? r.j?.data?.data?.person ?? r.j?.person;
    if (!p || (p.full_name && !sameName(p.full_name, q.name))) return [];
    const c = collector('cufinder');
    const w = p.emails?.work_email;
    if (w?.email) {
      const acc = Number(w.accuracy ?? 0);
      c.email(w.email, w.is_catch_all_email ? 0.5 : acc >= 90 ? 0.88 : 0.4, `accuracy ${acc}${w.is_catch_all_email ? ', catch-all' : ''}`);
    }
    c.add('title', p.job?.title);
    c.add('linkedin', url(p.social?.linkedin_url));
    c.add('location', place(p.location?.city, p.location?.state, p.location?.country));
    const cur = (p.experiences ?? []).find((x: any) => x?.is_primary) ?? r.j?.data?.company;
    c.add('company', cur?.company?.name ?? cur?.name);
    const ph = (p.phones ?? [])[0];
    c.add('phone', typeof ph === 'string' ? ph : ph?.number ?? ph?.phone);
    return c.out;
  },
};

// ---------------------------------------------------------------- Minelead
// Docs: https://minelead.io/docs/ (OpenAPI api_docs.yml)  GET /v1/find/?domain&firstname&lastname&key.
export const mineleadProvider: Provider = {
  id: 'minelead',
  kind: 'free-tier',
  description: 'Minelead Email Finder (free plan: 25 credits/month, API included; each lookup costs 1, no verification status)',
  provides: ['email'],
  keyEnv: 'MINELEAD_API_KEY',
  quota: { limit: 25, period: 'month' },
  needs: needsNameDomain,
  async run(q, ctx) {
    const p = new URLSearchParams({ domain: q.domain!, firstname: q.firstName!, lastname: q.lastName!, key: ctx.env.MINELEAD_API_KEY! });
    const r = await call(ctx, `https://api.minelead.io/v1/find/?${p}`);
    if (r.status === 402 || r.status === 429 || (r.j?.status === 'error' && CREDITS.test(String(r.j?.message)))) throw new QuotaExceeded(`minelead: ${r.j?.message ?? r.status}`);
    if (r.status === 404) return [];
    if (r.status >= 400) throw new HttpError(r.status, r.text, 'https://api.minelead.io/');
    if (r.j?.status !== 'success') return [];
    const c = collector('minelead');
    c.email(r.j.email, 0.4, 'found, not verified');
    return c.out;
  },
};

// ---------------------------------------------------------------- GetEmail.io
// Docs: https://getemail.io/api/  GET /v2/find-email?api_key&fullname&domain, poll /v2/status-find-email?id.
export const getemailProvider: Provider = {
  id: 'getemail',
  kind: 'free-tier',
  description: 'GetEmail.io Find Email (free plan: 10 credits/month, API included; every request costs 1, found or not)',
  provides: ['email', 'title', 'linkedin', 'location'],
  keyEnv: 'GETEMAIL_API_KEY',
  quota: { limit: 10, period: 'month' },
  needs: (q) => Boolean(q.name && q.domain && !q.email),
  async run(q, ctx) {
    const key = ctx.env.GETEMAIL_API_KEY!;
    const first = await getJson(ctx.fetch, `https://api.getemail.io/v2/find-email?${new URLSearchParams({ api_key: key, fullname: q.name!, domain: q.domain!, isEnrichToDo: 'true' })}`);
    let d: any = first.data;
    if (CREDITS.test(String(d?.code ?? '')) || /credit/i.test(String(d?.message ?? ''))) throw new QuotaExceeded(`getemail: ${d?.message ?? d?.code}`);
    if (d && !d.is_terminated && d.id) {
      d = await poll(async () => {
        const r = await getJson(ctx.fetch, `https://api.getemail.io/v2/status-find-email?${new URLSearchParams({ id: String(d.id), api_key: key })}`);
        return (r.data as any)?.is_terminated ? r.data : undefined;
      }, 2000);
      if (!d) { ctx.log('getemail: gave up waiting for result'); return []; }
    }
    if (!d?.is_success || !d.email) return [];
    const good = (d.email_search_details ?? []).flatMap((x: any) => x?.good_email ?? []).some((x: any) => String(x?.email).toLowerCase() === String(d.email).toLowerCase());
    const c = collector('getemail');
    c.email(d.email, good || /good/i.test(String(d.message)) ? 0.88 : 0.4, String(d.message ?? d.code ?? ''));
    const en = d.enrich_data;
    if (c.out.length && en) {
      c.add('title', en.title ?? en.position);
      c.add('linkedin', url(en.lkProfileLink));
      c.add('location', en.locality);
    }
    return c.out;
  },
};

// ---------------------------------------------------------------- Datagma
// Docs: https://datagmaapi.readme.io/  GET gateway.datagma.net/api/ingress/v8/findEmail?apiId&fullName&company.
export const datagmaProvider: Provider = {
  id: 'datagma',
  kind: 'free-tier',
  description: 'Datagma Find Email (free plan: 100 credits/month per pricing page, API included; charged only for verified email)',
  provides: ['email'],
  keyEnv: 'DATAGMA_API_KEY',
  quota: { limit: 100, period: 'month' },
  needs: needsNameCompany,
  async run(q, ctx) {
    const p = new URLSearchParams({ apiId: ctx.env.DATAGMA_API_KEY!, company: q.domain ?? q.company! });
    if (q.firstName && q.lastName) { p.set('firstName', q.firstName); p.set('lastName', q.lastName); } else p.set('fullName', q.name!);
    const r = await call(ctx, `https://gateway.datagma.net/api/ingress/v8/findEmail?${p}`);
    if (r.status === 402 || r.status === 429 || (r.status >= 400 && CREDITS.test(String(r.j?.message ?? r.text)))) throw new QuotaExceeded(`datagma: ${r.j?.message ?? r.status}`);
    if (r.status === 404) return [];
    if (r.status >= 400) throw new HttpError(r.status, r.text, 'https://gateway.datagma.net/');
    const d = r.j?.email ? r.j : r.j?.data;
    if (!d?.email) return [];
    const st = String(d.status ?? '').toLowerCase();
    const c = collector('datagma');
    c.email(d.email, st === 'verified' || st === 'valid' ? (d.cachAll ? 0.5 : 0.88) : d.cachAll || /probable|catch/.test(st) ? 0.5 : 0.4, `status ${st || '?'}${d.cachAll ? ', catch-all' : ''}`);
    return c.out;
  },
};

// ---------------------------------------------------------------- Apollo
// Docs: https://docs.apollo.io/reference/people-enrichment  POST /api/v1/people/match (query params), header x-api-key.
export const apolloProvider: Provider = {
  id: 'apollo',
  kind: 'free-tier',
  description: 'Apollo People Enrichment (free plan: API allowed for accounts on a work email per docs, pricing FAQ disagrees; credits ~75/month unverified)',
  provides: ['email', 'title', 'linkedin', 'location', 'company', 'name'],
  keyEnv: 'APOLLO_API_KEY',
  quota: { limit: 75, period: 'month' },
  needs: (q) => Boolean(q.name && (q.domain || q.company) && !q.email),
  async run(q, ctx) {
    const p = new URLSearchParams({ reveal_personal_emails: 'false', reveal_phone_number: 'false' });
    if (q.firstName && q.lastName) { p.set('first_name', q.firstName); p.set('last_name', q.lastName); } else p.set('name', q.name!);
    if (q.domain) p.set('domain', q.domain); else p.set('organization_name', q.company!);
    const r = await call(ctx, `https://api.apollo.io/api/v1/people/match?${p}`, {
      method: 'POST', headers: { 'x-api-key': ctx.env.APOLLO_API_KEY!, 'content-type': 'application/json', 'cache-control': 'no-cache' },
    });
    const code = String(r.j?.error_details?.code ?? r.j?.error_code ?? r.j?.error ?? '');
    if (r.status === 429 || r.status === 402 || /RATE_LIMIT|credit/i.test(code) || CREDITS.test(String(r.j?.error ?? ''))) throw new QuotaExceeded(`apollo: ${code || r.status}`);
    if (r.status === 403 && /API_ACCESS_NOT_ENABLED/.test(code + r.text)) throw new Error('apollo: this plan has no API access (API_ACCESS_NOT_ENABLED)');
    if (r.status === 404) return [];
    if (r.status >= 400) throw new HttpError(r.status, r.text, 'https://api.apollo.io/');
    const d = r.j?.person;
    if (!d || d.match_confidence === 'none' || !sameName(d.name ?? `${d.first_name ?? ''} ${d.last_name ?? ''}`, q.name)) return [];
    const c = collector('apollo');
    const em = String(d.email ?? '');
    if (em && !/email_not_unlocked/i.test(em)) {
      const st = String(d.email_status ?? '');
      if (st === 'verified') c.email(em, 0.88, 'email_status verified');
      else if (st === 'extrapolated') c.email(em, 0.5, 'email_status extrapolated');
    }
    c.add('name', d.name);
    c.add('title', d.title);
    c.add('linkedin', url(d.linkedin_url));
    c.add('location', place(d.city, d.state, d.country));
    c.add('company', d.organization?.name);
    return c.out;
  },
};

// ---------------------------------------------------------------- Diffbot
// Docs: https://www.diffbot.com/docs/enhance/get , ontology https://www.diffbot.com/docs/ontology/person
// Free plan 10,000 credits/month; Enhance costs 25 credits per call (pricing page) -> 400 calls. 429 = credits used up.
export const diffbotProvider: Provider = {
  id: 'diffbot',
  kind: 'free-tier',
  description: 'Diffbot Knowledge Graph Enhance, Person (free plan: 10,000 credits/month = 400 Enhance calls at 25 credits)',
  provides: ['email', 'title', 'company', 'linkedin', 'location'],
  keyEnv: 'DIFFBOT_TOKEN',
  quota: { limit: 400, period: 'month' },
  needs: (q) => Boolean(q.name && (q.domain || q.company)),
  async run(q, ctx) {
    const p = new URLSearchParams({ token: ctx.env.DIFFBOT_TOKEN!, type: 'Person', name: q.name!, employer: q.company ?? q.domain! });
    if (q.email) p.set('email', q.email);
    const r = await getJson(ctx.fetch, `https://kg.diffbot.com/kg/v3/enhance?${p}`, { headers: { accept: 'application/json' } }, 30000);
    const hit: any = (r.data as any)?.data?.[0];
    const e = hit?.entity;
    if (!e || !sameName(e.name, q.name)) return [];
    const score = Math.max(0, Math.min(1, Number(hit.score ?? 0)));
    const jobs: any[] = e.employments ?? [];
    const cur = jobs.find((j) => j?.isCurrent) ?? null;
    const atCompany = jobs.some((j) => mentionsCompany(j?.employer?.name, q) || mentionsCompany(j?.employer?.homepageUri, q));
    // Name matched; employer evidence and Diffbot's own match score decide how much to trust the rest.
    const base = Math.min(0.7, 0.4 + 0.3 * score) * (atCompany ? 1 : 0.7);
    const evidence = `score ${score.toFixed(2)}, importance ${e.importance ?? '?'}`;
    const out: Finding[] = [];
    const add = (field: Finding['field'], v: unknown, c = base) => { const x = s(v); if (x) out.push({ field, value: x, source: 'diffbot', confidence: Number(c.toFixed(2)), evidence }); };
    for (const em of e.emailAddresses ?? []) {
      const v = String(em?.contactString ?? '').toLowerCase();
      if (!isEmail(v)) continue;
      const atDomain = q.domain && v.endsWith(`@${q.domain}`);
      add(atDomain ? 'email' : 'personal_email', v, atDomain ? Math.min(0.5, base) : 0.4);
    }
    if (cur) {
      add('title', cur.title);
      add('company', cur.employer?.name);
    }
    add('linkedin', url(e.linkedInUri));
    const loc = e.location ?? (e.locations ?? []).find((l: any) => l?.isCurrent);
    add('location', loc ? place(loc.city?.name, loc.region?.name, loc.country?.name) : null);
    return out;
  },
};

// ---------------------------------------------------------------- Surfe
// Docs: https://developers.surfe.com/  POST /v2/people/enrich (async), poll GET /v2/people/enrich/{id}.
export const surfeProvider: Provider = {
  id: 'surfe',
  kind: 'free-tier',
  description: 'Surfe people enrichment (free plan: 20 email finds/month; API marked "Limited" on free)',
  provides: ['email', 'title', 'company', 'linkedin', 'location'],
  keyEnv: 'SURFE_API_KEY',
  quota: { limit: 20, period: 'month' },
  needs: (q) => Boolean(q.firstName && q.lastName && (q.domain || q.company) && !q.email),
  async run(q, ctx) {
    const headers = { authorization: `Bearer ${ctx.env.SURFE_API_KEY}`, 'content-type': 'application/json' };
    const person: Record<string, string> = { firstName: q.firstName!, lastName: q.lastName! };
    if (q.domain) person.companyDomain = q.domain; else person.companyName = q.company!;
    const quota = (st: number) => st === 402 || st === 403 || st === 429;
    const start = await call(ctx, 'https://api.surfe.com/v2/people/enrich', {
      method: 'POST', headers, body: JSON.stringify({ include: { email: true, mobile: false }, people: [person] }),
    });
    if (quota(start.status)) throw new QuotaExceeded(`surfe HTTP ${start.status}: ${start.j?.message ?? ''}`);
    if (start.status >= 400) throw new HttpError(start.status, start.text, 'https://api.surfe.com/');
    const id = start.j?.enrichmentID;
    if (!id) return [];
    const done = await poll(async () => {
      const r = await call(ctx, `https://api.surfe.com/v2/people/enrich/${encodeURIComponent(id)}`, { headers });
      if (r.status === 429) return undefined;
      if (quota(r.status)) throw new QuotaExceeded(`surfe HTTP ${r.status}`);
      if (r.status >= 400) throw new HttpError(r.status, r.text, 'https://api.surfe.com/');
      return r.j?.status && r.j.status !== 'IN_PROGRESS' ? r.j : undefined;
    });
    if (!done) { ctx.log('surfe: gave up waiting for result'); return []; }
    const p = (done.people ?? done.data?.people ?? [])[0];
    if (!p) return [];
    const c = collector('surfe');
    const emails: any[] = p.emails?.length ? p.emails : p.email ? [{ email: p.email }] : [];
    for (const e of emails) {
      const st = String(e.validationStatus ?? '').toUpperCase();
      if (st === 'VALID') c.email(e.email, 0.88, 'validation VALID');
      else if (/CATCH|RISK|ACCEPT/.test(st)) c.email(e.email, 0.5, `validation ${st}`);
      else if (st !== 'INVALID') c.email(e.email, 0.4, `validation ${st || 'unknown'}`);
    }
    c.add('title', p.jobTitle);
    c.add('company', p.companyName);
    c.add('linkedin', url(p.linkedInUrl));
    c.add('location', place(p.city, p.state, p.country));
    return c.out;
  },
};

/**
 * Not built (Dec 2026):
 * - nymeria: no name + domain finder; /person/enrich needs a LinkedIn URL or email, /person/search takes only
 *   first/last name (no company filter documented) and bills 1 credit per person returned, on a 5/month plan.
 * - findthatlead: no public API documented (api docs URL 404s; pricing page lists no API).
 * - bettercontact: API listed only on paid plans; whether the 50 signup credits work through the API is not documented.
 * - aviato: no name + domain lookup; access by contacting sales, no documented free plan.
 * - crustdata: email enrich takes only LinkedIn URLs/emails/ids and needs enterprise access (self-serve keys get 403).
 */
export const FINDER_PROVIDERS: Provider[] = [
  tombaProvider,
  snovProvider,
  skrappProvider,
  voilanorbertProvider,
  dropcontactProvider,
  icypeasProvider,
  cufinderProvider,
  mineleadProvider,
  getemailProvider,
  datagmaProvider,
  apolloProvider,
  diffbotProvider,
  surfeProvider,
];
