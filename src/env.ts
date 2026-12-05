import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** Where an installed openrich keeps its keys (.env) and cache (db.sqlite). */
export const CONFIG_DIR = process.env.OPENRICH_HOME ?? join(homedir(), '.openrich');
export const HOME_ENV = join(CONFIG_DIR, '.env');

/**
 * Load KEY=value lines from ./.env (a project folder) and then ~/.openrich/.env (an installed CLI),
 * never overriding real environment variables or an earlier file. Imported first by the CLI so every
 * module (e.g. the User-Agent in util/http.ts) sees the values.
 */
for (const file of ['.env', HOME_ENV]) {
  if (!existsSync(file)) continue;
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}

/** Where `openrich login` saves a token: ./.env when this folder has one (a clone), else ~/.openrich/.env. */
export function envFileForWrite(): string {
  return existsSync('.env') ? '.env' : HOME_ENV;
}
