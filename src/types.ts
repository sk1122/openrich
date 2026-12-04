export type Field =
  | 'email'
  | 'personal_email'
  | 'name'
  | 'title'
  | 'company'
  | 'location'
  | 'linkedin'
  | 'github'
  | 'twitter'
  | 'website'
  | 'photo'
  | 'bio'
  | 'phone'
  /** ORCID iD as https://orcid.org/0000-.... */
  | 'orcid'
  /** Any other public profile URL (Wikidata, Stack Overflow, Bluesky, Hacker News, ...). Many values are normal. */
  | 'profile';

/** What the caller knows about the person. Any subset works; providers declare what they need. */
export interface PersonQuery {
  name?: string;
  firstName?: string;
  lastName?: string;
  domain?: string;
  company?: string;
  email?: string;
  github?: string;
  /**
   * Filled by the router each round, never by the caller.
   * usernames: handles seen so far (GitHub login, X handle, email local part), for username-based sources.
   * emailCandidates: emails found but not yet confirmed (below threshold), best first, for verifiers.
   */
  usernames?: string[];
  emailCandidates?: string[];
}

/** One claim about the person from one source. */
export interface Finding {
  field: Field;
  value: string;
  source: string;
  /** 0..1, how sure this source is. */
  confidence: number;
  evidence?: string;
}

export type ProviderKind = 'free' | 'free-tier';

export interface Quota {
  limit: number;
  period: 'day' | 'month';
}

export interface ProviderContext {
  fetch: typeof fetch;
  env: Record<string, string | undefined>;
  log: (msg: string) => void;
  store: import('./store.ts').Store;
}

export interface Provider {
  id: string;
  /** free = no key and no metered quota; free-tier = needs the user's own key, has a monthly/daily quota. */
  kind: ProviderKind;
  description: string;
  provides: Field[];
  /** Env var holding the API key, if any. */
  keyEnv?: string;
  /** Overrides the keyEnv check when a provider can be enabled more than one way (API key or MCP sign-in). */
  enabled?(env: Record<string, string | undefined>): boolean;
  quota?: Quota;
  /** Counts quota on every call, not only on hits (verifiers, and finders that bill misses). */
  chargesOnMiss?: boolean;
  /** Verifies q.emailCandidates[0] rather than finding an email; the router then stops offering that candidate. */
  verifies?: boolean;
  /** Free sources that read q.usernames / q.emailCandidates / q.github: run again if they missed and those grew. */
  retryOnNewInputs?: boolean;
  /** True when the query has the inputs this provider needs. */
  needs(q: PersonQuery): boolean;
  run(q: PersonQuery, ctx: ProviderContext): Promise<Finding[]>;
}

export interface TraceEntry {
  provider: string;
  status: 'hit' | 'miss' | 'cached' | 'skipped' | 'error';
  ms: number;
  /** When it finished, in ms since the lookup started. */
  at?: number;
  note?: string;
}

export interface FieldResult {
  value: string;
  confidence: number;
  sources: string[];
}

export interface EnrichResult {
  query: PersonQuery;
  best: Partial<Record<Field, FieldResult>>;
  alternatives: Partial<Record<Field, FieldResult[]>>;
  trace: TraceEntry[];
}
