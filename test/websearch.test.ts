import { test } from 'node:test';
import assert from 'node:assert/strict';
import { exaPeopleProvider, linkedinProfile, parallelSearchProvider, parseLinkedinTitle, taskFindings } from '../src/providers/websearch.ts';
import { Store } from '../src/store.ts';

const q = { name: 'Garry Tan', firstName: 'Garry', lastName: 'Tan', domain: 'ycombinator.com', company: 'Y Combinator' };
const ctx = (f: typeof fetch, env: Record<string, string> = {}) => ({ fetch: f, env, log: () => {}, store: new Store(':memory:') });

test('websearch: LinkedIn title and URL parsing', () => {
  assert.deepEqual(parseLinkedinTitle('Garry Tan - President & CEO - Y Combinator | LinkedIn'), { name: 'Garry Tan', headline: ['President & CEO', 'Y Combinator'] });
  assert.equal(linkedinProfile('https://uk.linkedin.com/in/GarryTan?trk=x'), 'https://www.linkedin.com/in/garrytan');
  assert.equal(linkedinProfile('https://www.linkedin.com/company/ycombinator'), null);
});

test('websearch: parallel keyless MCP hit, namesake rejected', async () => {
  const results = [
    { url: 'https://linkedin.com/in/garry-tan-dentist', title: 'Gary Tan - Dentist | LinkedIn', excerpts: ['Dentist in Ohio'] },
    { url: 'https://linkedin.com/in/Garrytan', title: 'Garry Tan - GStack | LinkedIn', excerpts: ['San Francisco, California, United States Contact Info\nPresident & CEO of Y Combinator'] },
  ];
  const f = (async (_u: string, init: any) => {
    const m = JSON.parse(init.body);
    if (!('id' in m)) return new Response(null, { status: 202 });
    const result = m.method === 'initialize' ? {} : { content: [{ type: 'text', text: JSON.stringify({ results }) }] };
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }), { headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
  const out = await parallelSearchProvider.run(q, ctx(f));
  assert.equal(out.find((x) => x.field === 'linkedin')?.value, 'https://www.linkedin.com/in/garrytan');
  assert.equal(out.find((x) => x.field === 'location')?.value, 'San Francisco, California, United States');
  const other = await parallelSearchProvider.run({ ...q, name: 'Jane Doe', firstName: 'Jane', lastName: 'Doe' }, ctx(f));
  assert.deepEqual(other, []);
});

test('websearch: exa people result mapping and quota error', async () => {
  const ok = (async () => new Response(JSON.stringify({ results: [{ url: 'https://www.linkedin.com/in/garrytan', title: 'Garry Tan - President & CEO - Y Combinator | LinkedIn', text: 'Y Combinator', image: 'https://img/x.jpg' }] }))) as unknown as typeof fetch;
  const out = await exaPeopleProvider.run(q, ctx(ok, { EXA_API_KEY: 'k' }));
  assert.equal(out.find((x) => x.field === 'title')?.value, 'President & CEO - Y Combinator');
  const broke = (async () => new Response(JSON.stringify({ error: 'x', tag: 'NO_MORE_CREDITS' }), { status: 402 })) as unknown as typeof fetch;
  await assert.rejects(exaPeopleProvider.run(q, ctx(broke, { EXA_API_KEY: 'k' })), /exa HTTP 402/);
});

test('websearch: parallel task basis confidence, AI email stays below threshold, other-domain email dropped', () => {
  const out = taskFindings(q, {
    content: { work_email: 'garry@ycombinator.com', linkedin_url: 'https://linkedin.com/in/garrytan', job_title: 'President & CEO', company: 'Y Combinator', location: 'San Francisco' },
    basis: [{ field: 'work_email', confidence: 'high' }, { field: 'job_title', confidence: 'high' }, { field: 'location', confidence: 'low' }],
  });
  assert.equal(out.find((x) => x.field === 'email')?.confidence, 0.7);
  assert.equal(out.find((x) => x.field === 'title')?.confidence, 0.85);
  assert.equal(out.find((x) => x.field === 'location')?.confidence, 0.35);
  assert.equal(taskFindings(q, { content: { work_email: 'g@gmail.com' }, basis: [] }).length, 0);
});
