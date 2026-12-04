import { test } from 'node:test';
import assert from 'node:assert/strict';
import { googleKgProvider, wikidataProvider, wikipediaProvider } from '../src/providers/knowledge.ts';
import { normalizeQuery } from '../src/util/names.ts';
import type { Finding, PersonQuery, ProviderContext } from '../src/types.ts';

// ---- fake Wikimedia: Jane Doe (Q1, founder of Acme Q100) and a namesake Jane Doe (Q2, works at Globex Q200) ----

const item = (id: string) => ({ value: { 'entity-type': 'item', id } });
const str = (v: string) => ({ value: v });
const claim = (dv: any, extra: any = {}) => ({ mainsnak: { datavalue: dv }, rank: 'normal', ...extra });

const ENTITIES: Record<string, any> = {
  Q1: {
    id: 'Q1',
    labels: { en: { value: 'Jane Doe' } },
    descriptions: { en: { value: 'American entrepreneur' } },
    sitelinks: { enwiki: { title: 'Jane Doe (businesswoman)' } },
    claims: {
      P31: [claim(item('Q5'))],
      P106: [claim(item('Q300'))],
      P39: [claim(item('Q301'), { qualifiers: { P582: [{ datavalue: str('+2010') }] } }), claim(item('Q302'))],
      P2037: [claim(str('janedoe'))],
      P2002: [claim(str('jdoe'))],
      P6634: [claim(str('jane-doe'))],
      P856: [claim(str('https://janedoe.example/'))],
      P496: [claim(str('0000-0001-2345-6789'))],
      P18: [claim(str('Old photo.jpg')), claim(str('Jane Doe 2020.jpg'), { rank: 'preferred' })],
    },
  },
  Q2: {
    id: 'Q2',
    labels: { en: { value: 'Jane Doe' } },
    descriptions: { en: { value: 'British chemist' } },
    sitelinks: {},
    claims: { P31: [claim(item('Q5'))], P108: [claim(item('Q200'))] },
  },
  // Not a human: a film titled "Jane Doe".
  Q3: { id: 'Q3', labels: { en: { value: 'Jane Doe' } }, claims: { P31: [claim(item('Q11424'))] } },
};
const LABELS: Record<string, string> = { Q100: 'Acme', Q200: 'Globex', Q300: 'entrepreneur', Q301: 'intern', Q302: 'chief executive officer' };

function wikimedia(opts: { search?: string[]; led?: Record<string, string[]> } = {}) {
  const calls: string[] = [];
  const f = (async (input: string | URL) => {
    const url = new URL(String(input));
    calls.push(url.toString());
    const p = url.searchParams;
    let body: any = null;
    if (url.host === 'www.wikidata.org' && p.get('action') === 'wbsearchentities') {
      body = { search: (opts.search ?? ['Q1', 'Q2', 'Q3']).map((id) => ({ id, label: 'Jane Doe' })) };
    } else if (url.host === 'www.wikidata.org' && p.get('action') === 'wbgetentities') {
      const ids = p.get('ids')!.split('|');
      const entities: Record<string, any> = {};
      for (const id of ids) entities[id] = p.get('props') === 'labels' ? { id, labels: LABELS[id] ? { en: { value: LABELS[id] } } : {} } : ENTITIES[id];
      body = { entities };
    } else if (url.host === 'www.wikidata.org' && p.get('list') === 'search') {
      const qid = p.get('srsearch')!.match(/P112=(Q\d+)/)![1];
      const led = opts.led ?? { Q1: ['Q100'] };
      body = { query: { search: (led[qid] ?? []).map((title) => ({ title })) } };
    } else if (url.host === 'en.wikipedia.org') {
      body = {
        type: 'standard',
        title: 'Jane Doe (businesswoman)',
        extract: 'Jane Q. Doe Jr. is an American entrepreneur. She co-founded Acme in 2010.',
        content_urls: { desktop: { page: 'https://en.wikipedia.org/wiki/Jane_Doe_(businesswoman)' } },
        originalimage: { source: 'https://upload.wikimedia.org/x/Jane.jpg?utm_source=en.wikipedia.org' },
      };
    }
    return new Response(body ? JSON.stringify(body) : '', { status: body ? 200 : 404 });
  }) as typeof fetch;
  return { f, calls };
}

const ctxOf = (f: typeof fetch, env: Record<string, string> = {}): ProviderContext => ({ fetch: f, env, log: () => {}, store: null as any });
const get = (out: Finding[], field: string) => out.filter((x) => x.field === field).map((x) => x.value);
const q = (x: PersonQuery) => normalizeQuery(x);

test('wikidata: company link via founded-by picks the right namesake and maps fields', async () => {
  const { f } = wikimedia();
  const out = await wikidataProvider.run(q({ name: 'Jane Doe', domain: 'acme.com' }), ctxOf(f));
  assert.deepEqual(get(out, 'profile'), ['https://www.wikidata.org/wiki/Q1']);
  assert.deepEqual(get(out, 'company'), ['Acme']);
  assert.deepEqual(get(out, 'title'), ['chief executive officer'], 'current position, not the ended one');
  assert.deepEqual(get(out, 'github'), ['https://github.com/janedoe']);
  assert.deepEqual(get(out, 'twitter'), ['https://x.com/jdoe']);
  assert.deepEqual(get(out, 'linkedin'), ['https://www.linkedin.com/in/jane-doe']);
  assert.deepEqual(get(out, 'website'), ['https://janedoe.example/']);
  assert.deepEqual(get(out, 'orcid'), ['https://orcid.org/0000-0001-2345-6789']);
  assert.deepEqual(get(out, 'photo'), ['https://commons.wikimedia.org/wiki/Special:FilePath/Jane_Doe_2020.jpg'], 'preferred rank first');
  assert.deepEqual(get(out, 'bio'), ['American entrepreneur']);
  assert.equal(out.find((x) => x.field === 'company')!.confidence, 0.85);
});

test('wikidata: employer (P108) match picks the other namesake', async () => {
  const { f } = wikimedia();
  const out = await wikidataProvider.run(q({ name: 'Jane Doe', company: 'Globex Inc' }), ctxOf(f));
  assert.deepEqual(get(out, 'profile'), ['https://www.wikidata.org/wiki/Q2']);
  assert.deepEqual(get(out, 'company'), ['Globex']);
});

test('wikidata: namesakes at other companies give nothing', async () => {
  const { f } = wikimedia();
  assert.deepEqual(await wikidataProvider.run(q({ name: 'Jane Doe', domain: 'initech.com' }), ctxOf(f)), []);
});

test('wikidata: different name never matches', async () => {
  const { f } = wikimedia();
  assert.deepEqual(await wikidataProvider.run(q({ name: 'John Doe', domain: 'acme.com' }), ctxOf(f)), []);
});

test('wikidata: name alone needs exactly one human, at lower confidence', async () => {
  const two = wikimedia();
  assert.deepEqual(await wikidataProvider.run(q({ name: 'Jane Doe' }), ctxOf(two.f)), [], 'two humans: ambiguous');
  const one = wikimedia({ search: ['Q1', 'Q3'] });
  const out = await wikidataProvider.run(q({ name: 'Jane Doe' }), ctxOf(one.f));
  assert.deepEqual(get(out, 'profile'), ['https://www.wikidata.org/wiki/Q1']);
  assert.equal(out.find((x) => x.field === 'profile')!.confidence, 0.6);
  assert.ok(!one.calls.some((u) => u.includes('list=search')), 'no reverse lookup without a company');
});

test('wikipedia: summary of the matched person; shares the Wikidata lookup', async () => {
  const { f, calls } = wikimedia();
  const ctx = ctxOf(f);
  const query = q({ name: 'Jane Doe', domain: 'acme.com' });
  await wikidataProvider.run(query, ctx);
  const before = calls.length;
  const out = await wikipediaProvider.run(query, ctx);
  assert.equal(calls.length - before, 1, 'only the summary request');
  assert.deepEqual(get(out, 'profile'), ['https://en.wikipedia.org/wiki/Jane_Doe_(businesswoman)']);
  assert.deepEqual(get(out, 'bio'), ['Jane Q. Doe Jr. is an American entrepreneur.']);
  assert.deepEqual(get(out, 'photo'), ['https://upload.wikimedia.org/x/Jane.jpg']);
});

test('wikipedia: falls back to the article text naming the company', async () => {
  const { f } = wikimedia({ led: {} });
  const out = await wikipediaProvider.run(q({ name: 'Jane Doe', company: 'Acme' }), ctxOf(f));
  assert.deepEqual(get(out, 'profile'), ['https://en.wikipedia.org/wiki/Jane_Doe_(businesswoman)']);
  assert.equal(out[0].evidence, 'article mentions the company');
});

test('wikipedia: no company link, no output', async () => {
  const { f } = wikimedia();
  assert.deepEqual(await wikipediaProvider.run(q({ name: 'Jane Doe', domain: 'initech.com' }), ctxOf(f)), []);
});

// ---- Google Knowledge Graph ----

function kg(results: any[]) {
  let url = '';
  const f = (async (input: string | URL) => {
    url = String(input);
    return new Response(JSON.stringify({ itemListElement: results.map((result) => ({ result, resultScore: 100 })) }), { status: 200 });
  }) as typeof fetch;
  return { f, url: () => url };
}

test('google-kg: match on name + company in description', async () => {
  const k = kg([
    { '@id': 'kg:/m/1', name: 'Jane Doe', description: 'Chemist', detailedDescription: { articleBody: 'Jane Doe is a chemist at Globex.' } },
    {
      '@id': 'kg:/m/2',
      name: 'Jane Doe',
      description: 'Businesswoman',
      url: 'https://janedoe.example/',
      detailedDescription: { articleBody: 'Jane Doe is the co-founder of Acme. She lives in Ohio.', url: 'https://en.wikipedia.org/wiki/Jane_Doe' },
    },
  ]);
  const out = await googleKgProvider.run(q({ name: 'Jane Doe', domain: 'acme.com' }), ctxOf(k.f, { GOOGLE_KG_API_KEY: 'k' }));
  assert.match(k.url(), /types=Person/);
  assert.deepEqual(get(out, 'bio'), ['Jane Doe is the co-founder of Acme.']);
  assert.deepEqual(get(out, 'website'), ['https://janedoe.example/']);
  assert.deepEqual(get(out, 'profile'), ['https://en.wikipedia.org/wiki/Jane_Doe']);
});

test('google-kg: namesake at another company gives nothing', async () => {
  const k = kg([{ name: 'Jane Doe', description: 'Chemist', detailedDescription: { articleBody: 'Jane Doe is a chemist at Globex.' } }]);
  assert.deepEqual(await googleKgProvider.run(q({ name: 'Jane Doe', domain: 'acme.com' }), ctxOf(k.f, { GOOGLE_KG_API_KEY: 'k' })), []);
});

test('needs()', () => {
  assert.equal(wikidataProvider.needs(q({ name: 'Jane Doe' })), true);
  assert.equal(wikipediaProvider.needs(q({ name: 'Jane Doe' })), false);
  assert.equal(googleKgProvider.needs(q({ name: 'Jane Doe', company: 'Acme' })), true);
  assert.equal(googleKgProvider.needs(q({ domain: 'acme.com' })), false);
});
