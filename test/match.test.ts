import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CLAIMED, LINKED, linksBack, sameName } from '../src/util/match.ts';
import { githubProvider } from '../src/providers/github.ts';
import { fromLinkedinHit, NAME_ONLY_UNIQUE, pickLinkedin } from '../src/providers/websearch.ts';
import { normalizeQuery } from '../src/util/names.ts';
import { Store } from '../src/store.ts';

const html = (body: string) => new Response(body, { headers: { 'content-type': 'text/html' } });
const json = (v: unknown) => new Response(JSON.stringify(v), { headers: { 'content-type': 'application/json' } });

test('match: a handle-style display name is not the person', () => {
  assert.equal(sameName('YannLeCun25', 'Yann LeCun'), false);
  assert.equal(sameName('Yann LeCun', 'Yann LeCun'), true);
});

test('match: backlink found only for the exact account', async () => {
  const f = (async () => html('<a href="https://github.com/ylecun">code</a>')) as typeof fetch;
  assert.equal(await linksBack(f, 'https://yann.example', 'github.com/ylecun'), true);
  assert.equal(await linksBack(f, 'https://yann.example', 'github.com/ylecun2'), false); // prefix is not a match
  assert.equal(await linksBack(f, 'https://yann.example', 'github.com/YannLeCun25'), false);
  assert.equal(await linksBack((async () => { throw new Error('down'); }) as typeof fetch, 'https://x.example', 'github.com/a'), false);
  assert.equal(await linksBack(f, null, 'github.com/ylecun'), false);
});

/** GitHub API mock: commit search empty, user search finds one account, its blog is `site`. */
function githubMock(login: string, siteHtml: string): typeof fetch {
  return (async (url: string) => {
    const u = String(url);
    if (u.includes('/search/commits')) return json({ items: [] });
    if (u.includes('/search/users')) return json({ items: [{ login }] });
    if (u.endsWith(`/users/${login}`)) return json({ login, html_url: `https://github.com/${login}`, name: 'Yann LeCun', company: 'AMI Labs | NYU', blog: 'http://yann.example' });
    if (u.startsWith('http://yann.example')) return html(siteHtml);
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
}
const ctx = (f: typeof fetch) => ({ fetch: f, env: {}, log: () => {}, store: new Store(':memory:') });
const q = normalizeQuery({ name: 'Yann LeCun', domain: 'nyu.edu' });

test('github: copycat with copied name, company and website stays claimed (below confident)', async () => {
  const out = await githubProvider.run(q, ctx(githubMock('YannLeCun25', '<a href="https://github.com/ylecun">GitHub</a>')));
  const gh = out.find((f) => f.field === 'github')!;
  assert.equal(gh.value, 'https://github.com/YannLeCun25');
  assert.equal(gh.confidence, CLAIMED);
  assert.ok(gh.confidence < 0.8);
});

test('github: the person\'s own site linking back makes it linked', async () => {
  const out = await githubProvider.run(q, ctx(githubMock('ylecun', '<a href="https://github.com/ylecun">GitHub</a>')));
  assert.equal(out.find((f) => f.field === 'github')!.confidence, LINKED);
});

test('linkedin search hit: name only is dropped; name + company is claimed', () => {
  const jq = normalizeQuery({ name: 'Patrick Redmond', domain: 'nuance.com' });
  const url = 'https://www.linkedin.com/in/patrick-redmond-nyc';
  assert.deepEqual(fromLinkedinHit(jq, url, 'Patrick Redmond - Sales - Acme | LinkedIn', 'New York', 'parallel-search', 0.8), []);
  const hit = fromLinkedinHit(jq, url, 'Patrick Redmond - Engineer - Nuance | LinkedIn', '', 'parallel-search', 0.8);
  assert.equal(hit.find((f) => f.field === 'linkedin')!.confidence, CLAIMED);
});

test('linkedin pick: a unique name-only profile is kept low; two namesakes are dropped', () => {
  const jq = normalizeQuery({ name: 'Patrick Redmond', domain: 'nuance.com' });
  const a = { url: 'https://www.linkedin.com/in/patrick-redmond-1', title: 'Patrick Redmond - Sales | LinkedIn', text: '' };
  const b = { url: 'https://www.linkedin.com/in/patrick-redmond-nyc', title: 'Patrick Redmond - Banker | LinkedIn', text: '' };
  const other = { url: 'https://www.linkedin.com/in/someone', title: 'Someone Else - Nuance | LinkedIn', text: '' };
  assert.equal(pickLinkedin(jq, [a, other], 'parallel-search', 0.8).find((f) => f.field === 'linkedin')!.confidence, NAME_ONLY_UNIQUE);
  assert.deepEqual(pickLinkedin(jq, [a, b], 'parallel-search', 0.8), []);
  const withCompany = { ...b, title: 'Patrick Redmond - Engineer - Nuance | LinkedIn' };
  assert.equal(pickLinkedin(jq, [a, withCompany], 'parallel-search', 0.8)[0].value, withCompany.url);
});
