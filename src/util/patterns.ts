import { slug } from './names.ts';

/**
 * Email local-part templates, most common first (rough order from public B2B studies).
 * Tokens: {first} {last} {f} {l}
 */
export const PATTERNS = [
  '{first}.{last}',
  '{first}',
  '{f}{last}',
  '{first}{last}',
  '{first}_{last}',
  '{f}.{last}',
  '{first}{l}',
  '{last}.{first}',
  '{first}-{last}',
  '{last}',
  '{last}{f}',
  '{first}.{l}',
  '{last}{first}',
] as const;

export type Pattern = (typeof PATTERNS)[number];

function tokens(first: string, last: string) {
  const f = slug(first);
  // "van der Berg" -> "vanderberg"; also used for hyphenated names.
  const l = slug(last);
  return { first: f, last: l, f: f.slice(0, 1), l: l.slice(0, 1) };
}

export function applyPattern(p: string, first: string, last: string): string | null {
  const t = tokens(first, last);
  if (!t.first) return null;
  if (!t.last && /\{(last|l)\}/.test(p)) return null;
  return p.replace(/\{(first|last|f|l)\}/g, (_, k: keyof typeof t) => t[k]);
}

/** Candidate addresses, with a known domain pattern (if any) moved to the front. */
export function candidates(first: string, last: string, domain: string, known?: string | null): { email: string; pattern: string }[] {
  const order = known ? [known, ...PATTERNS.filter((p) => p !== known)] : [...PATTERNS];
  const seen = new Set<string>();
  const out: { email: string; pattern: string }[] = [];
  for (const p of order) {
    const local = applyPattern(p, first, last);
    if (!local) continue;
    const email = `${local}@${domain}`;
    if (seen.has(email)) continue;
    seen.add(email);
    out.push({ email, pattern: p });
  }
  return out;
}

/** Which pattern produced this email for this person, if any. Used to learn a domain's pattern. */
export function detectPattern(email: string, first: string, last: string): string | null {
  const local = email.split('@')[0]?.toLowerCase();
  if (!local) return null;
  for (const p of PATTERNS) if (applyPattern(p, first, last) === local) return p;
  return null;
}
