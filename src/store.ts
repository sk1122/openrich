import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import type { Finding, Quota } from './types.ts';

/** ~/.openrich/db.sqlite; keeps using ~/.enrich-router/ (the old name) if that is where an existing cache lives. */
function defaultPath(): string {
  const old = join(homedir(), '.enrich-router', 'db.sqlite');
  const cur = join(process.env.OPENRICH_HOME ?? join(homedir(), '.openrich'), 'db.sqlite');
  return !existsSync(cur) && existsSync(old) ? old : cur;
}

/**
 * Local-only storage: result cache, per-provider quota counters, learned email patterns per domain.
 * Never shared: a shared cache would turn this project into a data broker.
 */
export class Store {
  db: DatabaseSync;

  constructor(path = process.env.ENRICH_DB ?? defaultPath()) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS cache (
        provider TEXT NOT NULL, key TEXT NOT NULL, findings TEXT NOT NULL, ts INTEGER NOT NULL,
        PRIMARY KEY (provider, key));
      CREATE TABLE IF NOT EXISTS quota (
        provider TEXT NOT NULL, period TEXT NOT NULL, used INTEGER NOT NULL DEFAULT 0,
        exhausted INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (provider, period));
      CREATE TABLE IF NOT EXISTS patterns (
        domain TEXT NOT NULL, pattern TEXT NOT NULL, hits INTEGER NOT NULL DEFAULT 1,
        PRIMARY KEY (domain, pattern));
      CREATE TABLE IF NOT EXISTS domain_info (
        domain TEXT PRIMARY KEY, catch_all INTEGER, mx TEXT, ts INTEGER NOT NULL);
    `);
  }

  getCache(provider: string, key: string, maxAgeDays = 90): Finding[] | null {
    const row = this.db.prepare('SELECT findings, ts FROM cache WHERE provider = ? AND key = ?').get(provider, key) as
      | { findings: string; ts: number }
      | undefined;
    if (!row || Date.now() - row.ts > maxAgeDays * 86400_000) return null;
    return JSON.parse(row.findings);
  }

  setCache(provider: string, key: string, findings: Finding[]): void {
    this.db
      .prepare('INSERT OR REPLACE INTO cache (provider, key, findings, ts) VALUES (?, ?, ?, ?)')
      .run(provider, key, JSON.stringify(findings), Date.now());
  }

  static periodKey(q: Quota, now = new Date()): string {
    const ym = now.toISOString().slice(0, 7);
    return q.period === 'month' ? ym : now.toISOString().slice(0, 10);
  }

  quotaLeft(provider: string, q: Quota): number {
    const row = this.db
      .prepare('SELECT used, exhausted FROM quota WHERE provider = ? AND period = ?')
      .get(provider, Store.periodKey(q)) as { used: number; exhausted: number } | undefined;
    if (!row) return q.limit;
    if (row.exhausted) return 0;
    return Math.max(0, q.limit - row.used);
  }

  useQuota(provider: string, q: Quota, n = 1): void {
    this.db
      .prepare(
        'INSERT INTO quota (provider, period, used) VALUES (?, ?, ?) ON CONFLICT(provider, period) DO UPDATE SET used = used + excluded.used',
      )
      .run(provider, Store.periodKey(q), n);
  }

  markExhausted(provider: string, q: Quota): void {
    this.db
      .prepare(
        'INSERT INTO quota (provider, period, used, exhausted) VALUES (?, ?, 0, 1) ON CONFLICT(provider, period) DO UPDATE SET exhausted = 1',
      )
      .run(provider, Store.periodKey(q));
  }

  knownPattern(domain: string): string | null {
    const row = this.db
      .prepare('SELECT pattern FROM patterns WHERE domain = ? ORDER BY hits DESC LIMIT 1')
      .get(domain) as { pattern: string } | undefined;
    return row?.pattern ?? null;
  }

  learnPattern(domain: string, pattern: string): void {
    this.db
      .prepare(
        'INSERT INTO patterns (domain, pattern) VALUES (?, ?) ON CONFLICT(domain, pattern) DO UPDATE SET hits = hits + 1',
      )
      .run(domain, pattern);
  }

  getDomainInfo(domain: string): { catchAll: boolean | null; mx: string[] } | null {
    const row = this.db.prepare('SELECT catch_all, mx, ts FROM domain_info WHERE domain = ?').get(domain) as
      | { catch_all: number | null; mx: string; ts: number }
      | undefined;
    if (!row || Date.now() - row.ts > 30 * 86400_000) return null;
    return { catchAll: row.catch_all === null ? null : row.catch_all === 1, mx: JSON.parse(row.mx) };
  }

  setDomainInfo(domain: string, info: { catchAll: boolean | null; mx: string[] }): void {
    this.db
      .prepare('INSERT OR REPLACE INTO domain_info (domain, catch_all, mx, ts) VALUES (?, ?, ?, ?)')
      .run(domain, info.catchAll === null ? null : info.catchAll ? 1 : 0, JSON.stringify(info.mx), Date.now());
  }

  quotaReport(): { provider: string; period: string; used: number; exhausted: number }[] {
    return this.db.prepare('SELECT provider, period, used, exhausted FROM quota ORDER BY provider, period').all() as any;
  }
}
