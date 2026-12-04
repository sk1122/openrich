import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.ts';
import { QuotaExceeded } from '../src/util/http.ts';
import type { Provider, ProviderContext } from '../src/types.ts';
import {
  VERIFIER_PROVIDERS, verdict, zerobounceProvider, hunterVerifyProvider, getprospectVerifyProvider, enrowVerifyProvider,
  millionverifierProvider, reoonProvider, verifaliaProvider, qevProvider, emailableProvider, abstractEmailProvider,
  bouncerProvider, debounceProvider, kickboxProvider, mailboxvalidatorProvider, neverbounceProvider, clearoutProvider,
} from '../src/providers/verifiers.ts';

const env = {
  ZEROBOUNCE_API_KEY: 'k', HUNTER_API_KEY: 'k', GETPROSPECT_API_KEY: 'k', ENROW_API_KEY: 'k', MILLIONVERIFIER_API_KEY: 'k',
  REOON_API_KEY: 'k', VERIFALIA_USER: 'u', VERIFALIA_PASSWORD: 'p', QEV_API_KEY: 'k', EMAILABLE_API_KEY: 'k',
  ABSTRACT_EMAIL_API_KEY: 'k', BOUNCER_API_KEY: 'k', CLEAROUT_API_TOKEN: 'k', DEBOUNCE_API_KEY: 'k', KICKBOX_API_KEY: 'k',
  MAILBOXVALIDATOR_API_KEY: 'k', NEVERBOUNCE_API_KEY: 'k',
};

/** Fake fetch: answers each call with the next (status, body); records URLs. */
function ctxWith(...replies: [number, unknown][]): ProviderContext & { urls: string[]; logs: string[] } {
  const urls: string[] = [];
  const logs: string[] = [];
  const f = (async (url: string) => {
    urls.push(String(url));
    const [status, body] = replies.shift() ?? [500, { error: 'no more replies' }];
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
  }) as unknown as typeof fetch;
  return { fetch: f, env, log: (m) => logs.push(m), store: new Store(':memory:'), urls, logs };
}

const q = { name: 'Jane Doe', domain: 'acme.com', emailCandidates: ['jane.doe@acme.com', 'jdoe@acme.com'] };

async function expectFinding(p: Provider, reply: unknown, confidence: number, status = 200) {
  const ctx = ctxWith([status, reply]);
  const got = await p.run({ ...q }, ctx);
  assert.equal(got.length, 1, `${p.id}: expected a finding`);
  assert.deepEqual([got[0].field, got[0].value, got[0].source, got[0].confidence], ['email', 'jane.doe@acme.com', p.id, confidence]);
}

async function expectNone(p: Provider, reply: unknown, status = 200) {
  const ctx = ctxWith([status, reply], [status, reply]);
  assert.deepEqual(await p.run({ ...q }, ctx), []);
  assert.match(ctx.logs[0], /invalid|unknown/);
}

async function expectQuota(p: Provider, reply: unknown, status: number) {
  await assert.rejects(p.run({ ...q }, ctxWith([status, reply])), QuotaExceeded);
}

test('verdict maps provider words', () => {
  assert.equal(verdict('valid'), 'valid');
  assert.equal(verdict('Safe to Send'), 'valid');
  assert.equal(verdict('deliverable', true), 'catch-all');
  assert.equal(verdict('catch-all'), 'catch-all');
  assert.equal(verdict('accept_all'), 'catch-all');
  assert.equal(verdict('risky'), 'catch-all');
  assert.equal(verdict('UNDELIVERABLE'), 'invalid');
  assert.equal(verdict('do_not_mail'), 'invalid');
  assert.equal(verdict('unknown'), 'unknown');
  assert.equal(verdict('webmail'), 'unknown');
});

test('all verifiers: free-tier, email only, need candidates and no confirmed email', () => {
  assert.equal(new Set(VERIFIER_PROVIDERS.map((p) => p.id)).size, VERIFIER_PROVIDERS.length);
  for (const p of VERIFIER_PROVIDERS) {
    assert.equal(p.kind, 'free-tier');
    assert.deepEqual(p.provides, ['email']);
    assert.ok(p.keyEnv && p.quota, p.id);
    assert.equal(p.needs({ emailCandidates: ['a@b.co'] }), true);
    assert.equal(p.needs({ emailCandidates: [] }), false);
    assert.equal(p.needs({ email: 'a@b.co', emailCandidates: ['a@b.co'] }), false);
  }
});

test('zerobounce: valid, catch-all, invalid, out of credits', async () => {
  await expectFinding(zerobounceProvider, { address: 'jane.doe@acme.com', status: 'valid', sub_status: '' }, 0.9);
  await expectFinding(zerobounceProvider, { status: 'catch-all' }, 0.3);
  await expectNone(zerobounceProvider, { status: 'invalid', sub_status: 'mailbox_not_found' });
  await expectQuota(zerobounceProvider, { error: 'Invalid API key or your account ran out of credits' }, 200);
});

test('hunter-verify: 202 then valid; accept_all is weak; 429 quota', async () => {
  const ctx = ctxWith([202, {}], [200, { data: { status: 'valid', score: 98, accept_all: false } }]);
  const got = await hunterVerifyProvider.run({ ...q }, ctx);
  assert.equal(got[0].confidence, 0.9);
  assert.equal(ctx.urls.length, 2);
  await expectFinding(hunterVerifyProvider, { data: { status: 'accept_all', accept_all: true } }, 0.3);
  await expectNone(hunterVerifyProvider, { data: { status: 'invalid' } });
  await expectQuota(hunterVerifyProvider, { errors: [{ id: 'too_many_requests' }] }, 429);
});

test('getprospect-verify: valid on accept-all domain stays valid; 402 quota; 408 unknown', async () => {
  await expectFinding(getprospectVerifyProvider, { success: true, data: { status: 'valid', domain_status: 'accept_all' } }, 0.9);
  await expectFinding(getprospectVerifyProvider, { success: true, data: { status: 'accept_all' } }, 0.3);
  await expectNone(getprospectVerifyProvider, { success: true, data: { status: 'invalid' } });
  await expectNone(getprospectVerifyProvider, { errors: [{ name: 'TIMEOUT' }] }, 408);
  await expectQuota(getprospectVerifyProvider, { errors: [{ name: 'PAYMENT_REQUIRED' }] }, 402);
});

test('enrow-verify (REST): start, 202 ongoing, then valid', { timeout: 10000 }, async () => {
  const ctx = ctxWith([200, { id: 'abc', credits_used: 0.25 }], [202, { qualification: 'ongoing' }], [200, { email: 'jane.doe@acme.com', qualification: 'valid' }]);
  const got = await enrowVerifyProvider.run({ ...q }, ctx);
  assert.equal(got[0].confidence, 0.9);
  assert.match(ctx.urls[2], /verify\/single\?id=abc/);
  await expectQuota(enrowVerifyProvider, { message: 'insufficient credits' }, 402);
});

test('millionverifier: ok, catch_all, invalid, insufficient credits', async () => {
  await expectFinding(millionverifierProvider, { result: 'ok', resultcode: 1, error: '' }, 0.9);
  await expectFinding(millionverifierProvider, { result: 'catch_all', resultcode: 2, error: '' }, 0.3);
  await expectNone(millionverifierProvider, { result: 'invalid', resultcode: 6, error: '' });
  await expectQuota(millionverifierProvider, { result: 'error', error: 'Insufficient credits' }, 200);
});

test('reoon: safe, catch_all, invalid tries the 2nd candidate', async () => {
  await expectFinding(reoonProvider, { status: 'safe', is_catch_all: false }, 0.9);
  await expectFinding(reoonProvider, { status: 'catch_all', is_catch_all: true }, 0.3);
  const ctx = ctxWith([200, { status: 'invalid' }], [200, { status: 'safe', is_catch_all: false }]);
  const got = await reoonProvider.run({ ...q }, ctx);
  assert.equal(got[0].value, 'jdoe@acme.com');
  assert.equal(ctx.urls.length, 2);
});

test('zerobounce: invalid does NOT try the 2nd candidate (small quota)', async () => {
  const ctx = ctxWith([200, { status: 'invalid' }], [200, { status: 'valid' }]);
  assert.deepEqual(await zerobounceProvider.run({ ...q }, ctx), []);
  assert.equal(ctx.urls.length, 1);
});

test('verifalia: Deliverable, ServerIsCatchAll, Undeliverable, 402', async () => {
  const job = (classification: string, status: string) => ({ overview: { id: 'j', status: 'Completed' }, entries: { data: [{ inputData: 'x', classification, status }] } });
  await expectFinding(verifaliaProvider, job('Deliverable', 'Success'), 0.9);
  await expectFinding(verifaliaProvider, job('Risky', 'ServerIsCatchAll'), 0.3);
  await expectNone(verifaliaProvider, job('Undeliverable', 'MailboxDoesNotExist'));
  await expectQuota(verifaliaProvider, { title: 'Payment required' }, 402);
});

test('qev, emailable, abstract, bouncer, kickbox: deliverable + accept-all flag is weak', async () => {
  await expectFinding(qevProvider, { result: 'valid', accept_all: 'false', success: 'true' }, 0.9);
  await expectFinding(qevProvider, { result: 'valid', accept_all: 'true', success: 'true' }, 0.3);
  await expectNone(qevProvider, { result: 'invalid', reason: 'rejected_email', success: 'true' });
  await expectQuota(qevProvider, { success: 'false', message: 'Low credit' }, 402);

  await expectFinding(emailableProvider, { state: 'deliverable', accept_all: false }, 0.9);
  await expectFinding(emailableProvider, { state: 'risky', reason: 'low_deliverability' }, 0.3);
  await expectQuota(emailableProvider, { message: 'Insufficient credits' }, 402);

  await expectFinding(abstractEmailProvider, { deliverability: 'DELIVERABLE', is_catchall_email: { value: false } }, 0.9);
  await expectFinding(abstractEmailProvider, { deliverability: 'DELIVERABLE', is_catchall_email: { value: true } }, 0.3);
  await expectNone(abstractEmailProvider, { deliverability: 'UNDELIVERABLE', is_catchall_email: { value: false } });
  await expectQuota(abstractEmailProvider, { error: { message: 'Quota reached' } }, 422);

  await expectFinding(bouncerProvider, { status: 'deliverable', domain: { acceptAll: 'no' } }, 0.9);
  await expectFinding(bouncerProvider, { status: 'deliverable', domain: { acceptAll: 'yes' } }, 0.3);
  await expectQuota(bouncerProvider, { message: '0 credits left' }, 402);

  await expectFinding(kickboxProvider, { result: 'deliverable', accept_all: false, success: true }, 0.9);
  await expectNone(kickboxProvider, { result: 'undeliverable', success: true });
  await expectQuota(kickboxProvider, { success: false, message: 'Balance Depleted' }, 403);
});

test('debounce, mailboxvalidator, neverbounce, clearout', async () => {
  await expectFinding(debounceProvider, { debounce: { result: 'Safe to Send', reason: 'Deliverable' }, success: '1' }, 0.9);
  await expectFinding(debounceProvider, { debounce: { result: 'Risky', reason: 'Accept-All' }, success: '1' }, 0.3);
  await expectQuota(debounceProvider, { debounce: { error: 'Credits Low' }, success: '0' }, 402);

  await expectFinding(mailboxvalidatorProvider, { status: true, is_catchall: false }, 0.9);
  await expectFinding(mailboxvalidatorProvider, { status: true, is_catchall: true }, 0.3);
  await expectQuota(mailboxvalidatorProvider, { error: { error_code: 10004, error_message: 'Insufficient credits.' } }, 401);

  await expectFinding(neverbounceProvider, { status: 'success', result: 'valid' }, 0.9);
  await expectFinding(neverbounceProvider, { status: 'success', result: 'catchall' }, 0.3);
  await expectQuota(neverbounceProvider, { status: 'throttle_triggered', message: 'too many requests' }, 200);

  await expectFinding(clearoutProvider, { status: 'success', data: { status: 'valid', safe_to_send: 'yes' } }, 0.9);
  await expectFinding(clearoutProvider, { status: 'success', data: { status: 'catch_all', safe_to_send: 'risky' } }, 0.3);
  await expectQuota(clearoutProvider, { status: 'failed', error: { code: 1002, message: 'You have exhausted your credits' } }, 200);
});
