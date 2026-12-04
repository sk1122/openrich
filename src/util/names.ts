import type { PersonQuery } from '../types.ts';

/** Lowercase ASCII letters only: "José-María" -> "josemaria". */
export function slug(s: string): string {
  return s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z]/g, '');
}

const SUFFIXES = new Set(['jr', 'sr', 'ii', 'iii', 'iv', 'phd', 'md', 'mba', 'esq']);
const PREFIXES = new Set(['dr', 'mr', 'mrs', 'ms', 'prof', 'sir']);

export function splitName(full: string): { first: string; last: string } {
  const parts = full
    .replace(/[(),]/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .filter((p) => !SUFFIXES.has(slug(p)) && !PREFIXES.has(slug(p)));
  if (parts.length === 0) return { first: '', last: '' };
  if (parts.length === 1) return { first: parts[0], last: '' };
  return { first: parts[0], last: parts.slice(1).join(' ') };
}

export function cleanDomain(d: string): string {
  return d
    .trim()
    .toLowerCase()
    .replace(/^[a-z]+:\/\//, '')
    .replace(/^www\./, '')
    .replace(/\/.*$/, '');
}

/** Fill firstName/lastName from name (and vice versa), normalise domain and email. */
export function normalizeQuery(q: PersonQuery): PersonQuery {
  const out: PersonQuery = { ...q };
  if (out.name && !(out.firstName && out.lastName)) {
    const { first, last } = splitName(out.name);
    out.firstName ??= first || undefined;
    out.lastName ??= last || undefined;
  }
  if (!out.name && out.firstName) out.name = [out.firstName, out.lastName].filter(Boolean).join(' ');
  if (out.domain) out.domain = cleanDomain(out.domain);
  if (out.email) {
    out.email = out.email.trim().toLowerCase();
    out.domain ??= out.email.split('@')[1];
  }
  if (out.github) out.github = out.github.replace(/^https?:\/\/github\.com\//, '').replace(/\/.*$/, '');
  for (const k of Object.keys(out) as (keyof PersonQuery)[]) if (!out[k]) delete out[k];
  return out;
}

export function hasNameAndDomain(q: PersonQuery): boolean {
  return Boolean(q.firstName && q.lastName && q.domain);
}
