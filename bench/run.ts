/**
 * Runs the free sources on bench/people.csv and grades each answer against the Wikidata answer key.
 * Wikidata and Wikipedia are switched off for the run (they hold the answer key), and so are all
 * free-tier APIs: this measures the free sources, costs nothing, and never calls an LLM.
 *
 *   node bench/run.ts [--json out.json] [--show-wrong]
 *   node bench/run.ts --only pdl     grade other sources alone (e.g. a competitor API); uses their credits
 *   node bench/run.ts --with pdl     free sources first, then the waterfall with these free-tier sources,
 *                                    called only while a field is still missing; uses their credits
 *
 * Set GITHUB_TOKEN to lift GitHub's search limit (10/min without it). A run with source errors left
 * after retries (rate limits, timeouts) is reported as invalid: its numbers would measure the limits, not us.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import '../src/env.ts';
import { enrich } from '../src/router.ts';
import { Store } from '../src/store.ts';
import type { EnrichResult } from '../src/types.ts';
import { DEFAULT_PROVIDERS } from '../src/providers/index.ts';
import { parseCsv } from '../src/eval.ts';
import { grade, TRUTH_FIELDS, type TruthField, type Verdict } from './score.ts';

const { values } = parseArgs({ options: { json: { type: 'string' }, 'show-wrong': { type: 'boolean' }, concurrency: { type: 'string' }, only: { type: 'string' }, with: { type: 'string' } } });
const ANSWER_KEY_SOURCES = new Set(['wikidata', 'wikipedia', 'google-kg']);
const only = values.only?.split(',');
const extra = values.with?.split(',') ?? [];
const providers = DEFAULT_PROVIDERS.filter((p) =>
  only ? only.includes(p.id) : extra.includes(p.id) || (p.kind === 'free' && !ANSWER_KEY_SOURCES.has(p.id)));
for (const id of [...(only ?? []), ...extra]) if (!providers.some((p) => p.id === id)) throw new Error(`unknown source ${id}`);
const paid = Boolean(only) || extra.length > 0;
const people = parseCsv(readFileSync(new URL('./people.csv', import.meta.url), 'utf8'));
const store = new Store(':memory:');
const CONFIDENT = 0.8;

type Count = Record<Verdict, number>;
const zero = (): Count => ({ correct: 0, wrong: 0, missing: 0, unknown: 0 });
const any = Object.fromEntries(TRUTH_FIELDS.map((f) => [f, zero()])) as Record<TruthField, Count>;
const confident = Object.fromEntries(TRUTH_FIELDS.map((f) => [f, zero()])) as Record<TruthField, Count>;
const wrongBySource: Record<string, number> = {};
const errorsBySource: Record<string, number> = {};
const rows: { qid: string; field: TruthField; verdict: Verdict; confidence: number; sources: string[] }[] = [];
let ms = 0;

const RETRIES = 3;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const PAID = new Set(providers.filter((p) => p.kind === 'free-tier').map((p) => p.id));
/** Per paid source: calls made, hits, errors (e.g. credits used up). */
const credits: Record<string, { calls: number; hits: number; errors: number; lastError?: string }> = {};
let done = 0;

async function one(p: Record<string, string>) {
  // Rate limits (429) and timeouts on FREE sources are not answers. Retry them: answers that came back are kept
  // in the in-memory cache, so a retry calls only the sources that failed. Whatever still fails makes the run
  // invalid. Paid-tier errors (credits used up, bad key) are not retried: they are counted per source instead.
  let r;
  const t0 = Date.now();
  const calls: EnrichResult['trace'] = []; // every try: a retry answers earlier calls from cache
  let tries = 0;
  for (let attempt = 0; ; attempt++) {
    const ta = Date.now();
    r = await enrich({ name: p.name, domain: p.domain }, { providers, store, freeTier: paid, want: [...TRUTH_FIELDS] });
    tries++;
    calls.push(...r.trace);
    if (attempt === 0) ms += Date.now() - ta;
    const failed = r.trace.filter((t) => t.status === 'error' && !PAID.has(t.provider));
    if (!failed.length || attempt === RETRIES) {
      for (const t of failed) errorsBySource[t.provider] = (errorsBySource[t.provider] ?? 0) + 1;
      break;
    }
    await sleep(15_000 * (attempt + 1));
  }
  const used: string[] = [];
  for (const t of calls) {
    if (!PAID.has(t.provider) || !['hit', 'miss', 'error'].includes(t.status)) continue;
    const c = (credits[t.provider] ??= { calls: 0, hits: 0, errors: 0 });
    c.calls++;
    if (t.status === 'hit') c.hits++;
    if (t.status === 'error') { c.errors++; c.lastError = t.note; }
    used.push(`${t.provider}:${t.status}`);
  }
  const freeErr = r.trace.filter((t) => t.status === 'error' && !PAID.has(t.provider)).map((t) => t.provider);
  console.error(`[${++done}/${people.length}] ${p.name} @ ${p.domain}  ${((Date.now() - t0) / 1000).toFixed(1)}s` + (tries > 1 ? ` (${tries} tries)` : '') +
    (used.length ? `  paid: ${used.join(' ')}` : '') + (freeErr.length ? `  free errors: ${freeErr.join(' ')}` : ''));
  for (const f of TRUTH_FIELDS) {
    const truth = (p[f] ?? '').split(' ').filter(Boolean);
    const best = r.best[f];
    const v = grade(f, best?.value, truth);
    any[f][v]++;
    confident[f][best && best.confidence >= CONFIDENT ? v : grade(f, undefined, truth)]++;
    if (v === 'wrong') {
      for (const s of best!.sources) wrongBySource[s] = (wrongBySource[s] ?? 0) + 1;
      if (values['show-wrong']) console.log(`  wrong ${f.padEnd(8)} ${p.name} @ ${p.domain}: ${best!.value} (${best!.confidence.toFixed(2)}, ${best!.sources.join('+')})`);
    }
    rows.push({ qid: p.qid, field: f, verdict: v, confidence: best?.confidence ?? 0, sources: best?.sources ?? [] });
  }
}

const queue = [...people];
const workers = Array.from({ length: Number(values.concurrency ?? 1) }, async () => {
  for (let p = queue.shift(); p; p = queue.shift()) await one(p);
});
await Promise.all(workers);

const pct = (a: number, b: number) => (b ? `${Math.round((100 * a) / b)}%` : '—');
const line = (label: string, c: Count) => {
  const known = c.correct + c.wrong + c.missing;
  const answered = c.correct + c.wrong;
  return `| ${label} | ${known} | ${c.correct} | ${c.wrong} | ${c.missing} | ${pct(c.correct, answered)} | ${pct(c.correct, known)} |`;
};
console.log(`\n${people.length} people, ${only ? `only ${only.join(' + ')}` : extra.length ? `free sources, then waterfall: ${extra.join(' → ')}` : 'free sources only (answer-key sources off)'}, ${(ms / people.length / 1000).toFixed(1)} s per lookup\n`);
for (const [title, t] of [['Any confidence', any], [`Confidence ≥ ${CONFIDENT}`, confident]] as const) {
  console.log(`**${title}**\n\n| Field | Known | Correct | Wrong | Missed | Precision | Recall |\n|---|---|---|---|---|---|---|`);
  for (const f of TRUTH_FIELDS) console.log(line(f, t[f]));
  console.log('');
}
const errors = Object.values(errorsBySource).reduce((a, b) => a + b, 0);
console.log(errors
  ? `INVALID RUN: ${errors} source errors left after ${RETRIES} retries ${JSON.stringify(errorsBySource)}. Wait for rate limits to reset and run again.`
  : 'Source errors: none (valid run)');
if (PAID.size) {
  console.log('\nPaid-tier sources (credits):');
  for (const id of PAID) {
    const c = credits[id] ?? { calls: 0, hits: 0, errors: 0 };
    console.log(`  ${id.padEnd(20)} ${c.calls} calls, ${c.hits} hits, ${c.errors} errors${c.lastError ? ` (last: ${c.lastError})` : ''}`);
  }
}
console.log('Wrong answers by source:', Object.keys(wrongBySource).length ? wrongBySource : 'none');
if (values.json) writeFileSync(values.json, JSON.stringify({ people: people.length, any, confident, wrongBySource, errorsBySource, rows, credits }, null, 2));
