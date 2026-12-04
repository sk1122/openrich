import { createHash } from 'node:crypto';

export const TRUTH_FIELDS = ['github', 'twitter', 'linkedin', 'email'] as const;
export type TruthField = (typeof TRUTH_FIELDS)[number];

/** One canonical form per field, so a URL and a bare handle compare equal. */
export function normTruth(field: TruthField, v: string): string {
  const s = v.trim().toLowerCase();
  switch (field) {
    case 'github': return s.replace(/^https?:\/\/(www\.)?github\.com\//, '').replace(/[/?#].*$/, '');
    case 'twitter': return s.replace(/^https?:\/\/(www\.)?(twitter|x)\.com\//, '').replace(/^@/, '').replace(/[/?#].*$/, '');
    case 'linkedin': return s.replace(/^https?:\/\/([a-z]+\.)?linkedin\.com\/in\//, '').replace(/[/?#].*$/, '');
    case 'email': return s.replace(/^mailto:/, '');
  }
}

/** Short hash of a normalised answer (16 hex chars is plenty for a 60-row file). */
export function hashTruth(v: string): string {
  return createHash('sha256').update(v).digest('hex').slice(0, 16);
}

export type Verdict = 'correct' | 'wrong' | 'missing' | 'unknown';

/**
 * correct: the answer is one of the known values. wrong: an answer that is not.
 * missing: known value, no answer. unknown: no known value, so the answer cannot be graded.
 */
export function grade(field: TruthField, got: string | undefined, truthHashes: string[]): Verdict {
  if (!truthHashes.length) return 'unknown';
  if (!got) return 'missing';
  return truthHashes.includes(hashTruth(normTruth(field, got))) ? 'correct' : 'wrong';
}
