import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.ts';
import { QuotaExceeded } from '../src/util/http.ts';
import type { PersonQuery, Provider } from '../src/types.ts';
import * as F from '../src/providers/finders.ts';

// No real waiting in tests.
F.timing.sleep = async () => {};

type Handler = (url: string, init: any) => { status?: number; body: unknown } | Response;
const fake = (h: Handler) => (async (u: string, init: any = {}) => {
  const r = h(String(u), init);
  if (r instanceof Response) return r;
  return new Response(typeof r.body === 'string' ? r.body : JSON.stringify(r.body), { status: r.status ?? 200 });
}) as unknown as typeof fetch;
const ctx = (f: typeof fetch, env: Record<string, string>, logs: string[] = []) => ({ fetch: f, env, log: (m: string) => { logs.push(m); }, store: new Store(':memory:') });
const q: PersonQuery = { name: 'Jane Doe', firstName: 'Jane', lastName: 'Doe', domain: 'acme.com' };
const get = (out: { field: string; value: string; confidence: number }[], field: string) => out.find((x) => x.field === field);
const quota = (p: Provider, env: Record<string, string>, h: Handler) => assert.rejects(p.run(q, ctx(fake(h), env)), QuotaExceeded);

test('finders: export list, ids unique, all free-tier with key and quota', () => {
  const ids = F.FINDER_PROVIDERS.map((p) => p.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const p of F.FINDER_PROVIDERS) {
    assert.equal(p.kind, 'free-tier');
    assert.ok(p.keyEnv && p.quota && p.quota.limit > 0, p.id);
  }
  // finders do not run when the email is already known (diffbot is an enricher and may)
  assert.equal(F.tombaProvider.needs({ ...q, email: 'x@acme.com' }), false);
  assert.equal(F.tombaProvider.needs(q), true);
});

test('tomba: hit with extras, miss, quota', async () => {
  const env = { TOMBA_KEY: 'k', TOMBA_SECRET: 's' };
  const hit = await F.tombaProvider.run(q, ctx(fake((u, init) => {
    assert.match(u, /^https:\/\/api\.tomba\.io\/v1\/email-finder\?domain=acme\.com&first_name=Jane&last_name=Doe/);
    assert.equal(init.headers['X-Tomba-Key'], 'k');
    assert.equal(init.headers['X-Tomba-Secret'], 's');
    return { body: { data: { email: 'Jane@Acme.com', score: 97, verification: { status: 'valid' }, position: 'CTO', linkedin: 'https://www.linkedin.com/in/jane', country: 'US' } } };
  }), env));
  assert.equal(get(hit, 'email')?.value, 'jane@acme.com');
  assert.equal(get(hit, 'email')?.confidence, 0.88);
  assert.equal(get(hit, 'title')?.value, 'CTO');
  const risky = await F.tombaProvider.run(q, ctx(fake(() => ({ body: { data: { email: 'jane@acme.com', accept_all: true, verification: { status: 'accept_all' } } } })), env));
  assert.equal(get(risky, 'email')?.confidence, 0.5);
  assert.deepEqual(await F.tombaProvider.run(q, ctx(fake(() => ({ body: { data: { email: null } } })), env)), []);
  await quota(F.tombaProvider, env, () => ({ status: 429, body: { errors: { message: 'limit' } } }));
});

test('snov: oauth, async start + poll, hit / miss / not_enough_credits', async () => {
  const run = async (id: string, results: unknown[]) => {
    const seen: string[] = [];
    let i = 0;
    const out = await F.snovProvider.run(q, ctx(fake((u, init) => {
      seen.push(`${init.method ?? 'GET'} ${new URL(u).pathname}`);
      if (u.endsWith('/v1/oauth/access_token')) {
        assert.match(init.body, /grant_type=client_credentials/);
        return { body: { access_token: 'tok', token_type: 'Bearer', expires_in: 3600 } };
      }
      assert.equal(init.headers.authorization, 'Bearer tok');
      if (u.endsWith('/start')) {
        assert.deepEqual(JSON.parse(init.body).rows, [{ first_name: 'Jane', last_name: 'Doe', domain: 'acme.com' }]);
        return { body: { data: { task_hash: 'h1' } } };
      }
      return { body: results[Math.min(i++, results.length - 1)] };
    }), { SNOV_CLIENT_ID: id, SNOV_CLIENT_SECRET: 's' }));
    return { out, seen };
  };
  const { out, seen } = await run('c1', [
    { status: 'in_progress' },
    { status: 'completed', data: [{ people: 'Jane Doe', result: [{ email: 'jane@acme.com', smtp_status: 'valid' }, { email: 'j@acme.com', smtp_status: 'unknown', unknown_status_reason: 'catchall' }] }] },
  ]);
  assert.deepEqual(out.map((x) => [x.value, x.confidence]), [['jane@acme.com', 0.88], ['j@acme.com', 0.5]]);
  assert.deepEqual(seen, ['POST /v1/oauth/access_token', 'POST /v2/emails-by-domain-by-name/start', 'GET /v2/emails-by-domain-by-name/result', 'GET /v2/emails-by-domain-by-name/result']);
  assert.deepEqual((await run('c2', [{ status: 'completed', data: [{ people: 'Jane Doe', result: [] }] }])).out, []);
  await assert.rejects(run('c3', [{ status: 'not_enough_credits' }]), QuotaExceeded);
});

test('dropcontact: async request_id polling, hit / miss / no credits / gives up', async () => {
  const env = { DROPCONTACT_API_KEY: 'k' };
  const flow = (results: unknown[]): Handler => {
    let i = 0;
    return (u, init) => {
      assert.equal(init.headers['X-Access-Token'], 'k');
      if (init.method === 'POST') {
        assert.deepEqual(JSON.parse(init.body).data, [{ first_name: 'Jane', last_name: 'Doe', website: 'acme.com' }]);
        return { body: { error: false, request_id: 'r1', success: true, credits_left: 10 } };
      }
      assert.match(u, /\/v1\/enrich\/all\/r1$/);
      return { body: results[Math.min(i++, results.length - 1)] };
    };
  };
  const notReady = { success: false, error: false, reason: 'Request not ready yet, try again in 30 seconds' };
  const hit = await F.dropcontactProvider.run(q, ctx(fake(flow([notReady, { success: true, credits_left: 9, data: [{ email: [{ email: 'jane@acme.com', qualification: 'nominative@pro' }], job: 'CTO', linkedin: 'linkedin.com/in/jane', company: 'Acme' }] }])), env));
  assert.equal(get(hit, 'email')?.confidence, 0.9);
  assert.equal(get(hit, 'title')?.value, 'CTO');
  assert.equal(get(hit, 'linkedin')?.value, 'https://linkedin.com/in/jane');
  const miss = await F.dropcontactProvider.run(q, ctx(fake(flow([{ success: true, data: [{ email: [{ email: 'contact@acme.com', qualification: 'generic@pro' }], company: 'Acme' }] }])), env));
  assert.deepEqual(miss, []);
  await quota(F.dropcontactProvider, env, () => ({ status: 403, body: { error: true, success: false, reason: 'You submitted 1 valid items but only have 0 credits left' } }));
  const logs: string[] = [];
  assert.deepEqual(await F.dropcontactProvider.run(q, ctx(fake(flow([notReady])), env, logs)), []);
  assert.ok(logs.some((l) => /gave up/.test(l)));
});

test('diffbot: Person enhance, name must match, quota on 429', async () => {
  const env = { DIFFBOT_TOKEN: 't' };
  const entity = {
    name: 'Jane Doe', importance: 12,
    emailAddresses: [{ contactString: 'jane@acme.com', type: 'Contact' }, { contactString: 'jane.d@gmail.com' }],
    employments: [{ isCurrent: true, title: 'CTO', employer: { name: 'Acme' } }, { isCurrent: false, title: 'Eng', employer: { name: 'Old Co' } }],
    linkedInUri: 'linkedin.com/in/jane',
    location: { city: { name: 'Berlin' }, country: { name: 'Germany' } },
  };
  const hit = await F.diffbotProvider.run(q, ctx(fake((u) => {
    const p = new URL(u).searchParams;
    assert.equal(p.get('type'), 'Person');
    assert.equal(p.get('name'), 'Jane Doe');
    assert.equal(p.get('employer'), 'acme.com');
    return { body: { hits: 1, data: [{ score: 0.9, entity }] } };
  }), env));
  assert.equal(get(hit, 'email')?.value, 'jane@acme.com');
  assert.ok(get(hit, 'email')!.confidence <= 0.5);
  assert.equal(get(hit, 'personal_email')?.value, 'jane.d@gmail.com');
  assert.equal(get(hit, 'title')?.value, 'CTO');
  assert.equal(get(hit, 'company')?.value, 'Acme');
  assert.equal(get(hit, 'location')?.value, 'Berlin, Germany');
  assert.ok(get(hit, 'title')!.confidence > 0.6);
  const other = await F.diffbotProvider.run(q, ctx(fake(() => ({ body: { data: [{ score: 0.9, entity: { ...entity, name: 'John Smith' } }] } })), env));
  assert.deepEqual(other, []);
  assert.deepEqual(await F.diffbotProvider.run(q, ctx(fake(() => ({ body: { hits: 0, data: [] } })), env)), []);
  await quota(F.diffbotProvider, env, () => ({ status: 429, body: { message: 'Quota Exceeded' } }));
});

test('skrapp: valid / 404 / email_limit_exeeded', async () => {
  const env = { SKRAPP_API_KEY: 'k' };
  const hit = await F.skrappProvider.run(q, ctx(fake((u, init) => {
    assert.equal(init.headers['X-Access-Key'], 'k');
    assert.match(u, /firstName=Jane&lastName=Doe&domain=acme\.com/);
    return { body: { email: 'jane@acme.com', quality: { status: 'valid' } } };
  }), env));
  assert.equal(get(hit, 'email')?.confidence, 0.88);
  assert.deepEqual(await F.skrappProvider.run(q, ctx(fake(() => ({ status: 404, body: { message: 'Not found' } })), env)), []);
  await quota(F.skrappProvider, env, () => ({ status: 403, body: { email_limit_exeeded: true, message: 'Not authorized.' } }));
});

test('voilanorbert: async search, score mapping, 402', async () => {
  const env = { VOILANORBERT_API_KEY: 'k' };
  let polls = 0;
  const hit = await F.voilanorbertProvider.run(q, ctx(fake((u, init) => {
    assert.match(init.headers.authorization, /^Basic /);
    if (u.endsWith('/search/name')) return { body: { id: 7, searching: true, email: null } };
    polls++;
    return { body: polls < 2 ? { id: 7, searching: true } : { id: 7, searching: false, email: { email: 'jane@acme.com', score: 100 } } };
  }), env));
  assert.deepEqual(hit.map((x) => [x.value, x.confidence]), [['jane@acme.com', 0.88]]);
  assert.deepEqual(await F.voilanorbertProvider.run(q, ctx(fake(() => ({ body: { id: 8, searching: false, email: null } })), env)), []);
  await quota(F.voilanorbertProvider, env, () => ({ status: 402, body: { error: 'no credits' } }));
});

test('icypeas: start + read polling, NOT_FOUND, insufficient credits', async () => {
  const env = { ICYPEAS_API_KEY: 'k' };
  const flow = (final: unknown): Handler => {
    let reads = 0;
    return (u, init) => {
      assert.equal(init.headers.authorization, 'k');
      if (u.endsWith('/email-search')) return { body: { success: true, item: { _id: 'x1', status: 'NONE' } } };
      assert.deepEqual(JSON.parse(init.body), { id: 'x1' });
      return { body: reads++ === 0 ? { success: true, items: [{ status: 'IN_PROGRESS' }] } : { success: true, items: [final] } };
    };
  };
  const hit = await F.icypeasProvider.run(q, ctx(fake(flow({ status: 'DEBITED', results: { emails: [{ email: 'jane@acme.com', certainty: 'ultra_sure' }] } })), env));
  assert.deepEqual(hit.map((x) => [x.value, x.confidence]), [['jane@acme.com', 0.9]]);
  assert.deepEqual(await F.icypeasProvider.run(q, ctx(fake(flow({ status: 'NOT_FOUND', results: { emails: [] } })), env)), []);
  await quota(F.icypeasProvider, env, () => ({ body: { success: false, validationErrors: [{ message: 'insufficient_credits' }] } }));
});

test('cufinder: person enrichment, not_found, 402', async () => {
  const env = { CUFINDER_API_KEY: 'k' };
  const hit = await F.cufinderProvider.run(q, ctx(fake((u, init) => {
    assert.equal(u, 'https://api.cufinder.io/v2/tep');
    assert.equal(init.headers['x-api-key'], 'k');
    assert.equal(init.body, 'full_name=Jane+Doe&company=acme.com');
    return { body: { success: true, data: { person: { full_name: 'jane doe', job: { title: 'cto' }, social: { linkedin_url: 'linkedin.com/in/jane' }, location: { country: 'germany' }, emails: { work_email: { email: 'jane@acme.com', accuracy: 95, is_catch_all_email: false } } } } } };
  }), env));
  assert.equal(get(hit, 'email')?.confidence, 0.88);
  assert.equal(get(hit, 'linkedin')?.value, 'https://linkedin.com/in/jane');
  assert.deepEqual(await F.cufinderProvider.run(q, ctx(fake(() => ({ body: { success: false, error: { code: 'not_found', message: 'Not Found' } } })), env)), []);
  await quota(F.cufinderProvider, env, () => ({ status: 402, body: { success: false, error: { code: 'insufficient_credits' } } }));
});

test('minelead, getemail, datagma: hit / miss / quota', async () => {
  const ml = { MINELEAD_API_KEY: 'k' };
  assert.equal(get(await F.mineleadProvider.run(q, ctx(fake(() => ({ body: { status: 'success', email: 'jsmith@acme.com' } })), ml)), 'email')?.confidence, 0.4);
  assert.deepEqual(await F.mineleadProvider.run(q, ctx(fake(() => ({ body: { status: 'success', email: null } })), ml)), []);
  await quota(F.mineleadProvider, ml, () => ({ status: 402, body: { status: 'error', message: 'Limit Reached' } }));

  const ge = { GETEMAIL_API_KEY: 'k' };
  let n = 0;
  const geHit = await F.getemailProvider.run(q, ctx(fake((u) => {
    if (u.includes('/find-email')) return { body: { id: 'g1', is_terminated: false } };
    return { body: n++ ? { id: 'g1', is_terminated: true, is_success: true, email: 'jane@acme.com', message: 'Email found and it is good mail.', enrich_data: { title: 'CTO' } } : { id: 'g1', is_terminated: false } };
  }), ge));
  assert.equal(get(geHit, 'email')?.confidence, 0.88);
  assert.equal(get(geHit, 'title')?.value, 'CTO');
  assert.deepEqual(await F.getemailProvider.run(q, ctx(fake(() => ({ body: { is_terminated: true, is_success: false, email: null } })), ge)), []);
  await quota(F.getemailProvider, ge, () => ({ status: 429, body: {} }));

  const dg = { DATAGMA_API_KEY: 'k' };
  assert.equal(get(await F.datagmaProvider.run(q, ctx(fake(() => ({ body: { email: 'jane@acme.com', status: 'verified', cachAll: false } })), dg)), 'email')?.confidence, 0.88);
  assert.deepEqual(await F.datagmaProvider.run(q, ctx(fake(() => ({ body: { email: null } })), dg)), []);
  await quota(F.datagmaProvider, dg, () => ({ status: 402, body: { code: 9, message: 'not enough credit' } }));
});

test('apollo: masked email ignored, name must match, 429', async () => {
  const env = { APOLLO_API_KEY: 'k' };
  const person = { name: 'Jane Doe', email: 'jane@acme.com', email_status: 'verified', title: 'CTO', linkedin_url: 'http://www.linkedin.com/in/jane', organization: { name: 'Acme' } };
  const hit = await F.apolloProvider.run(q, ctx(fake((_u, init) => { assert.equal(init.headers['x-api-key'], 'k'); return { body: { person } }; }), env));
  assert.equal(get(hit, 'email')?.confidence, 0.88);
  assert.equal(get(hit, 'company')?.value, 'Acme');
  const masked = await F.apolloProvider.run(q, ctx(fake(() => ({ body: { person: { ...person, email: 'email_not_unlocked@domain.com' } } })), env));
  assert.equal(get(masked, 'email'), undefined);
  assert.deepEqual(await F.apolloProvider.run(q, ctx(fake(() => ({ body: { person: null } })), env)), []);
  assert.deepEqual(await F.apolloProvider.run(q, ctx(fake(() => ({ body: { person: { ...person, name: 'Bob Roe' } } })), env)), []);
  await quota(F.apolloProvider, env, () => ({ status: 429, body: { error_details: { code: 'USAGE.RATE_LIMIT.API_RATE_LIMIT_EXCEEDED' } } }));
});

test('surfe: async enrichment, hit / not found / 402', async () => {
  const env = { SURFE_API_KEY: 'k' };
  let i = 0;
  const hit = await F.surfeProvider.run(q, ctx(fake((u, init) => {
    assert.equal(init.headers.authorization, 'Bearer k');
    if (init.method === 'POST') return { status: 202, body: { enrichmentID: 'e1' } };
    return { body: i++ ? { status: 'COMPLETED', people: [{ emails: [{ email: 'jane@acme.com', validationStatus: 'VALID' }], jobTitle: 'CTO' }] } : { status: 'IN_PROGRESS' } };
  }), env));
  assert.equal(get(hit, 'email')?.confidence, 0.88);
  assert.deepEqual(await F.surfeProvider.run(q, ctx(fake((_u, init) => init.method === 'POST' ? { body: { enrichmentID: 'e2' } } : { body: { status: 'COMPLETED', people: [{ found: false, emails: [] }] } }), env)), []);
  await quota(F.surfeProvider, env, () => ({ status: 402, body: { message: 'no credits' } }));
});
