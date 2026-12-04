import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeQuery, slug, splitName } from '../src/util/names.ts';
import { candidates, detectPattern } from '../src/util/patterns.ts';
import { merge } from '../src/merge.ts';
import { enrich } from '../src/router.ts';
import { Store } from '../src/store.ts';
import { parseCsv } from '../src/eval.ts';
import { userIdsFromArmored } from '../src/providers/signals.ts';
import type { Provider } from '../src/types.ts';

test('names: accents, prefixes, suffixes', () => {
  assert.equal(slug('José-María'), 'josemaria');
  assert.deepEqual(splitName('Dr. Jane van der Berg Jr.'), { first: 'Jane', last: 'van der Berg' });
  const q = normalizeQuery({ name: 'Jane Doe', domain: 'https://www.Acme.com/about' });
  assert.equal(q.firstName, 'Jane');
  assert.equal(q.domain, 'acme.com');
});

test('patterns: known pattern first, detect round-trips', () => {
  const c = candidates('Jane', 'Doe', 'acme.com', '{f}{last}');
  assert.equal(c[0].email, 'jdoe@acme.com');
  assert.equal(c[1].email, 'jane.doe@acme.com');
  assert.equal(new Set(c.map((x) => x.email)).size, c.length);
  for (const x of c) assert.equal(detectPattern(x.email, 'Jane', 'Doe') !== null, true);
  assert.equal(detectPattern('jane.doe@acme.com', 'Jane', 'Doe'), '{first}.{last}');
});

test('merge: agreeing sources raise confidence, url forms collapse', () => {
  const m = merge([
    { field: 'email', value: 'Jane@Acme.com', source: 'a', confidence: 0.6 },
    { field: 'email', value: 'jane@acme.com', source: 'b', confidence: 0.6 },
    { field: 'email', value: 'j@acme.com', source: 'c', confidence: 0.7 },
    { field: 'linkedin', value: 'https://www.linkedin.com/in/jane/', source: 'a', confidence: 0.5 },
    { field: 'linkedin', value: 'linkedin.com/in/jane', source: 'b', confidence: 0.5 },
  ]);
  assert.equal(m.best.email!.value.toLowerCase(), 'jane@acme.com');
  assert.equal(m.best.email!.confidence, 0.84);
  assert.equal(m.alternatives.email!.length, 1);
  assert.equal(m.best.linkedin!.sources.length, 2);
});

test('csv parser handles quotes', () => {
  const rows = parseCsv('name,domain,email\n"Doe, Jane",acme.com,jane@acme.com\r\nBob,b.io,"b@b.io"\n');
  assert.deepEqual(rows[0], { name: 'Doe, Jane', domain: 'acme.com', email: 'jane@acme.com' });
  assert.equal(rows.length, 2);
});

test('openpgp user id parsing', () => {
  // public-key packet stub (tag 6, new format, 3 bytes) + user id packet (tag 13)
  const uid = Buffer.from('Jane Doe <jane@acme.com>');
  const bin = Buffer.concat([Buffer.from([0xc6, 3, 4, 0, 0]), Buffer.from([0xcd, uid.length]), uid]);
  const armored = `-----BEGIN PGP PUBLIC KEY BLOCK-----\nComment: x\n\n${bin.toString('base64')}\n=abcd\n-----END PGP PUBLIC KEY BLOCK-----`;
  assert.deepEqual(userIdsFromArmored(armored), ['Jane Doe <jane@acme.com>']);
});

// ---- router behaviour with fake providers ----

function fake(id: string, kind: 'free' | 'free-tier', run: Provider['run'], needs: Provider['needs'] = () => true, extra: Partial<Provider> = {}): Provider & { calls: number } {
  const p = {
    id, kind, description: id, provides: ['email', 'title'] as Provider['provides'], needs, calls: 0,
    async run(q: any, ctx: any) { p.calls++; return run(q, ctx); },
    ...extra,
  };
  return p;
}

test('router: free first; free-tier skipped when free already found the email', async () => {
  const free = fake('free', 'free', async () => [{ field: 'email', value: 'jane@acme.com', source: 'free', confidence: 0.9 }, { field: 'title', value: 'CTO', source: 'free', confidence: 0.9 }]);
  const paid = fake('paid', 'free-tier', async () => [], undefined, { keyEnv: 'K', quota: { limit: 5, period: 'month' } });
  const r = await enrich({ name: 'Jane Doe', domain: 'acme.com' }, { providers: [free, paid], store: new Store(':memory:'), env: { K: 'x' }, want: ['email', 'title'] });
  assert.equal(r.best.email!.value, 'jane@acme.com');
  assert.equal(paid.calls, 0);
});

test('router: discovered email unlocks email-based providers; free-tier used for missing fields; quota counted', async () => {
  const finder = fake('finder', 'free', async () => [{ field: 'email', value: 'jane.doe@acme.com', source: 'finder', confidence: 0.9 }], (q) => !q.email);
  const byEmail = fake('byemail', 'free', async (q) => [{ field: 'name', value: `owner of ${q.email}`, source: 'byemail', confidence: 0.8 }], (q) => Boolean(q.email));
  const tier = fake('tier', 'free-tier', async () => [{ field: 'title', value: 'CTO', source: 'tier', confidence: 0.9 }], undefined, { keyEnv: 'K', quota: { limit: 2, period: 'month' } });
  const store = new Store(':memory:');
  const r = await enrich({ name: 'Jane Doe', domain: 'acme.com' }, { providers: [finder, byEmail, tier], store, env: { K: 'x' }, want: ['email', 'title'] });
  assert.equal(r.best.name!.value, 'owner of jane.doe@acme.com');
  assert.equal(r.best.title!.value, 'CTO');
  assert.equal(store.quotaLeft('tier', { limit: 2, period: 'month' }), 1);
  // pattern learned from the confirmed address
  assert.equal(store.knownPattern('acme.com'), '{first}.{last}');
});

test('router: no key -> skipped; quota exhausted -> skipped; cache avoids second call', async () => {
  const tier = fake('tier', 'free-tier', async () => [{ field: 'email', value: 'j@acme.com', source: 'tier', confidence: 0.9 }], undefined, { keyEnv: 'K', quota: { limit: 1, period: 'month' } });
  const store = new Store(':memory:');
  let r = await enrich({ name: 'Jane Doe', domain: 'acme.com' }, { providers: [tier], store, env: {} });
  assert.equal(tier.calls, 0);
  assert.ok(r.trace.some((t) => t.provider === 'tier' && t.status === 'skipped'));
  r = await enrich({ name: 'Jane Doe', domain: 'acme.com' }, { providers: [tier], store, env: { K: 'x' } });
  assert.equal(tier.calls, 1);
  r = await enrich({ name: 'Jane Doe', domain: 'acme.com' }, { providers: [tier], store, env: { K: 'x' }, fresh: true });
  assert.equal(tier.calls, 1); // quota is 0 now -> skipped, not called
  assert.ok(r.trace.some((t) => t.status === 'skipped' && t.note?.includes('quota')));
  const store2 = new Store(':memory:');
  const t2 = fake('t2', 'free', async () => [{ field: 'email', value: 'x@acme.com', source: 't2', confidence: 0.5 }]);
  await enrich({ name: 'A B', domain: 'acme.com' }, { providers: [t2], store: store2 });
  r = await enrich({ name: 'A B', domain: 'acme.com' }, { providers: [t2], store: store2 });
  assert.equal(t2.calls, 1);
  assert.equal(r.trace[0].status, 'cached');
});

test('router: repeat lookup is answered from the whole-lookup cache, no provider runs', async () => {
  const store = new Store(':memory:');
  // The second source depends on what the first found, so per-source cache keys vary; the lookup key does not.
  const a = fake('a', 'free', async () => [{ field: 'twitter', value: 'https://x.com/janed', source: 'a', confidence: 0.9 }]);
  const b = fake('b', 'free', async (q) => [{ field: 'bio', value: `bio of ${q.usernames?.join(',')}`, source: 'b', confidence: 0.8 }], (q) => Boolean(q.usernames?.length), { retryOnNewInputs: true });
  const first = await enrich({ name: 'Jane Doe', domain: 'acme.com' }, { providers: [a, b], store });
  const calls = a.calls + b.calls;
  const t0 = performance.now();
  const again = await enrich({ name: 'Jane Doe', domain: 'acme.com' }, { providers: [a, b], store });
  assert.ok(performance.now() - t0 < 50);
  assert.equal(a.calls + b.calls, calls);
  assert.deepEqual(again.best, first.best);
  assert.equal(again.trace.length, 1);
  assert.equal(again.trace[0].status, 'cached');
  // Adding a key changes the enabled sources, so the lookup runs again.
  const tier = fake('tier', 'free-tier', async () => [], undefined, { keyEnv: 'K' });
  await enrich({ name: 'Jane Doe', domain: 'acme.com' }, { providers: [a, b, tier], store, env: { K: 'x' }, want: ['email'] });
  assert.equal(tier.calls, 1);
});

test('router: provider error is traced, not thrown', async () => {
  const bad = fake('bad', 'free', async () => { throw new Error('boom'); });
  const r = await enrich({ name: 'Jane Doe', domain: 'acme.com' }, { providers: [bad], store: new Store(':memory:') });
  assert.equal(r.trace[0].status, 'error');
});

import { isMailboxReject, isPolicyBlock } from '../src/providers/smtp.ts';
test('smtp: policy blocks are not mailbox rejections', () => {
  const spam = { code: 550, text: '550 5.7.1 Service unavailable, Client host [1.2.3.4] blocked using Spamhaus' };
  assert.equal(isPolicyBlock(spam.text), true);
  assert.equal(isMailboxReject(spam), false);
  assert.equal(isMailboxReject({ code: 550, text: "550 5.1.1 The email account that you tried to reach does not exist" }), true);
  assert.equal(isMailboxReject({ code: 451, text: '451 4.7.1 greylisted' }), false);
});

import { prospeoProvider } from '../src/providers/freetier.ts';
test('prospeo: parses person, ignores masked email, NO_MATCH -> []', async () => {
  const mk = (body: unknown, status = 200) => (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
  const ctx = (f: typeof fetch) => ({ fetch: f, env: { PROSPEO_API_KEY: 'k' }, log: () => {}, store: new Store(':memory:') });
  const q = { name: 'Eva Kiegler', firstName: 'Eva', lastName: 'Kiegler', domain: 'intercom.com' };
  const hit = await prospeoProvider.run(q, ctx(mk({ error: false, person: { full_name: 'Eva Kiegler', current_job_title: 'VP', email: { status: 'VERIFIED', email: 'eva@intercom.com' } }, company: { name: 'Intercom' } })));
  assert.equal(hit.find((f) => f.field === 'email')?.value, 'eva@intercom.com');
  assert.equal(hit.find((f) => f.field === 'title')?.value, 'VP');
  const masked = await prospeoProvider.run(q, ctx(mk({ error: false, person: { email: { status: 'VERIFIED', email: 'eva.*****@intercom.com' } } })));
  assert.equal(masked.some((f) => f.field === 'email'), false);
  assert.deepEqual(await prospeoProvider.run(q, ctx(mk({ error: true, error_code: 'NO_MATCH' }, 400))), []);
});

test('mcp: enrow free plan through its MCP server (JSON and SSE replies, polling)', async () => {
  const { enrowProvider } = await import('../src/providers/freetier.ts');
  const { isEnabled } = await import('../src/router.ts');
  assert.equal(isEnabled(enrowProvider, {}), false);
  assert.equal(isEnabled(enrowProvider, { ENROW_MCP_TOKEN: 't' }), true);
  const seen: string[] = [];
  let polls = 0;
  const reply = (id: number, result: object, sse: boolean) => {
    const msg = JSON.stringify({ jsonrpc: '2.0', id, result });
    return sse
      ? new Response(`event: message\ndata: ${msg}\n\n`, { headers: { 'content-type': 'text/event-stream', 'mcp-session-id': 's1' } })
      : new Response(msg, { headers: { 'content-type': 'application/json', 'mcp-session-id': 's1' } });
  };
  const text = (o: object) => ({ content: [{ type: 'text', text: JSON.stringify(o) }] });
  const f = (async (_u: string, init: any) => {
    assert.equal(init.headers.authorization, 'Bearer t');
    const m = JSON.parse(init.body);
    seen.push(m.method + (m.params?.name ? `:${m.params.name}` : ''));
    if (!('id' in m)) return new Response(null, { status: 202 });
    if (m.method === 'initialize') return reply(m.id, { protocolVersion: '2025-06-18', capabilities: {} }, false);
    assert.equal(init.headers['mcp-session-id'], 's1');
    if (m.params.name === 'find_email') return reply(m.id, text({ id: 'abc', message: 'Single search operating' }), true);
    polls++;
    if (polls < 2) return reply(m.id, text({ qualification: 'ongoing' }), true);
    return reply(m.id, text({ email: 'Jane@Acme.com', qualification: 'valid' }), true);
  }) as unknown as typeof fetch;
  const out = await enrowProvider.run(
    { name: 'Jane Doe', firstName: 'Jane', lastName: 'Doe', domain: 'acme.com' },
    { fetch: f, env: { ENROW_MCP_TOKEN: 't' }, log: () => {}, store: new Store(':memory:') },
  );
  assert.deepEqual(out.map((x) => x.value), ['jane@acme.com']);
  assert.deepEqual(seen, ['initialize', 'notifications/initialized', 'tools/call:find_email', 'tools/call:get_email_result', 'tools/call:get_email_result']);
});

test('router: verifier confirms a guess once, charges on miss, username source retries on new login', async () => {
  const store = new Store(':memory:');
  const mk = (p: Partial<Provider> & { id: string }): Provider => ({ kind: 'free', description: '', provides: ['email'], needs: () => true, run: async () => [], ...p }) as Provider;
  const guess = mk({ id: 'guess', needs: (q) => !q.email, run: async () => [
    { field: 'email', value: 'a@acme.com', source: 'guess', confidence: 0.2 },
    { field: 'email', value: 'ab@acme.com', source: 'guess', confidence: 0.1 },
  ] });
  const gh = mk({ id: 'gh', provides: ['github'], run: async () => [{ field: 'github', value: 'https://github.com/ab', source: 'gh', confidence: 0.9 }] });
  const userRuns: string[][] = [];
  const byUser = mk({ id: 'byuser', provides: ['profile'], retryOnNewInputs: true, needs: (q) => Boolean(q.usernames?.length) || true, run: async (q) => {
    userRuns.push(q.usernames ?? []);
    return q.usernames?.includes('ab') ? [{ field: 'profile', value: 'https://dev.to/ab', source: 'byuser', confidence: 0.9 }] : [];
  } });
  const seen: string[] = [];
  const v1 = mk({ id: 'v1', kind: 'free-tier', verifies: true, chargesOnMiss: true, quota: { limit: 10, period: 'month' },
    needs: (q) => !q.email && Boolean(q.emailCandidates?.length), run: async (q) => { seen.push(q.emailCandidates![0]); return []; } });
  const v2 = mk({ id: 'v2', kind: 'free-tier', verifies: true, chargesOnMiss: true, quota: { limit: 10, period: 'month' },
    needs: (q) => !q.email && Boolean(q.emailCandidates?.length), run: async (q) => {
      seen.push(q.emailCandidates![0]);
      return [{ field: 'email', value: q.emailCandidates![0], source: 'v2', confidence: 0.9 }];
    } });
  const r = await enrich({ name: 'A B', domain: 'acme.com' }, { providers: [guess, gh, byUser, v1, v2], store, env: {}, want: ['email'] });
  assert.deepEqual(seen, ['a@acme.com', 'ab@acme.com']); // v1 rejected a@ -> v2 checks the next guess, not a@ again
  assert.equal(r.best.email?.value, 'ab@acme.com');
  assert.equal(store.quotaLeft('v1', { limit: 10, period: 'month' }), 9); // charged although it found nothing
  assert.ok(userRuns.length >= 2 && userRuns.at(-1)!.includes('ab')); // re-ran once the GitHub login appeared
  assert.equal(r.best.profile?.value, 'https://dev.to/ab');
});

test('router: a slow free source is dropped at the time budget, fast ones still count', async () => {
  const slow: Provider = { id: 'slow', kind: 'free', description: '', provides: ['title'], needs: () => true,
    run: (_q, ctx) => ctx.fetch('https://slow.example').then(() => [{ field: 'title', value: 'X', source: 'slow', confidence: 0.9 }]) };
  const fast: Provider = { id: 'fast', kind: 'free', description: '', provides: ['company'], needs: () => true,
    run: async () => [{ field: 'company', value: 'Acme', source: 'fast', confidence: 0.9 }] };
  const hang = ((_u: string, init: any) => new Promise((_, rej) => init.signal.addEventListener('abort', () => rej(init.signal.reason)))) as unknown as typeof fetch;
  const t0 = Date.now();
  const r = await enrich({ name: 'A B', domain: 'acme.com' }, { providers: [slow, fast], store: new Store(':memory:'), env: {}, fetch: hang, freeBudgetMs: 300 });
  assert.ok(Date.now() - t0 < 1500);
  assert.equal(r.best.company?.value, 'Acme');
  assert.equal(r.best.title, undefined);
  assert.equal(r.trace.find((t) => t.provider === 'slow')?.status, 'error');
});

test('router: cached repeat of a retried source does not loop', async () => {
  const store = new Store(':memory:');
  let calls = 0;
  const gh: Provider = { id: 'gh', kind: 'free', description: '', provides: ['github'], needs: () => true,
    run: async () => [{ field: 'github', value: 'https://github.com/ab', source: 'gh', confidence: 0.9 }] };
  const hn: Provider = { id: 'hn', kind: 'free', description: '', provides: ['profile'], retryOnNewInputs: true, needs: () => true,
    run: async (q) => { calls++; return q.github ? [{ field: 'profile', value: 'https://news.ycombinator.com/user?id=ab', source: 'hn', confidence: 0.9 }] : []; } };
  const opts = { providers: [gh, hn], store, env: {}, freeBudgetMs: 2000 };
  await enrich({ name: 'A B', domain: 'acme.com' }, opts);
  const t0 = Date.now();
  const r = await enrich({ name: 'A B', domain: 'acme.com' }, opts);
  assert.ok(Date.now() - t0 < 200, 'cached repeat is instant');
  assert.ok(r.trace.filter((t) => t.provider === 'hn').length <= 3);
  assert.equal(calls, 2);
});
