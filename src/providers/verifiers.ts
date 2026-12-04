import type { Finding, Provider, ProviderContext, Quota } from '../types.ts';
import { HttpError, QuotaExceeded } from '../util/http.ts';
import { McpClient, McpError } from '../mcp/client.ts';
import { ENROW_MCP_URL } from './freetier.ts';

/**
 * Email verifiers: confirm an email the router already guessed (q.emailCandidates[0], best first).
 * Each uses the user's OWN key on the provider's free plan. Quotas are the free-plan numbers from each
 * provider's own pricing/docs page (Dec 2026). The router only knows 'day' and 'month' periods, so a
 * one-time signup grant is entered as its size per month and noted as one-time in the description;
 * the provider's 402/429 then stops it for good.
 *
 * Verdict -> finding: valid (and not catch-all) 0.9; catch-all / accept-all / risky 0.3; invalid or unknown none.
 */

export type Verdict = 'valid' | 'catch-all' | 'invalid' | 'unknown';

const VALID = new Set(['valid', 'deliverable', 'ok', 'safe', 'safetosend']);
const CATCH_ALL = new Set(['catchall', 'acceptall', 'risky', 'okforall', 'servercatchall', 'serveriscatchall']);
const INVALID = new Set(['invalid', 'undeliverable', 'disabled', 'disposable', 'spamtrap', 'abuse', 'donotmail', 'emaildisabled', 'deaddomain', 'deadserver']);

/** Maps any provider's status word to one verdict. A valid status on a catch-all domain is only catch-all. */
export function verdict(status: string, catchAll?: boolean): Verdict {
  const s = String(status ?? '').toLowerCase().replace(/[^a-z]/g, '');
  if (VALID.has(s)) return catchAll ? 'catch-all' : 'valid';
  if (CATCH_ALL.has(s)) return 'catch-all';
  if (INVALID.has(s)) return 'invalid';
  return 'unknown';
}

interface Check { verdict: Verdict; detail: string }

interface VerifierSpec {
  id: string;
  description: string;
  keyEnv: string;
  enabled?: (env: Record<string, string | undefined>) => boolean;
  quota: Quota;
  /** Also check the 2nd candidate when the 1st is definitely invalid (only for roomy free quotas). */
  tryNext?: boolean;
  check(email: string, ctx: ProviderContext): Promise<Check>;
}

function verifier(s: VerifierSpec): Provider {
  return {
    id: s.id,
    kind: 'free-tier',
    description: s.description,
    provides: ['email'],
    keyEnv: s.keyEnv,
    enabled: s.enabled,
    quota: s.quota,
    needs: (q) => !q.email && Boolean(q.emailCandidates?.length),
    async run(q, ctx): Promise<Finding[]> {
      for (const email of (q.emailCandidates ?? []).slice(0, s.tryNext ? 2 : 1)) {
        const r = await s.check(email, ctx);
        if (r.verdict === 'valid' || r.verdict === 'catch-all') {
          return [{ field: 'email', value: email.toLowerCase(), source: s.id, confidence: r.verdict === 'valid' ? 0.9 : 0.3, evidence: r.detail }];
        }
        ctx.log(`${s.id}: ${email} is ${r.verdict} (${r.detail})`);
        if (r.verdict !== 'invalid') break;
      }
      return [];
    },
  };
}

const CREDITS = /credit|balance|quota|depleted|exhaust|rate limit|too many/i;

/** fetch + JSON parse that never throws on status; 402/429 always mean quota. */
async function call(ctx: ProviderContext, url: string, init: RequestInit = {}, timeoutMs = 35000): Promise<{ status: number; data: any; url: string }> {
  const res = await ctx.fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  const text = await res.text();
  let data: any = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (res.status === 402 || res.status === 429) throw new QuotaExceeded(`HTTP ${res.status} from ${new URL(url).host}: ${text.slice(0, 120)}`);
  return { status: res.status, data, url };
}

function fail(r: { status: number; data: any; url: string }): never {
  throw new HttpError(r.status, typeof r.data === 'string' ? r.data : JSON.stringify(r.data), r.url);
}

const qs = (o: Record<string, string>) => new URLSearchParams(o).toString();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const yes = (v: unknown) => v === true || v === 'true' || v === 'yes' || v === 1 || v === '1';

// ---- providers ----

/** https://www.zerobounce.net/docs/email-validation-api-quickstart/v2-validate-emails */
export const zerobounceProvider = verifier({
  id: 'zerobounce',
  description: 'ZeroBounce email validation (free plan: 100 credits/month, recurring; business-domain signup; unknown results free)',
  keyEnv: 'ZEROBOUNCE_API_KEY',
  quota: { limit: 100, period: 'month' },
  async check(email, ctx) {
    const r = await call(ctx, `https://api.zerobounce.net/v2/validate?${qs({ api_key: ctx.env.ZEROBOUNCE_API_KEY!, email, ip_address: '' })}`);
    const d = r.data;
    if (d?.error) {
      if (CREDITS.test(d.error)) throw new QuotaExceeded(`zerobounce: ${d.error}`);
      throw new Error(`zerobounce: ${d.error}`);
    }
    if (r.status !== 200 || !d?.status) fail(r);
    return { verdict: verdict(d.status), detail: `status ${d.status}${d.sub_status ? `/${d.sub_status}` : ''}` };
  },
});

/** https://hunter.io/api-documentation/v2#email-verifier */
export const hunterVerifyProvider = verifier({
  id: 'hunter-verify',
  description: 'Hunter Email Verifier (0.5 credit each; SHARES the 50 free credits/month with hunter, recurring)',
  keyEnv: 'HUNTER_API_KEY',
  quota: { limit: 100, period: 'month' },
  async check(email, ctx) {
    const url = `https://api.hunter.io/v2/email-verifier?${qs({ email, api_key: ctx.env.HUNTER_API_KEY! })}`;
    for (let i = 0; i < 3; i++) {
      const r = await call(ctx, url);
      if (r.status === 202) continue; // still running; repeated polls count once
      if (r.status !== 200) fail(r);
      const d = r.data?.data;
      return { verdict: verdict(d?.status, d?.accept_all), detail: `status ${d?.status}, score ${d?.score}` };
    }
    return { verdict: 'unknown', detail: 'still running after 3 polls' };
  },
});

/** https://getprospect.com/api-docs/email-verifier.md */
export const getprospectVerifyProvider = verifier({
  id: 'getprospect-verify',
  description: 'GetProspect Email Verifier (free plan: one-time $1 wallet, about 1,250 checks at $0.80/1k; unknowns free)',
  keyEnv: 'GETPROSPECT_API_KEY',
  quota: { limit: 1250, period: 'month' },
  async check(email, ctx) {
    const r = await call(ctx, 'https://api.getprospect.com/v2/email/verify', {
      method: 'POST',
      headers: { 'x-api-key': ctx.env.GETPROSPECT_API_KEY!, 'content-type': 'application/json' },
      body: JSON.stringify({ data: { email } }),
    }, 85000); // docs: up to 75 s
    if (r.status === 408) return { verdict: 'unknown', detail: 'timeout (408), not charged' };
    const d = r.data?.data;
    if (r.status !== 200 && !d?.status) fail(r);
    // status is the mailbox verdict; domain_status does not change it (docs).
    return { verdict: verdict(d?.status ?? 'unknown'), detail: `status ${d?.status}, domain ${d?.domain_status}` };
  },
});

/** https://docs.enrow.io/api-reference/email-verifier/verify-single.md (+ get-single-verification.md); MCP tools verify_email / get_verification_result */
export const enrowVerifyProvider = verifier({
  id: 'enrow-verify',
  description: 'Enrow Email Verifier (0.25 credit each; SHARES the 50 free credits/month with enrow, recurring; resolves catch-all)',
  keyEnv: 'ENROW_API_KEY',
  enabled: (env) => Boolean(env.ENROW_API_KEY || env.ENROW_MCP_TOKEN),
  quota: { limit: 200, period: 'month' },
  async check(email, ctx) {
    const read = (d: any, via: string): Check | null => {
      const q = String(d?.qualification ?? d?.result ?? d?.status ?? '');
      if (!q || /ongoing|pending|operating/i.test(q)) return null;
      return { verdict: verdict(q), detail: `qualification ${q} (${via})` };
    };
    const wait = (i: number) => sleep(i < 5 ? 1000 : 3000);

    if (!ctx.env.ENROW_API_KEY) {
      const mcp = new McpClient(ENROW_MCP_URL, ctx.env.ENROW_MCP_TOKEN!, ctx.fetch);
      try {
        const start = await mcp.callTool('verify_email', { email });
        if (start.isError) {
          if (CREDITS.test(start.text)) throw new QuotaExceeded(`enrow-verify: ${start.text}`);
          throw new Error(`enrow verify_email: ${start.text.slice(0, 200)}`);
        }
        const id = start.data?.id;
        if (!id) return read(start.data, 'mcp') ?? { verdict: 'unknown', detail: `no id: ${start.text.slice(0, 100)}` };
        for (let i = 0; i < 30; i++) {
          await wait(i);
          const r = await mcp.callTool('get_verification_result', { id });
          if (r.isError) throw new Error(`enrow get_verification_result: ${r.text.slice(0, 200)}`);
          const v = read(r.data, 'mcp');
          if (v) return v;
        }
      } catch (e) {
        if (e instanceof McpError && e.status === 401) throw new Error('enrow: MCP sign-in expired, run `openrich login enrow`');
        if (e instanceof McpError && (e.status === 402 || e.status === 429)) throw new QuotaExceeded(`enrow MCP HTTP ${e.status}`);
        throw e;
      }
      return { verdict: 'unknown', detail: 'gave up waiting' };
    }

    const headers = { 'x-api-key': ctx.env.ENROW_API_KEY!, 'content-type': 'application/json' };
    const start = await call(ctx, 'https://api.enrow.io/email/verify/single', { method: 'POST', headers, body: JSON.stringify({ email }) });
    if (start.status !== 200) fail(start);
    const id = start.data?.id;
    if (!id) return { verdict: 'unknown', detail: 'no verification id' };
    for (let i = 0; i < 30; i++) {
      await wait(i);
      const r = await call(ctx, `https://api.enrow.io/email/verify/single?id=${encodeURIComponent(id)}`, { headers });
      if (r.status === 202) continue;
      if (r.status !== 200) fail(r);
      const v = read(r.data, 'api');
      if (v) return v;
    }
    return { verdict: 'unknown', detail: 'gave up waiting' };
  },
});

/** https://developer.millionverifier.com/ (result: ok, catch_all, unknown, error, disposable, invalid) */
export const millionverifierProvider = verifier({
  id: 'millionverifier',
  description: 'MillionVerifier single API (free: 100 credits at signup, one-time, never expire)',
  keyEnv: 'MILLIONVERIFIER_API_KEY',
  quota: { limit: 100, period: 'month' },
  async check(email, ctx) {
    const r = await call(ctx, `https://api.millionverifier.com/api/v3/?${qs({ api: ctx.env.MILLIONVERIFIER_API_KEY!, email, timeout: '20' })}`);
    const d = r.data;
    if (d?.error) {
      if (CREDITS.test(d.error)) throw new QuotaExceeded(`millionverifier: ${d.error}`);
      throw new Error(`millionverifier: ${d.error}`);
    }
    if (r.status !== 200 || !d?.result) fail(r);
    return { verdict: verdict(d.result), detail: `result ${d.result}${d.subresult ? `/${d.subresult}` : ''}` };
  },
});

/** https://www.reoon.com/articles/api-documentation-of-reoon-email-verifier/ (power mode checks the inbox) */
export const reoonProvider = verifier({
  id: 'reoon',
  description: 'Reoon Email Verifier, power mode (free: 20 credits/day recurring, plus 100 one-time at signup)',
  keyEnv: 'REOON_API_KEY',
  quota: { limit: 20, period: 'day' },
  tryNext: true,
  async check(email, ctx) {
    const r = await call(ctx, `https://emailverifier.reoon.com/api/v1/verify?${qs({ email, key: ctx.env.REOON_API_KEY!, mode: 'power' })}`, {}, 70000);
    const d = r.data;
    if (d?.status === 'error') {
      if (CREDITS.test(String(d.reason ?? ''))) throw new QuotaExceeded(`reoon: ${d.reason}`);
      throw new Error(`reoon: ${d.reason}`);
    }
    if (r.status !== 200 || !d?.status) fail(r);
    let v = verdict(d.status, d.is_catch_all);
    if (d.status === 'role_account') v = d.is_catch_all ? 'catch-all' : yes(d.is_deliverable) ? 'valid' : 'unknown';
    return { verdict: v, detail: `status ${d.status}${d.overall_score != null ? `, score ${d.overall_score}` : ''}` };
  },
});

/** https://verifalia.com/developers/email-verifications/creating-jobs (+ retrieving-jobs). HTTP Basic auth with a Verifalia user. */
export const verifaliaProvider = verifier({
  id: 'verifalia',
  description: 'Verifalia email validation (free: 25 credits/day, recurring, expire daily)',
  keyEnv: 'VERIFALIA_USER',
  enabled: (env) => Boolean(env.VERIFALIA_USER && env.VERIFALIA_PASSWORD),
  quota: { limit: 25, period: 'day' },
  tryNext: true,
  async check(email, ctx) {
    const base = 'https://api.verifalia.com/v2.7/email-validations';
    const headers = {
      authorization: `Basic ${Buffer.from(`${ctx.env.VERIFALIA_USER}:${ctx.env.VERIFALIA_PASSWORD}`).toString('base64')}`,
      'content-type': 'application/json',
      accept: 'application/json',
    };
    let r = await call(ctx, `${base}?waitTime=30000`, { method: 'POST', headers, body: JSON.stringify({ entries: [{ inputData: email }] }) });
    for (let i = 0; i < 3 && r.status === 202; i++) {
      const id = r.data?.overview?.id;
      if (!id) break;
      r = await call(ctx, `${base}/${encodeURIComponent(id)}?waitTime=30000`, { headers });
    }
    if (r.status === 202) return { verdict: 'unknown', detail: 'job still running' };
    if (r.status !== 200) fail(r);
    const e = r.data?.entries?.data?.[0];
    if (!e) return { verdict: 'unknown', detail: 'no entry in result' };
    const v: Verdict = e.status === 'ServerIsCatchAll' ? 'catch-all'
      : e.classification === 'Deliverable' ? 'valid'
      : e.classification === 'Risky' ? 'catch-all'
      : e.classification === 'Undeliverable' ? 'invalid' : 'unknown';
    return { verdict: v, detail: `${e.classification} (${e.status})` };
  },
});

/** https://docs.quickemailverification.com/email-verification-api/verify-an-email-address */
export const qevProvider = verifier({
  id: 'quickemailverification',
  description: 'QuickEmailVerification (free: 100 verifications/month, recurring)',
  keyEnv: 'QEV_API_KEY',
  quota: { limit: 100, period: 'month' },
  async check(email, ctx) {
    const r = await call(ctx, `https://api.quickemailverification.com/v1/verify?${qs({ email, apikey: ctx.env.QEV_API_KEY! })}`);
    const d = r.data;
    if (r.status !== 200 || !d?.result || d.success === false || d.success === 'false') fail(r);
    return { verdict: verdict(d.result, yes(d.accept_all)), detail: `result ${d.result}, reason ${d.reason}${yes(d.accept_all) ? ', accept-all' : ''}` };
  },
});

/** https://emailable.com/docs/api/emails/ and /docs/api/status-codes/ (249 = try again) */
export const emailableProvider = verifier({
  id: 'emailable',
  description: 'Emailable verify (free: 250 credits at signup, one-time, never expire)',
  keyEnv: 'EMAILABLE_API_KEY',
  quota: { limit: 250, period: 'month' },
  async check(email, ctx) {
    const url = `https://api.emailable.com/v1/verify?${qs({ email, api_key: ctx.env.EMAILABLE_API_KEY!, timeout: '10' })}`;
    for (let i = 0; i < 3; i++) {
      const r = await call(ctx, url);
      if (r.status === 249) { await sleep(3000); continue; }
      if (r.status !== 200 || !r.data?.state) fail(r);
      const d = r.data;
      return { verdict: verdict(d.state, yes(d.accept_all)), detail: `state ${d.state}, reason ${d.reason}` };
    }
    return { verdict: 'unknown', detail: 'still running (249)' };
  },
});

/** https://docs.abstractapi.com/api/email-validation (422 = quota reached) */
export const abstractEmailProvider = verifier({
  id: 'abstract-email',
  description: 'Abstract Email Validation (free: 100 requests/month, recurring; 1 req/s)',
  keyEnv: 'ABSTRACT_EMAIL_API_KEY',
  quota: { limit: 100, period: 'month' },
  async check(email, ctx) {
    const r = await call(ctx, `https://emailvalidation.abstractapi.com/v1/?${qs({ api_key: ctx.env.ABSTRACT_EMAIL_API_KEY!, email, auto_correct: 'false' })}`);
    if (r.status === 422) throw new QuotaExceeded('abstract-email: quota reached (422)');
    const d = r.data;
    if (r.status !== 200 || !d?.deliverability) fail(r);
    const catchAll = yes(d.is_catchall_email?.value);
    return { verdict: verdict(d.deliverability, catchAll), detail: `${d.deliverability}${catchAll ? ', catch-all' : ''}, score ${d.quality_score}` };
  },
});

/** https://docs.usebouncer.com/api-reference/real-time/verify-email.md */
export const bouncerProvider = verifier({
  id: 'bouncer',
  description: 'Bouncer real-time verify (free: 100 credits at signup, one-time, never expire)',
  keyEnv: 'BOUNCER_API_KEY',
  quota: { limit: 100, period: 'month' },
  async check(email, ctx) {
    const r = await call(ctx, `https://api.usebouncer.com/v1.1/email/verify?${qs({ email, timeout: '20' })}`, { headers: { 'x-api-key': ctx.env.BOUNCER_API_KEY! } });
    const d = r.data;
    if (r.status !== 200 || !d?.status) fail(r);
    return { verdict: verdict(d.status, yes(d.domain?.acceptAll)), detail: `status ${d.status}, reason ${d.reason}` };
  },
});

/** https://docs.clearout.io/developers/api/email-verify.md (+ api overview: error codes 1002/1031 = out of credits) */
export const clearoutProvider = verifier({
  id: 'clearout',
  description: 'Clearout instant verify (free: 100 credits at signup, one-time)',
  keyEnv: 'CLEAROUT_API_TOKEN',
  quota: { limit: 100, period: 'month' },
  async check(email, ctx) {
    const r = await call(ctx, 'https://api.clearout.io/v2/email_verify/instant', {
      method: 'POST',
      headers: { authorization: `Bearer ${ctx.env.CLEAROUT_API_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ email, timeout: 30000 }),
    }, 40000);
    const d = r.data;
    if (d?.status === 'failed' || d?.error) {
      const code = Number(d?.error?.code);
      if (code === 1002 || code === 1031 || CREDITS.test(String(d?.error?.message ?? ''))) throw new QuotaExceeded(`clearout: ${d?.error?.message ?? code}`);
      if (r.status === 524) return { verdict: 'unknown', detail: 'timeout (524)' };
      fail(r);
    }
    if (r.status !== 200 || !d?.data?.status) fail(r);
    return { verdict: verdict(d.data.status), detail: `status ${d.data.status}, safe_to_send ${d.data.safe_to_send}` };
  },
});

/** https://developers.debounce.com/api-reference/endpoint/single-validation.md (402 = "Credits Low") */
export const debounceProvider = verifier({
  id: 'debounce',
  description: 'DeBounce single validation (free: 100 credits at signup, one-time, valid until used)',
  keyEnv: 'DEBOUNCE_API_KEY',
  quota: { limit: 100, period: 'month' },
  async check(email, ctx) {
    const r = await call(ctx, `https://api.debounce.io/v1/?${qs({ api: ctx.env.DEBOUNCE_API_KEY!, email })}`);
    const d = r.data?.debounce;
    if (r.status !== 200 || !d?.result) fail(r);
    const catchAll = /accept.?all|catch.?all/i.test(String(d.reason ?? ''));
    return { verdict: verdict(d.result, catchAll), detail: `result ${d.result}, reason ${d.reason}` };
  },
});

/** https://docs.kickbox.com/docs/single-verification-api (official page blocks fetchers; read via a mirror) */
export const kickboxProvider = verifier({
  id: 'kickbox',
  description: 'Kickbox single verify (free: 100 verifications per new account, one-time; quota from third-party sources)',
  keyEnv: 'KICKBOX_API_KEY',
  quota: { limit: 100, period: 'month' },
  async check(email, ctx) {
    const r = await call(ctx, `https://api.kickbox.com/v2/verify?${qs({ email, apikey: ctx.env.KICKBOX_API_KEY!, timeout: '20000' })}`);
    const d = r.data;
    if (d?.success === false) {
      if (CREDITS.test(String(d.message ?? ''))) throw new QuotaExceeded(`kickbox: ${d.message}`);
      throw new Error(`kickbox: ${d.message}`);
    }
    if (r.status !== 200 || !d?.result) fail(r);
    return { verdict: verdict(d.result, yes(d.accept_all)), detail: `result ${d.result}, reason ${d.reason}` };
  },
});

/** https://www.mailboxvalidator.com/api-single-validation (error 10004 = insufficient credits, sent as HTTP 401) */
export const mailboxvalidatorProvider = verifier({
  id: 'mailboxvalidator',
  description: 'MailboxValidator single validation (free API plan: 300 queries/month, recurring)',
  keyEnv: 'MAILBOXVALIDATOR_API_KEY',
  quota: { limit: 300, period: 'month' },
  tryNext: true,
  async check(email, ctx) {
    const r = await call(ctx, `https://api.mailboxvalidator.com/v2/validation/single?${qs({ email, key: ctx.env.MAILBOXVALIDATOR_API_KEY!, format: 'json' })}`);
    const d = r.data;
    if (d?.error) {
      if (Number(d.error.error_code) === 10004) throw new QuotaExceeded('mailboxvalidator: insufficient credits');
      throw new Error(`mailboxvalidator: ${d.error.error_message ?? d.error.error_code}`);
    }
    if (r.status !== 200 || d?.status == null) fail(r);
    const ok = yes(d.status);
    return { verdict: ok ? (yes(d.is_catchall) ? 'catch-all' : 'valid') : 'invalid', detail: `status ${d.status}${yes(d.is_catchall) ? ', catch-all' : ''}` };
  },
});

/** https://developers.neverbounce.com/reference/single-check.md (results: valid, invalid, disposable, catchall, unknown) */
export const neverbounceProvider = verifier({
  id: 'neverbounce',
  description: 'NeverBounce single check (free credits at signup, one-time; amount unconfirmed, about 10 per help-center snippet)',
  keyEnv: 'NEVERBOUNCE_API_KEY',
  quota: { limit: 10, period: 'month' },
  async check(email, ctx) {
    const r = await call(ctx, `https://api.neverbounce.com/v4.2/single/check?${qs({ key: ctx.env.NEVERBOUNCE_API_KEY!, email })}`);
    const d = r.data;
    if (d?.status && d.status !== 'success') {
      if (d.status === 'throttle_triggered' || CREDITS.test(String(d.message ?? ''))) throw new QuotaExceeded(`neverbounce: ${d.status} ${d.message ?? ''}`);
      throw new Error(`neverbounce: ${d.status} ${d.message ?? ''}`);
    }
    if (r.status !== 200 || !d?.result) fail(r);
    return { verdict: verdict(d.result), detail: `result ${d.result}` };
  },
});

/** Roomy recurring quotas first, shared and one-time grants last (the router picks the first that fits). */
export const VERIFIER_PROVIDERS: Provider[] = [
  mailboxvalidatorProvider,
  verifaliaProvider,
  reoonProvider,
  zerobounceProvider,
  qevProvider,
  abstractEmailProvider,
  enrowVerifyProvider,
  hunterVerifyProvider,
  getprospectVerifyProvider,
  emailableProvider,
  millionverifierProvider,
  bouncerProvider,
  clearoutProvider,
  debounceProvider,
  kickboxProvider,
  neverbounceProvider,
];
