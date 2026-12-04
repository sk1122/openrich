import type { EnrichResult, Field, FieldResult, Finding } from './types.ts';

export function normValue(field: Field, v: string): string {
  let x = v.trim();
  if (field === 'email') return x.toLowerCase();
  if (['linkedin', 'github', 'twitter', 'website', 'photo', 'orcid', 'profile'].includes(field)) {
    x = x.toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/+$/, '').replace(/^twitter\.com/, 'x.com');
    return x;
  }
  return x.toLowerCase().replace(/\s+/g, ' ');
}

/**
 * Group findings by field and value. Independent sources agreeing raise confidence:
 * combined = 1 - Π(1 - c_source), using each source's highest confidence for that value.
 */
export function merge(findings: Finding[]): Pick<EnrichResult, 'best' | 'alternatives'> {
  const groups = new Map<string, { field: Field; value: string; bySource: Map<string, number> }>();
  for (const f of findings) {
    const key = `${f.field}\u0000${normValue(f.field, f.value)}`;
    let g = groups.get(key);
    if (!g) groups.set(key, (g = { field: f.field, value: f.value, bySource: new Map() }));
    g.bySource.set(f.source, Math.max(g.bySource.get(f.source) ?? 0, f.confidence));
  }
  const perField = new Map<Field, FieldResult[]>();
  for (const g of groups.values()) {
    const miss = [...g.bySource.values()].reduce((acc, c) => acc * (1 - Math.min(c, 0.99)), 1);
    const r: FieldResult = { value: g.value, confidence: Math.round((1 - miss) * 1000) / 1000, sources: [...g.bySource.keys()] };
    perField.set(g.field, [...(perField.get(g.field) ?? []), r]);
  }
  const best: EnrichResult['best'] = {};
  const alternatives: EnrichResult['alternatives'] = {};
  for (const [field, rs] of perField) {
    rs.sort((a, b) => b.confidence - a.confidence || b.sources.length - a.sources.length);
    best[field] = rs[0];
    if (rs.length > 1) alternatives[field] = rs.slice(1);
  }
  return { best, alternatives };
}
