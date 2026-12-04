import type { PersonQuery } from '../types.ts';
import { slug, splitName } from './names.ts';

/**
 * Same person name? Compares first + last name (accents, case, middle names ignored).
 * "Patrick Collison" matches "Patrick J. Collison" and "COLLISON, Patrick"; first initial "P. Collison" only if allowInitial.
 */
export function sameName(a: string | undefined, b: string | undefined, allowInitial = false): boolean {
  if (!a || !b) return false;
  const norm = (s: string) => {
    const t = s.includes(',') ? s.split(',').reverse().join(' ') : s;
    const { first, last } = splitName(t);
    const lastTok = last.split(/\s+/).pop() ?? '';
    return { first: slug(first), last: slug(lastTok) };
  };
  const x = norm(a);
  const y = norm(b);
  if (!x.last || !y.last || x.last !== y.last) return false;
  if (x.first === y.first) return true;
  if (allowInitial && x.first && y.first && x.first[0] === y.first[0] && (x.first.length === 1 || y.first.length === 1)) return true;
  return false;
}

/** Does some text (an affiliation, employer, bio, URL) point at the query's company or domain? */
export function mentionsCompany(text: string | undefined | null, q: PersonQuery): boolean {
  if (!text) return false;
  const t = text.toLowerCase();
  if (q.domain) {
    if (t.includes(q.domain)) return true;
    const root = q.domain.split('.')[0];
    if (root.length >= 4 && new RegExp(`\\b${root}\\b`).test(t)) return true;
  }
  if (q.company) {
    const c = q.company.toLowerCase().replace(/\b(inc|llc|ltd|gmbh|corp|corporation|co|company|plc|sa|ag)\b\.?/g, '').trim();
    if (c.length >= 3 && t.includes(c)) return true;
  }
  return false;
}

/**
 * How much a profile match is worth, by the kind of evidence (one rule for every source):
 * - LINKED: a page the person controls links to the account (a backlink), or a confirmed account links to it.
 * - CLAIMED: name and company both match, but only as text on the profile. Anyone can type that, and copycat
 *   accounts do (e.g. a "Yann LeCun" GitHub account with his bio and website). Kept below the 0.8 "confident"
 *   line, so one claimed source never settles a field on its own; two independent ones agreeing do (0.91).
 * - A name-only match is not evidence of anything and is dropped.
 */
export const LINKED = 0.9;
export const CLAIMED = 0.7;

/**
 * Does the page at pageUrl link to target (a profile URL such as https://github.com/jdoe)?
 * Reads at most 500 KB; any error or non-HTML answer counts as no.
 */
export async function linksBack(fetchFn: typeof fetch, pageUrl: string | null | undefined, target: string): Promise<boolean> {
  if (!pageUrl || !/^https?:\/\//i.test(pageUrl)) return false;
  try {
    const res = await fetchFn(pageUrl, { headers: { 'user-agent': 'openrich/0.1', accept: 'text/html' }, redirect: 'follow' });
    if (!res.ok || !/html/i.test(res.headers.get('content-type') ?? 'text/html')) return false;
    const html = (await res.text()).slice(0, 500_000);
    const t = target.replace(/^https?:\/\/(www\.)?/i, '').replace(/\/$/, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(?:https?:)?//(?:www\\.)?${t}(?![\\w-])`, 'i').test(html);
  } catch {
    return false;
  }
}
