import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  blueskyProvider,
  humansTxtProvider,
  libravatarProvider,
  mastodonProvider,
  npub,
  parseHumansTxt,
  parseTeamPage,
  teamPageProvider,
  wkdHash,
  wkdProvider,
  zbase32,
} from '../src/providers/social.ts';
import { normalizeQuery } from '../src/util/names.ts';
import type { PersonQuery, ProviderContext } from '../src/types.ts';

type Route = { status?: number; body: string | Uint8Array; type?: string };

/** Fake fetch: exact URL or URL-prefix routes; everything else is a 404. Records calls. */
function fakeCtx(routes: Record<string, Route>): ProviderContext & { calls: string[] } {
  const calls: string[] = [];
  const f = async (input: string | URL | Request) => {
    const url = String(input);
    calls.push(url);
    const key = Object.keys(routes).find((k) => url === k || url.startsWith(k));
    const r = key ? routes[key] : { status: 404, body: 'not found', type: 'text/html' };
    const res = new Response(r.body as BodyInit, { status: r.status ?? 200, headers: { 'content-type': r.type ?? 'text/html' } });
    Object.defineProperty(res, 'url', { value: url });
    return res;
  };
  return { fetch: f as typeof fetch, env: {}, log: () => {}, store: null as any, calls };
}

const q = (x: PersonQuery) => normalizeQuery(x);

test('z-base-32 and WKD hash: known vectors', () => {
  assert.equal(zbase32(new Uint8Array([])), '');
  assert.equal(zbase32(new Uint8Array([0])), 'yy');
  // draft-koch-openpgp-webkey-service example: Joe.Doe@Example.ORG
  assert.equal(wkdHash('Joe.Doe'), 'iy9q119eutrkn8s1mk4r39qejnbu3n5q');
});

test('npub bech32 encoding', () => {
  assert.equal(npub('3bf0c63fcb93463407af97a5e5ee64fa883d107ef9e558472c4eb9aaaefa459d'), 'npub180cvv07tjdrrgpa0j7j7tmnyl2yr6yr7l8j4s3evf6u64th6gkwsyjh6w6');
});

const TEAM_HTML = `<html><head><title>Team</title><style>.x{}</style></head><body>
<section class="team">
  <div class="card"><img src="a.jpg"><h3>John Smith</h3><p>Head of Sales</p>
    <a href="mailto:john.smith@acme.com">Email</a> <a href="https://www.linkedin.com/in/john-smith-12345/">in</a></div>
  <div class="card"><img src="b.jpg"><h3>Jane Doe</h3><p>Chief Technology Officer</p>
    <a href="mailto:jane@acme.com">Email</a> <a href="https://www.linkedin.com/in/janedoe/">LinkedIn</a></div>
  <div class="card"><h3>Bob Lee</h3><p>Office Dog Walker &amp; Founder</p><a href="mailto:hello@acme.com">x</a></div>
</section>
<script>var name = "Jane Doe CEO";</script>
</body></html>`;

test('team page: title next to the name, own mailto and LinkedIn, not the neighbour\'s', () => {
  const card = parseTeamPage(TEAM_HTML, q({ name: 'Jane Doe', domain: 'acme.com' }));
  assert.deepEqual(card, {
    title: 'Chief Technology Officer',
    titleConfidence: 0.7,
    email: 'jane@acme.com',
    linkedin: 'https://www.linkedin.com/in/janedoe/',
  });
  // Shared inbox is not the person's email.
  const bob = parseTeamPage(TEAM_HTML, q({ name: 'Bob Lee', domain: 'acme.com' }));
  assert.equal(bob?.title, 'Office Dog Walker & Founder');
  assert.equal(bob?.email, undefined);
});

test('team page: inline "Name, Title" and "Name | Title" forms', () => {
  assert.equal(parseTeamPage('<ul><li>Jane Doe, Co-founder &amp; CEO</li><li>Al Bo, CTO</li></ul>', q({ name: 'Jane Doe' }))?.title, 'Co-founder & CEO');
  assert.equal(parseTeamPage('<p>Jane Doe | VP Engineering</p>', q({ name: 'Jane Doe' }))?.title, 'VP Engineering');
});

test('team page provider: finds the person, follows an about-page link to the team page', async () => {
  const ctx = fakeCtx({
    'https://acme.com/about': { body: '<p>Meet everyone on our <a href="/company/crew">team page</a>.</p>' },
    'https://acme.com/company/crew': { body: TEAM_HTML },
  });
  const got = await teamPageProvider.run(q({ name: 'Jane Doe', domain: 'acme.com' }), ctx);
  assert.deepEqual(
    got.map((f) => [f.field, f.value, f.confidence]),
    [
      ['title', 'Chief Technology Officer', 0.7],
      ['email', 'jane@acme.com', 0.85],
      ['linkedin', 'https://www.linkedin.com/in/janedoe/', 0.8],
    ],
  );
  assert.ok(ctx.calls.length <= 6);
});

test('team page provider: person not on the page returns []', async () => {
  const ctx = fakeCtx({ 'https://acme.com/team': { body: TEAM_HTML } });
  assert.deepEqual(await teamPageProvider.run(q({ name: 'Mary Major', domain: 'acme.com' }), ctx), []);
  // Same first name, different last name: still nothing.
  assert.deepEqual(await teamPageProvider.run(q({ name: 'Jane Smithers', domain: 'acme.com' }), ctx), []);
});

const HUMANS = `/* TEAM */
\tChef:Juanjo Bernabeu
\tContact: juanjo [at] acme.com
\tTwitter: @juanjob
\tFrom:Barcelona, Spain

\tUI developer: Maria Macias
\tContact: hello [at] acme.com
\tTwitter: @maria_ux
`;

test('humans.txt: role, contact, twitter, location from the person block', async () => {
  assert.deepEqual(parseHumansTxt(HUMANS, 'Juanjo Bernabeu'), {
    title: 'Chef',
    email: 'juanjo@acme.com',
    twitter: 'https://x.com/juanjob',
    location: 'Barcelona, Spain',
  });
  const ctx = fakeCtx({ 'https://acme.com/humans.txt': { body: HUMANS, type: 'text/plain' } });
  const maria = await humansTxtProvider.run(q({ name: 'Maria Macias', domain: 'acme.com' }), ctx);
  assert.deepEqual(maria.map((f) => f.field), ['title', 'twitter']); // hello@ is not hers
  assert.deepEqual(await humansTxtProvider.run(q({ name: 'Jane Doe', domain: 'acme.com' }), ctx), []);
});

test('bluesky: company-domain handle accepted; name-only match without company rejected', async () => {
  const actors = [
    { handle: 'jane.bsky.social', displayName: 'Jane Doe', description: 'Cat person' },
    { handle: 'jane.acme.com', displayName: 'J. Doe', description: '', avatar: 'https://cdn/a.jpg' },
  ];
  const ctx = fakeCtx({ 'https://public.api.bsky.app/': { body: JSON.stringify({ actors }), type: 'application/json' } });
  const got = await blueskyProvider.run(q({ name: 'Jane Doe', domain: 'acme.com' }), ctx);
  assert.equal(got[0].value, 'https://bsky.app/profile/jane.acme.com');
  assert.equal(got[0].confidence, 0.9);
  assert.ok(!got.some((f) => f.field === 'website')); // company subdomain is not her website

  const ctx2 = fakeCtx({ 'https://public.api.bsky.app/': { body: JSON.stringify({ actors: [actors[0]] }), type: 'application/json' } });
  assert.deepEqual(await blueskyProvider.run(q({ name: 'Jane Doe', domain: 'acme.com' }), ctx2), []);
});

test('mastodon: display name match needs a verified link to a known site', async () => {
  const acct = (verified: string | null) => ({
    accounts: [{ display_name: 'Jane Doe', url: 'https://mastodon.social/@jd', note: '<p>hi</p>', fields: [{ name: 'Web', value: '<a href="https://acme.com">acme.com</a>', verified_at: verified }] }],
  });
  const run = (v: string | null) =>
    mastodonProvider.run(q({ name: 'Jane Doe', domain: 'acme.com' }), fakeCtx({ 'https://mastodon.social/api/v2/search': { body: JSON.stringify(acct(v)), type: 'application/json' } }));
  assert.equal((await run('2024-01-01T00:00:00Z'))[0].confidence, 0.85);
  assert.deepEqual(await run(null), []);
});

function keyFor(uid: string): Uint8Array {
  const u = Buffer.from(uid);
  return Buffer.concat([Buffer.from([0xc6, 3, 4, 0, 0]), Buffer.from([0xcd, u.length]), u]);
}

test('wkd: key for the exact address and person -> 0.9; key for someone else -> []', async () => {
  const url = `https://openpgpkey.acme.com/.well-known/openpgpkey/acme.com/hu/${wkdHash('jane')}`;
  const hit = fakeCtx({ [url]: { body: keyFor('Jane Doe <jane@acme.com>'), type: 'application/octet-stream' } });
  const got = await wkdProvider.run(q({ name: 'Jane Doe', emailCandidates: ['jane@acme.com'] }), hit);
  assert.deepEqual(got.map((f) => [f.field, f.value, f.confidence]), [['email', 'jane@acme.com', 0.9], ['name', 'Jane Doe', 0.8]]);

  const other = fakeCtx({ [url]: { body: keyFor('Jane Roe <jane@acme.com>'), type: 'application/octet-stream' } });
  assert.deepEqual(await wkdProvider.run(q({ name: 'Jane Doe', emailCandidates: ['jane@acme.com'] }), other), []);

  // Catch-all web server answering 200 HTML for every path is not a key.
  const html = fakeCtx({ 'https://acme.com/': { body: '<html>home</html>' } });
  assert.deepEqual(await wkdProvider.run(q({ name: 'Jane Doe', emailCandidates: ['jane@acme.com'] }), html), []);
});

test('libravatar: 404 is a miss; network error is a miss, not a throw', async () => {
  assert.deepEqual(await libravatarProvider.run(q({ name: 'Jane Doe', email: 'jane@acme.com' }), fakeCtx({})), []);
  const broken: ProviderContext = { fetch: (async () => { throw new TypeError('fetch failed'); }) as typeof fetch, env: {}, log: () => {}, store: null as any };
  assert.deepEqual(await libravatarProvider.run(q({ name: 'Jane Doe', email: 'jane@acme.com' }), broken), []);
});
