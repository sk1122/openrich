import { readFileSync } from 'node:fs';
import { enrich, type RouterOptions } from './router.ts';
import type { EnrichResult } from './types.ts';

/** Minimal CSV parser (quoted fields, commas, newlines in quotes). */
export function parseCsv(text: string): Record<string, string>[] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cell); cell = '';
      if (row.some((c) => c.trim())) rows.push(row);
      row = [];
    } else cell += ch;
  }
  row.push(cell);
  if (row.some((c) => c.trim())) rows.push(row);
  const [head, ...body] = rows;
  const keys = head.map((h) => h.trim().toLowerCase());
  return body.map((r) => Object.fromEntries(keys.map((k, i) => [k, (r[i] ?? '').trim()])));
}

export interface EvalReport {
  people: number;
  emailFound: number;
  emailCorrect: number;
  emailWrong: number;
  /** Per source: how often it returned an email, and how often that email was right. */
  sources: Record<string, { returned: number; correct: number }>;
  freeTierCalls: number;
  rows: { name: string; expected: string; got: string | null; confidence: number; correct: boolean; sources: string[] }[];
}

/**
 * Score the router against people whose email you already know.
 * CSV columns: name, domain (or company), email. The known email is never sent to providers.
 */
export async function evaluate(csvPath: string, opts: RouterOptions & { threshold?: number } = {}): Promise<EvalReport> {
  const people = parseCsv(readFileSync(csvPath, 'utf8'));
  const threshold = opts.threshold ?? 0.8;
  const rep: EvalReport = { people: people.length, emailFound: 0, emailCorrect: 0, emailWrong: 0, sources: {}, freeTierCalls: 0, rows: [] };
  for (const p of people) {
    const expected = (p.email ?? '').toLowerCase();
    const res: EnrichResult = await enrich({ name: p.name, domain: p.domain || undefined, company: p.company || undefined }, opts);
    rep.freeTierCalls += res.trace.filter((t) => ['hunter', 'pdl', 'enrow', 'getprospect', 'prospeo'].includes(t.provider) && (t.status === 'hit' || t.status === 'miss')).length;
    const all = [res.best.email, ...(res.alternatives.email ?? [])].filter(Boolean);
    for (const e of all) for (const s of e!.sources) {
      const r = (rep.sources[s] ??= { returned: 0, correct: 0 });
      r.returned++;
      if (e!.value.toLowerCase() === expected) r.correct++;
    }
    const best = res.best.email;
    const found = Boolean(best && best.confidence >= threshold);
    const correct = found && best!.value.toLowerCase() === expected;
    if (found) rep.emailFound++;
    if (correct) rep.emailCorrect++;
    if (found && !correct) rep.emailWrong++;
    rep.rows.push({ name: p.name, expected, got: best?.value ?? null, confidence: best?.confidence ?? 0, correct, sources: best?.sources ?? [] });
  }
  return rep;
}
