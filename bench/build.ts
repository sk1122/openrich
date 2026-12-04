/**
 * Builds bench/people.csv: a fixed sample of people whose GitHub, X, LinkedIn and email are curated by humans
 * on Wikidata. Input for the lookup is only name + employer domain. The true answers are stored as hashes,
 * so the repo does not hold a contact list. No LLM anywhere: the answer key comes from Wikidata.
 *
 *   node bench/build.ts [count=60]
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { parseCsv } from '../src/eval.ts';
import { hashTruth, normTruth, type TruthField } from './score.ts';

const N = Number(process.argv[2] ?? 60);
const query = readFileSync(new URL('./wikidata.rq', import.meta.url), 'utf8');
const res = await fetch(`https://query.wikidata.org/sparql?query=${encodeURIComponent(query)}`, {
  headers: { accept: 'text/csv', 'user-agent': 'openrich-bench/0.1 (open-source benchmark)' },
});
if (!res.ok) throw new Error(`wikidata: HTTP ${res.status}`);
const rows = parseCsv(await res.text());

/** Registrable domain: last two labels, or three under ac.uk / co.uk / edu.au style suffixes. */
export function rootDomain(url: string): string {
  const host = url.toLowerCase().replace(/^[a-z]+:\/\//, '').replace(/[/:].*$/, '').replace(/^www\./, '');
  const parts = host.split('.');
  const second = parts.at(-2) ?? '';
  const n = parts.length > 2 && /^(ac|co|com|edu|gov|org|net)$/.test(second) && second.length <= 3 && parts.at(-1)!.length === 2 ? 3 : 2;
  return parts.slice(-n).join('.');
}

type Person = { qid: string; name: string; domain: string; truth: Partial<Record<TruthField, Set<string>>> };
const people = new Map<string, Person>();
for (const r of rows) {
  const qid = r.p.split('/').pop()!;
  const name = r.plabel ?? '';
  // Need a real two-part Latin-script name (the label falls back to the QID when there is no English label).
  if (!/^[\p{Script=Latin}][\p{Script=Latin}.' -]+\s[\p{Script=Latin}.' -]+$/u.test(name)) continue;
  const p = people.get(qid) ?? { qid, name, domain: rootDomain(r.site), truth: {} };
  const add = (f: TruthField, v?: string) => { if (v) (p.truth[f] ??= new Set()).add(normTruth(f, v)); };
  add('github', r.gh);
  add('twitter', r.tw);
  add('linkedin', r.li);
  add('email', r.mail?.replace(/^mailto:/, ''));
  people.set(qid, p);
}

// Deterministic sample: order by a hash of the QID, take the first N.
const key = (q: string) => createHash('sha256').update(q).digest('hex');
const sample = [...people.values()].sort((a, b) => key(a.qid).localeCompare(key(b.qid))).slice(0, N);

const cols = ['qid', 'name', 'domain', 'github', 'twitter', 'linkedin', 'email'] as const;
const cell = (s: string) => (/[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
const lines = [cols.join(',')];
for (const p of sample) {
  const h = (f: TruthField) => [...(p.truth[f] ?? [])].map(hashTruth).join(' ');
  lines.push([p.qid, p.name, p.domain, h('github'), h('twitter'), h('linkedin'), h('email')].map(cell).join(','));
}
writeFileSync(new URL('./people.csv', import.meta.url), lines.join('\n') + '\n');
console.log(`${sample.length} people (of ${people.size} eligible) -> bench/people.csv`);
