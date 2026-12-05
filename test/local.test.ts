import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { localKey } from '../src/local/openalex.ts';
import { openalexProvider } from '../src/providers/research.ts';
import { normalizeQuery } from '../src/util/names.ts';
import type { PersonQuery } from '../src/types.ts';

/** A tiny local snapshot with the same tables local/build.sql writes. */
function snapshot(): string {
  const path = join(mkdtempSync(join(tmpdir(), 'openrich-local-')), 'openalex.sqlite');
  const db = new DatabaseSync(path);
  db.exec(`CREATE TABLE authors (key TEXT, id TEXT, name TEXT, orcid TEXT, works INTEGER, insts TEXT);
           CREATE TABLE institutions (id TEXT PRIMARY KEY, name TEXT, homepage TEXT);
           CREATE INDEX authors_key ON authors(key);`);
  const a = db.prepare('INSERT INTO authors VALUES (?, ?, ?, ?, ?, ?)');
  a.run('jane doe', 'A1', 'Jane Q. Doe', 'https://orcid.org/0000-0001-2345-6789', 40, 'I1|I2');
  a.run('jane doe', 'A9', 'Jane Doe', null, 3, 'I3');
  const i = db.prepare('INSERT INTO institutions VALUES (?, ?, ?)');
  i.run('I1', 'Old College', 'https://old.edu');
  i.run('I2', 'Big Name Institute', 'https://www.bni.ac.uk/');
  i.run('I3', 'Other University', 'https://other.edu');
  db.close();
  return path;
}

const path = snapshot();
const noFetch = (async () => {
  throw new Error('local mode must not call the network');
}) as typeof fetch;
const run = (q: PersonQuery) =>
  openalexProvider.run(normalizeQuery(q), { fetch: noFetch, env: { OPENRICH_OPENALEX: path }, log: () => {}, store: null as any });

test('localKey: first + last word, accents and punctuation removed', () => {
  assert.equal(localKey('José María  García-López'), 'jose garcialopez');
  assert.equal(localKey('Jane Q. Doe'), 'jane doe');
  assert.equal(localKey('Madonna'), null);
});

test('local openalex: matches by institution name or homepage, no network', async () => {
  const byName = await run({ name: 'Jane Doe', company: 'Big Name Institute' });
  assert.deepEqual(byName.map((f) => [f.field, f.value]), [
    ['company', 'Big Name Institute'],
    ['orcid', 'https://orcid.org/0000-0001-2345-6789'],
    ['profile', 'https://openalex.org/A1'],
  ]);
  assert.match(byName[0].evidence ?? '', /local/);
  const byDomain = await run({ name: 'Jane Doe', domain: 'bni.ac.uk' });
  assert.equal(byDomain[0]?.value, 'Big Name Institute');
  const other = await run({ name: 'Jane Doe', domain: 'other.edu' });
  assert.equal(other.find((f) => f.field === 'profile')?.value, 'https://openalex.org/A9');
});

test('local openalex: namesake at another place, or unknown name, returns []', async () => {
  assert.deepEqual(await run({ name: 'Jane Doe', domain: 'acme.com' }), []);
  assert.deepEqual(await run({ name: 'John Roe', domain: 'bni.ac.uk' }), []);
});
