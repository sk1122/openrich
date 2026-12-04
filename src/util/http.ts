export class HttpError extends Error {
  status: number;
  body: string;
  constructor(status: number, body: string, url: string) {
    super(`HTTP ${status} from ${new URL(url).host}: ${body.slice(0, 200)}`);
    this.status = status;
    this.body = body;
  }
}

/** Raised when a provider says our quota is used up, so the router can stop calling it. */
export class QuotaExceeded extends Error {}

export async function getJson<T = any>(
  f: typeof fetch,
  url: string,
  init: RequestInit = {},
  timeoutMs = 15000,
): Promise<{ status: number; data: T | null }> {
  const res = await f(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  const text = await res.text();
  if (res.status === 404) return { status: 404, data: null };
  if (res.status === 403 && /rate limit/i.test(text)) throw new QuotaExceeded(`rate limited by ${new URL(url).host}`);
  if (res.status === 429 || res.status === 402) throw new QuotaExceeded(`HTTP ${res.status} from ${new URL(url).host}`);
  if (!res.ok) throw new HttpError(res.status, text, url);
  return { status: res.status, data: text ? (JSON.parse(text) as T) : null };
}

/**
 * Sent on every request. Public APIs (Wikimedia, SEC, crates.io) give far higher limits to clients that
 * name a contact: set ENRICH_CONTACT in .env to your email or project URL. Without it Wikimedia allows ~10 req/min.
 */
export const UA = `openrich/0.1 (${process.env.ENRICH_CONTACT || 'open-source people enrichment; set ENRICH_CONTACT'})`;

/** Stable key for per-process caches: the router wraps fetch per lookup (timeouts), the base fetch stays the same. */
export function fetchKey(f: typeof fetch): typeof fetch {
  return (f as any).base ?? f;
}
