import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  codebergProvider,
  cratesProvider,
  DEV_PROVIDERS,
  devtoProvider,
  dockerhubProvider,
  gitlabProvider,
  hackernewsProvider,
  handles,
  judge,
  keybaseProvider,
  launchpadProvider,
  metacpanProvider,
  npmProvider,
  rubygemsProvider,
  stackexchangeProvider,
} from '../src/providers/devplatforms.ts';
import { QuotaExceeded } from '../src/util/http.ts';
import { normalizeQuery } from '../src/util/names.ts';
import type { Finding, PersonQuery } from '../src/types.ts';

/** Fake fetch: first route whose substring is in the URL wins; anything else is a 404. Records URLs. */
function fakeFetch(routes: [string, unknown, number?][]) {
  const urls: string[] = [];
  const f = (async (input: string | URL) => {
    const url = String(input);
    urls.push(url);
    const r = routes.find(([k]) => url.includes(k));
    if (!r) return new Response('{"error":"not found"}', { status: 404 });
    return new Response(JSON.stringify(r[1]), { status: r[2] ?? 200 });
  }) as unknown as typeof fetch;
  return { f, urls };
}
const ctx = (f: typeof fetch, env: Record<string, string> = {}) => ({ fetch: f, env, log: () => {}, store: null as any });
const q = (x: PersonQuery): PersonQuery => ({ ...normalizeQuery(x), usernames: x.usernames, emailCandidates: x.emailCandidates });
const get = (fs: Finding[], field: string) => fs.filter((f) => f.field === field).map((f) => f.value);

test('DEV_PROVIDERS: unique ids, all free', () => {
  assert.equal(new Set(DEV_PROVIDERS.map((p) => p.id)).size, DEV_PROVIDERS.length);
  for (const p of DEV_PROVIDERS) assert.equal(p.kind, 'free');
});

test('handles: github first, dedupe, cap 3', () => {
  assert.deepEqual(handles({ github: 'Jane', usernames: ['jane', 'jd', 'x y', 'j2', 'j3'] }), ['Jane', 'jd', 'j2']);
  assert.deepEqual(handles({}), []);
});

test('judge: link back > name+company > name > nothing', () => {
  const base = q({ name: 'Jane Doe', domain: 'acme.com', github: 'janed' });
  assert.equal(judge(base, 'Someone Else', ['https://github.com/janed']), 0.9);
  assert.equal(judge(base, 'Someone Else', ['https://github.com/janedoe']), 0); // different login
  assert.equal(judge(base, 'Jane Doe', ['Engineer at Acme']), 0.75);
  assert.equal(judge(base, 'Jane Doe', ['hello']), 0.6);
  assert.equal(judge(base, 'John Doe', ['hello']), 0);
});

test('needs: only with the right inputs', () => {
  assert.equal(devtoProvider.needs({ name: 'Jane Doe' }), false);
  assert.equal(devtoProvider.needs({ usernames: ['jd'] }), true);
  assert.equal(cratesProvider.needs({ usernames: ['jd'] }), false);
  assert.equal(cratesProvider.needs({ github: 'jd' }), true);
  assert.equal(stackexchangeProvider.needs(q({ name: 'Jane Doe' })), false);
  assert.equal(stackexchangeProvider.needs(q({ name: 'Jane Doe', domain: 'acme.com' })), true);
  assert.equal(launchpadProvider.needs({ emailCandidates: ['a@b.c'] }), true);
  assert.equal(metacpanProvider.needs({}), false);
});

test('devto: verified github link -> 0.9 and field mapping', async () => {
  const { f } = fakeFetch([
    ['dev.to/api/users/by_username?url=jd', { username: 'jd', name: 'J', github_username: 'JaneD', twitter_username: 'jdx', website_url: 'https://jd.dev', summary: 'hi', location: 'Oslo' }],
  ]);
  const out = await devtoProvider.run(q({ name: 'Jane Doe', github: 'janed', usernames: ['janed', 'jd'] }), ctx(f));
  assert.deepEqual(get(out, 'profile'), ['https://dev.to/jd']);
  assert.deepEqual(get(out, 'twitter'), ['https://x.com/jdx']);
  assert.deepEqual(get(out, 'website'), ['https://jd.dev']);
  assert.ok(out.every((x) => x.confidence >= 0.8));
});

test('devto: same handle, different person -> []', async () => {
  const { f } = fakeFetch([['by_username', { username: 'jd', name: 'John Smith', github_username: 'other' }]]);
  assert.deepEqual(await devtoProvider.run(q({ name: 'Jane Doe', usernames: ['jd'] }), ctx(f)), []);
});

test('hackernews: name in about -> profile + personal email; work email at domain', async () => {
  const about = 'Jane Doe here. I work on payments at Acme.<p>jane [at] gmail [dot] com, jane@acme.com<p>https:&#x2F;&#x2F;janedoe.dev';
  const { f } = fakeFetch([['/v0/user/jd.json', { id: 'jd', about }]]);
  const out = await hackernewsProvider.run(q({ name: 'Jane Doe', domain: 'acme.com', usernames: ['jd'] }), ctx(f));
  assert.deepEqual(get(out, 'profile'), ['https://news.ycombinator.com/user?id=jd']);
  assert.deepEqual(get(out, 'personal_email'), ['jane@gmail.com']);
  assert.deepEqual(get(out, 'email'), ['jane@acme.com']);
  assert.deepEqual(get(out, 'website'), ['https://janedoe.dev']);
  assert.equal(out[0].confidence, 0.75);
});

test('hackernews: about without name or links -> []', async () => {
  const { f } = fakeFetch([['/v0/user/jd.json', { id: 'jd', about: 'I like Rust. I work at acme.com' }]]);
  assert.deepEqual(await hackernewsProvider.run(q({ name: 'Jane Doe', usernames: ['jd'] }), ctx(f)), []);
});

test('keybase: github lookup -> verified proofs at 0.9', async () => {
  const user = {
    basics: { username: 'jdk' },
    profile: { full_name: 'Jane Doe', location: 'Oslo', bio: 'b' },
    proofs_summary: {
      all: [
        { proof_type: 'github', service_url: 'https://github.com/janed', state: 1 },
        { proof_type: 'twitter', service_url: 'https://twitter.com/jdx', state: 1 },
        { proof_type: 'dns', service_url: 'http://janedoe.dev', state: 1 },
        { proof_type: 'hackernews', service_url: 'https://news.ycombinator.com/user?id=jd', state: 1 },
        { proof_type: 'reddit', service_url: 'https://reddit.com/user/old', state: 2 },
      ],
    },
  };
  const { f, urls } = fakeFetch([['lookup.json?github=janed', { them: [user] }]]);
  const out = await keybaseProvider.run(q({ github: 'janed', usernames: ['janed'] }), ctx(f));
  assert.match(urls[0], /github=janed/);
  assert.deepEqual(get(out, 'twitter'), ['https://x.com/jdx']);
  assert.deepEqual(get(out, 'website'), ['https://janedoe.dev']);
  assert.deepEqual(get(out, 'profile'), ['https://keybase.io/jdk', 'https://news.ycombinator.com/user?id=jd']);
  assert.deepEqual(get(out, 'name'), ['Jane Doe']);
  assert.ok(out.every((x) => x.confidence === 0.9));
});

test('keybase: twitter-proven account with another name -> []', async () => {
  const { f } = fakeFetch([['twitter=jd', { them: [{ basics: { username: 'x' }, profile: { full_name: 'Bob Roe' } }] }], ['lookup.json', { them: [] }]]);
  assert.deepEqual(await keybaseProvider.run(q({ name: 'Jane Doe', usernames: ['jd'] }), ctx(f)), []);
});

test('npm: email accepted when packages live under github.com/<login>', async () => {
  const pkg = (repo: string, maint: string, email: string) => ({ package: { links: { repository: repo }, maintainers: [{ username: maint, email }] } });
  const { f } = fakeFetch([['maintainer:janed', { objects: [pkg('git+https://github.com/janed/lib.git', 'janed', 'qwerty@hey.com')] }]]);
  const out = await npmProvider.run(q({ github: 'janed', domain: 'acme.com', usernames: ['janed'] }), ctx(f));
  assert.deepEqual(get(out, 'personal_email'), ['qwerty@hey.com']);
  assert.equal(out[0].confidence, 0.7);

  const other = fakeFetch([['maintainer:jd', { objects: [pkg('https://github.com/someone/x', 'jd', 'qwerty@hey.com')] }]]);
  assert.deepEqual(await npmProvider.run(q({ name: 'Jane Doe', usernames: ['jd'] }), ctx(other.f)), []);
});

test('crates: GitHub login maps to crates user', async () => {
  const { f } = fakeFetch([['/api/v1/users/janed', { user: { login: 'janed', name: 'Jane Doe', avatar: 'https://a/x.png', github_username_matches: true } }]]);
  const out = await cratesProvider.run(q({ github: 'janed' }), ctx(f));
  assert.deepEqual(get(out, 'name'), ['Jane Doe']);
  assert.deepEqual(get(out, 'profile'), ['https://crates.io/users/janed']);
});

test('rubygems: public email only with a gem repo link-back', async () => {
  const { f } = fakeFetch([
    ['profiles/janed.json', { handle: 'janed', email: 'jd@hey.com' }],
    ['owners/janed/gems.json', [{ source_code_uri: 'https://github.com/janed/gem' }]],
  ]);
  const out = await rubygemsProvider.run(q({ github: 'janed', usernames: ['janed'] }), ctx(f));
  assert.deepEqual(get(out, 'personal_email'), ['jd@hey.com']);
  const no = fakeFetch([['profiles/janed.json', { handle: 'janed', email: 'jd@hey.com' }], ['gems.json', []]]);
  assert.deepEqual(await rubygemsProvider.run(q({ github: 'janed', usernames: ['janed'] }), ctx(no.f)), []);
});

test('gitlab: name must match; token fetches full profile', async () => {
  const { f, urls } = fakeFetch([
    ['users?username=jd', [{ id: 7, username: 'jd', name: 'Jane Doe', web_url: 'https://gitlab.com/jd' }]],
    ['/users/7', { id: 7, username: 'jd', name: 'Jane Doe', web_url: 'https://gitlab.com/jd', organization: 'Acme', job_title: 'CTO', linkedin: 'janedoe', twitter: 'jdx', public_email: 'jane@acme.com' }],
  ]);
  const out = await gitlabProvider.run(q({ name: 'Jane Doe', domain: 'acme.com', usernames: ['jd'] }), ctx(f, { GITLAB_TOKEN: 't' }));
  assert.ok(urls.some((u) => u.endsWith('/users/7')));
  assert.deepEqual(get(out, 'title'), ['CTO']);
  assert.deepEqual(get(out, 'email'), ['jane@acme.com']);
  assert.deepEqual(get(out, 'linkedin'), ['https://www.linkedin.com/in/janedoe']);
  assert.equal(out[0].confidence, 0.75);
  const miss = fakeFetch([['users?username=jd', [{ id: 7, username: 'jd', name: 'Jim Dee' }]]]);
  assert.deepEqual(await gitlabProvider.run(q({ name: 'Jane Doe', usernames: ['jd'] }), ctx(miss.f)), []);
});

test('stackexchange: name + company accepted, bare name rejected, throttle -> QuotaExceeded', async () => {
  const items = [
    { display_name: 'Jane Doe', location: 'Berlin', website_url: '', about_me: 'Nothing here', link: 'https://so/1' },
    { display_name: 'Jane Doe', location: 'NYC', website_url: 'https://acme.com/team', link: 'https://so/2' },
  ];
  const { f } = fakeFetch([['inname=Jane%20Doe', { items, quota_remaining: 100 }]]);
  const out = await stackexchangeProvider.run(q({ name: 'Jane Doe', domain: 'acme.com' }), ctx(f));
  assert.deepEqual(get(out, 'profile'), ['https://so/2']);
  const bare = fakeFetch([['inname', { items: [items[0]] }]]);
  assert.deepEqual(await stackexchangeProvider.run(q({ name: 'Jane Doe', domain: 'acme.com' }), ctx(bare.f)), []);
  const thr = fakeFetch([['inname', { error_id: 502, error_name: 'throttle_violation' }, 400]]);
  await assert.rejects(stackexchangeProvider.run(q({ name: 'Jane Doe', domain: 'acme.com' }), ctx(thr.f)), QuotaExceeded);
});

test('metacpan: unique name with github profile; ambiguous bare names rejected', async () => {
  const a = (pid: string, gh?: string) => ({ _source: { name: 'Jane Doe', pauseid: pid, email: ['jane@cpan.org'], profile: gh ? [{ name: 'github', id: gh }] : [] } });
  const { f } = fakeFetch([['author/_search', { hits: { hits: [a('JD', 'janed'), a('JD2')] } }]]);
  const out = await metacpanProvider.run(q({ name: 'Jane Doe', github: 'janed' }), ctx(f));
  assert.deepEqual(get(out, 'profile'), ['https://metacpan.org/author/JD']);
  assert.deepEqual(get(out, 'personal_email'), ['jane@cpan.org']);
  const amb = fakeFetch([['author/_search', { hits: { hits: [a('JD'), a('JD2')] } }]]);
  assert.deepEqual(await metacpanProvider.run(q({ name: 'Jane Doe' }), ctx(amb.f)), []);
});

test('launchpad: getByEmail confirms an email when names match', async () => {
  const { f } = fakeFetch([['getByEmail&email=jane%40acme.com', { display_name: 'Jane Doe', web_link: 'https://launchpad.net/~jd', is_team: false }]]);
  const out = await launchpadProvider.run(q({ name: 'Jane Doe', emailCandidates: ['jane@acme.com'] }), ctx(f));
  assert.deepEqual(get(out, 'email'), ['jane@acme.com']);
  assert.equal(out[0].confidence, 0.85);
  const other = fakeFetch([['getByEmail', { display_name: 'Bob Roe', is_team: false }], ['findPerson', { entries: [] }]]);
  assert.deepEqual(await launchpadProvider.run(q({ name: 'Jane Doe', emailCandidates: ['jane@acme.com'] }), ctx(other.f)), []);
});

test('dockerhub + codeberg: link back to github wins over name', async () => {
  const d = fakeFetch([['hub.docker.com/v2/users/jd/', { username: 'jd', full_name: 'J', profile_url: 'https://janed.github.io/', type: 'User' }]]);
  const out = await dockerhubProvider.run(q({ name: 'Jane Doe', github: 'janed', usernames: ['jd'] }), ctx(d.f));
  assert.equal(out[0].confidence, 0.9);
  const c = fakeFetch([['codeberg.org/api/v1/users/jd', { login: 'jd', full_name: 'Not Her', html_url: 'https://codeberg.org/jd', email: 'jd@noreply.codeberg.org' }]]);
  assert.deepEqual(await codebergProvider.run(q({ name: 'Jane Doe', usernames: ['jd'] }), ctx(c.f)), []);
});
