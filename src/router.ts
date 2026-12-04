import { merge } from './merge.ts';
import { DEFAULT_PROVIDERS } from './providers/index.ts';
import { Store } from './store.ts';
import type { EnrichResult, Field, Finding, PersonQuery, Provider, ProviderContext, TraceEntry } from './types.ts';
import { QuotaExceeded } from './util/http.ts';
import { normalizeQuery } from './util/names.ts';
import { detectPattern } from './util/patterns.ts';

export interface RouterOptions {
  providers?: Provider[];
  store?: Store;
  env?: Record<string, string | undefined>;
  fetch?: typeof fetch;
  log?: (msg: string) => void;
  /** A field counts as "found" at or above this confidence. */
  threshold?: number;
  /** Fields worth spending free-tier quota on. */
  want?: Field[];
  /** Allow free-tier (keyed, metered) providers. Default true. */
  freeTier?: boolean;
  /** Only use these provider ids. */
  only?: string[];
  /** Ignore cached results (still writes the cache). */
  fresh?: boolean;
  /** Max time per request for free sources (default 6000, env ENRICH_TIMEOUT_MS). */
  perRequestMs?: number;
  /** Max total time for free sources in one lookup (default 10000, env ENRICH_FREE_BUDGET_MS). */
  freeBudgetMs?: number;
}

/** Cache row id for whole-lookup results (provider rows use the provider id). */
export const LOOKUP_CACHE = 'lookup';

const DEFAULT_WANT: Field[] = ['email', 'title', 'company', 'linkedin'];

function cacheKey(q: PersonQuery): string {
  const k = ['name', 'domain', 'company', 'email', 'github'] as const;
  return JSON.stringify([...k.map((x) => q[x]?.toLowerCase() ?? ''), q.usernames ?? [], q.emailCandidates ?? []]);
}

/** Inputs that can grow during a lookup; a free provider that found nothing may run again when they change. */
function inputSig(q: PersonQuery): string {
  return JSON.stringify([q.email ?? '', q.github ?? '', q.usernames ?? [], q.emailCandidates ?? []]);
}

export function isEnabled(p: Provider, env: Record<string, string | undefined>): boolean {
  if (p.enabled) return p.enabled(env);
  return !p.keyEnv || Boolean(env[p.keyEnv]);
}

/** Candidate handles for username-based sources: GitHub login, X handle, personal-email local part. */
function usernamesFrom(q: PersonQuery, best: ReturnType<typeof merge>['best']): string[] {
  const out = new Set<string>();
  if (q.github) out.add(q.github);
  const tw = best.twitter?.value.match(/(?:twitter|x)\.com\/([A-Za-z0-9_]{1,15})/i)?.[1];
  if (tw) out.add(tw);
  const pe = best.personal_email?.value.split('@')[0];
  if (pe && /^[a-z0-9._-]{3,}$/i.test(pe) && !/^(info|hello|contact|mail|me)$/i.test(pe)) out.add(pe);
  return [...out];
}

/** Unconfirmed email values, best first (for verifier providers). */
function emailCandidates(findings: Finding[], threshold: number): string[] {
  const { best, alternatives } = merge(findings.filter((f) => f.field === 'email'));
  return [best.email, ...(alternatives.email ?? [])]
    .filter((e): e is NonNullable<typeof e> => Boolean(e) && e!.confidence < threshold)
    .slice(0, 3)
    .map((e) => e.value.toLowerCase());
}

/**
 * The router: run free providers first, feed what they find (email, GitHub login) back in as new
 * inputs, and only call the user's free-tier APIs while a wanted field is still below threshold.
 */
export async function enrich(input: PersonQuery, opts: RouterOptions = {}): Promise<EnrichResult> {
  const env = opts.env ?? process.env;
  const store = opts.store ?? new Store();
  const threshold = opts.threshold ?? 0.8;
  const want = opts.want ?? DEFAULT_WANT;
  const all = (opts.providers ?? DEFAULT_PROVIDERS).filter((p) => !opts.only || opts.only.includes(p.id));
  const ctx: ProviderContext = { fetch: opts.fetch ?? fetch, env, log: opts.log ?? (() => {}), store };

  const started = Date.now();
  const q = normalizeQuery(input);

  // Whole-lookup cache: the same question with the same sources on answers from disk, in milliseconds.
  // Keyed on the original query (not on inputs found mid-lookup), plus the enabled sources and settings,
  // so adding a key or changing the wanted fields runs a fresh lookup.
  const lookupKey = JSON.stringify([
    cacheKey(q), opts.freeTier !== false, threshold, want,
    all.filter((p) => isEnabled(p, env)).map((p) => p.id),
  ]);
  if (!opts.fresh) {
    const t0 = Date.now();
    const hit = store.getCache(LOOKUP_CACHE, lookupKey);
    if (hit) {
      return { query: q, ...merge(hit), trace: [{ provider: LOOKUP_CACHE, status: 'cached', ms: Date.now() - t0, note: `${hit.length} findings` }] };
    }
  }

  const findings: Finding[] = [];
  if (q.email) findings.push({ field: 'email', value: q.email, source: 'input', confidence: 0.5 });
  const trace: TraceEntry[] = [];
  const ran = new Set<string>();
  /** For free providers that found nothing: the inputs they ran with, so they can retry on new inputs. */
  const missedWith = new Map<string, string>();
  /** Email candidates a verifier already checked (valid ones become findings; others must not be re-checked). */
  const checked = new Set<string>();

  // Speed limits for free sources: each request gets perRequestMs; all free work in one lookup gets freeBudgetMs.
  // A late source is dropped (and its requests aborted) instead of holding up the answer.
  const perRequestMs = opts.perRequestMs ?? Number(env.ENRICH_TIMEOUT_MS || 6000);
  const freeBudgetMs = opts.freeBudgetMs ?? Number(env.ENRICH_FREE_BUDGET_MS || 10000);
  const stop = new AbortController();
  const freeDeadline = Date.now() + freeBudgetMs;
  const budgetTimer = setTimeout(() => stop.abort(new Error('free-source time budget used')), freeBudgetMs);
  budgetTimer.unref?.();
  const baseFetch = ctx.fetch;
  const freeFetch = Object.assign(
    ((url: any, init: RequestInit = {}) => {
      const signals = [AbortSignal.timeout(perRequestMs), stop.signal];
      if (init.signal) signals.push(init.signal);
      return baseFetch(url, { ...init, signal: AbortSignal.any(signals) });
    }) as typeof fetch,
    { base: (baseFetch as any).base ?? baseFetch },
  );
  const freeCtx: ProviderContext = { ...ctx, fetch: freeFetch };

  const runs = new Map<string, number>();
  const runOne = async (p: Provider) => {
    ran.add(p.id);
    runs.set(p.id, (runs.get(p.id) ?? 0) + 1);
    const t0 = Date.now();
    const sig = inputSig(q);
    const input = { ...q };
    const key = cacheKey(input);
    const cached = opts.fresh ? null : store.getCache(p.id, key);
    if (cached) {
      if (p.kind === 'free' && !cached.length) missedWith.set(p.id, sig);
      else missedWith.delete(p.id);
      findings.push(...cached);
      trace.push({ provider: p.id, status: 'cached', ms: 0, note: `${cached.length} findings` });
      return;
    }
    try {
      if (p.verifies && input.emailCandidates?.[0]) checked.add(input.emailCandidates[0]);
      const got = (await p.run(input, p.kind === 'free' ? freeCtx : ctx)).filter((f) => f.value && f.value.trim());
      findings.push(...got);
      store.setCache(p.id, key, got);
      if (p.quota && (got.length || p.chargesOnMiss)) store.useQuota(p.id, p.quota);
      if (p.kind === 'free' && !got.length) missedWith.set(p.id, sig);
      else missedWith.delete(p.id);
      trace.push({ provider: p.id, status: got.length ? 'hit' : 'miss', ms: Date.now() - t0, at: Date.now() - started, note: `${got.length} findings` });
    } catch (e) {
      if (e instanceof QuotaExceeded && p.quota) store.markExhausted(p.id, p.quota);
      const late = p.kind === 'free' && stop.signal.aborted;
      trace.push({ provider: p.id, status: 'error', ms: Date.now() - t0, at: Date.now() - started, note: late ? 'dropped: free-source time budget used' : (e as Error).message.slice(0, 200) });
    }
  };

  /** Feed confident discoveries back in as inputs (email, GitHub login, handles, unconfirmed emails). */
  const refresh = () => {
    const { best } = merge(findings);
    if (!q.email && best.email && best.email.confidence >= threshold) q.email = best.email.value.toLowerCase();
    if (!q.github && best.github && best.github.confidence >= threshold) q.github = best.github.value.replace(/.*github\.com\//i, '');
    q.usernames = usernamesFrom(q, best);
    q.emailCandidates = q.email ? [] : emailCandidates(findings, threshold).filter((e) => !checked.has(e));
    return best;
  };

  /**
   * Free stage, no rounds: every free source starts as soon as its inputs exist, and when any source
   * finishes, newly unlocked sources start at once. Wall time = the longest chain, not a sum of rounds.
   * A source that found nothing runs again only if it opted in (retryOnNewInputs) and its inputs changed.
   */
  const running = new Map<string, Promise<void>>();
  const freeStage = async () => {
    const launch = () => {
      if (Date.now() >= freeDeadline) return;
      refresh();
      const sig = inputSig(q);
      for (const p of all) {
        if (p.kind !== 'free' || running.has(p.id) || !isEnabled(p, env)) continue;
        // Guard: at most 3 runs of one source per lookup, whatever its inputs do.
        const again = ran.has(p.id) && p.retryOnNewInputs && (runs.get(p.id) ?? 0) < 3 && missedWith.has(p.id) && missedWith.get(p.id) !== sig;
        if ((ran.has(p.id) && !again) || !p.needs(q)) continue;
        running.set(p.id, runOne(p).finally(() => { running.delete(p.id); launch(); }));
      }
    };
    launch();
    while (running.size) await Promise.race(running.values());
  };

  await freeStage();
  for (let i = 0; i < 60 && opts.freeTier !== false; i++) {
    const best = refresh();
    const missing = (f: Field) => want.includes(f) && (best[f]?.confidence ?? 0) < threshold;
    const next = all.find((p) => {
      if (p.kind !== 'free-tier' || ran.has(p.id) || !p.needs(q) || !p.provides.some(missing)) return false;
      // A verifier is only worth a credit when there is an unchecked guess to confirm.
      if (p.verifies && !q.emailCandidates?.length) return false;
      if (!isEnabled(p, env)) return false;
      if (p.quota && store.quotaLeft(p.id, p.quota) <= 0) {
        ran.add(p.id);
        trace.push({ provider: p.id, status: 'skipped', ms: 0, note: 'free quota used up this period' });
        return false;
      }
      return true;
    });
    if (!next) break;
    await runOne(next);
    await freeStage(); // what it found (e.g. an email) may unlock free sources (Gravatar, OpenPGP, ...)
  }
  clearTimeout(budgetTimer);

  for (const p of all) {
    if (!ran.has(p.id) && p.kind === 'free-tier' && !isEnabled(p, env)) {
      trace.push({ provider: p.id, status: 'skipped', ms: 0, note: `no key (${p.keyEnv})` });
    }
  }

  const merged = merge(findings);
  // Learn the domain's email pattern from a confirmed (not guessed) address.
  const e = merged.best.email;
  if (e && e.confidence >= threshold && q.firstName && q.lastName && q.domain && e.sources.some((s) => s !== 'guess' && s !== 'input')) {
    if (e.value.endsWith(`@${q.domain}`)) {
      const p = detectPattern(e.value, q.firstName, q.lastName);
      if (p) store.learnPattern(q.domain, p);
    }
  }
  store.setCache(LOOKUP_CACHE, lookupKey, findings);
  return { query: normalizeQuery(input), ...merged, trace };
}
