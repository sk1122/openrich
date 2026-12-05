import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { slug } from '../util/names.ts';

/*
 * Local OpenAlex: a slice of the OpenAlex authors snapshot (people with an institution), built by
 * local/build.sh into ~/.openrich/openalex.sqlite. When the file exists, the openalex source reads it
 * instead of calling the API: no network, no rate limit.
 *
 * Tables (written by local/build.sql):
 *   authors(key, id, name, orcid, works, insts)   key = first + ' ' + last name, see localKey; insts = 'I1|I2'
 *   institutions(id, name, homepage)
 */

export interface LocalInstitution {
  id: string;
  display_name: string;
  homepage_url: string | null;
}
export interface LocalAuthor {
  id: string;
  display_name: string;
  orcid: string | null;
  works: number;
  institutions: LocalInstitution[];
}

export function localPath(env: Record<string, string | undefined>): string {
  return env.OPENRICH_OPENALEX ?? join(env.OPENRICH_HOME ?? join(homedir(), '.openrich'), 'openalex.sqlite');
}

/**
 * Lookup key: first and last word of the name, lowercased, accents and non-letters removed.
 * Must match the SQL in local/build.sql exactly.
 */
export function localKey(name: string): string | null {
  const words = name.replace(/[(),]/g, ' ').trim().split(/\s+/).filter(Boolean);
  if (words.length < 2) return null;
  const first = slug(words[0]);
  const last = slug(words[words.length - 1]);
  return first && last ? `${first} ${last}` : null;
}

const opened = new Map<string, DatabaseSync | null>();

/** The local database, or null when it was not built. Opened read-only, once per path. */
export function openLocal(env: Record<string, string | undefined>): DatabaseSync | null {
  if (env.OPENRICH_LOCAL === 'off') return null;
  const path = localPath(env);
  if (!opened.has(path)) opened.set(path, existsSync(path) ? new DatabaseSync(path, { readOnly: true }) : null);
  return opened.get(path)!;
}

/** Authors whose name has the same lookup key, most works first (at most 200). */
export function localAuthors(db: DatabaseSync, name: string): LocalAuthor[] {
  const key = localKey(name);
  if (!key) return [];
  const rows = db.prepare('SELECT id, name, orcid, works, insts FROM authors WHERE key = ? ORDER BY works DESC LIMIT 200').all(key) as any[];
  const inst = db.prepare('SELECT id, name, homepage FROM institutions WHERE id = ?');
  return rows.map((r) => ({
    id: `https://openalex.org/${r.id}`,
    display_name: r.name,
    orcid: r.orcid,
    works: Number(r.works),
    institutions: String(r.insts ?? '')
      .split('|')
      .filter(Boolean)
      .map((id) => inst.get(id) as any)
      .filter(Boolean)
      .map((i) => ({ id: `https://openalex.org/${i.id}`, display_name: i.name, homepage_url: i.homepage })),
  }));
}
