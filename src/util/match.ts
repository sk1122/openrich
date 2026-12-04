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
