import type { Provider } from '../types.ts';
import { githubProvider } from './github.ts';
import { gravatarProvider, openpgpProvider } from './identity.ts';
import { patternProvider } from './pattern.ts';
import { enrowProvider, getprospectProvider, hunterProvider, pdlProvider, prospeoProvider } from './freetier.ts';
import { KNOWLEDGE_PROVIDERS } from './knowledge.ts';
import { RESEARCH_PROVIDERS } from './research.ts';
import { DEV_PROVIDERS } from './devplatforms.ts';
import { SOCIAL_PROVIDERS } from './social.ts';
import { REGISTRY_PROVIDERS } from './registries.ts';
import { FINDER_PROVIDERS } from './finders.ts';
import { VERIFIER_PROVIDERS } from './verifiers.ts';
import { exaPeopleProvider, exaWebsetsProvider, parallelEntityProvider, parallelSearchProvider, parallelTaskProvider } from './websearch.ts';

const byId = (list: Provider[], ids: string[]) =>
  ids.map((id) => {
    const p = list.find((x) => x.id === id);
    if (!p) throw new Error(`provider ${id} missing`);
    return p;
  });

/** Verifiers spend a credit on every check (also on "invalid"), and confirm a guess instead of finding one. */
const verifier = (p: Provider): Provider => ({ ...p, verifies: true, chargesOnMiss: true });
/** Finders that bill a request even when they find nothing. */
const CHARGE_ON_MISS = new Set(['diffbot', 'getemail', 'minelead']);
const finder = (p: Provider): Provider => (CHARGE_ON_MISS.has(p.id) ? { ...p, chargesOnMiss: true } : p);

/** Sources keyed on handles or emails found during the lookup: worth one more try when new ones appear. */
const RETRY = new Set(['wkd', 'libravatar', 'mastodon', 'medium', 'nostr-nip05', 'launchpad']);
const retry = (p: Provider): Provider => (RETRY.has(p.id) || DEV_PROVIDERS.includes(p) ? { ...p, retryOnNewInputs: true } : p);

const V = (ids: string[]) => byId(VERIFIER_PROVIDERS, ids).map(verifier);
const F = (ids: string[]) => byId(FINDER_PROVIDERS, ids).map(finder);

/**
 * Default order.
 * Free providers (no key, or a free key with no metered quota) run first, in parallel within a round.
 * Free-tier providers run one at a time, in this order, only while a wanted field is still missing:
 *   1. verifiers with a recurring allowance (confirming a guess costs less than finding)
 *   2. finders with a recurring monthly allowance, richest first
 *   3. one-time grants last, so they are not burned while recurring quota is left
 */
export const DEFAULT_PROVIDERS: Provider[] = [
  // free
  githubProvider,
  patternProvider,
  gravatarProvider,
  openpgpProvider,
  ...KNOWLEDGE_PROVIDERS.filter((p) => p.kind === 'free'),
  ...RESEARCH_PROVIDERS,
  ...DEV_PROVIDERS.map(retry),
  ...SOCIAL_PROVIDERS.map(retry),
  ...REGISTRY_PROVIDERS,
  parallelSearchProvider,
  // free-tier: cheap profile finders (LinkedIn, title) at a fraction of a cent
  exaPeopleProvider,
  parallelEntityProvider,
  // free-tier: recurring verifiers
  ...V(['mailboxvalidator', 'verifalia', 'reoon', 'zerobounce', 'quickemailverification', 'abstract-email', 'enrow-verify', 'hunter-verify']),
  // free-tier: recurring finders
  prospeoProvider,
  enrowProvider,
  getprospectProvider,
  hunterProvider,
  ...F(['tomba', 'snov', 'skrapp', 'surfe', 'minelead', 'getemail', 'cufinder', 'datagma', 'diffbot', 'apollo']),
  pdlProvider,
  // free-tier: AI web research for email (slower, ~1 min, cents per run)
  parallelTaskProvider,
  exaWebsetsProvider,
  ...KNOWLEDGE_PROVIDERS.filter((p) => p.kind === 'free-tier'),
  // free-tier: one-time grants
  ...V(['getprospect-verify', 'emailable', 'millionverifier', 'bouncer', 'clearout', 'debounce', 'kickbox', 'neverbounce']),
  ...F(['voilanorbert', 'dropcontact', 'icypeas']),
];
