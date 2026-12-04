import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  companyMatch,
  edgarOwner,
  frRechercheEntreprisesProvider,
  noBrregProvider,
  personMatch,
  REGISTRY_PROVIDERS,
  secEdgarProvider,
  ukCompaniesHouseProvider,
  ukParliamentProvider,
} from '../src/providers/registries.ts';
import { normalizeQuery } from '../src/util/names.ts';
import type { Finding, PersonQuery, ProviderContext } from '../src/types.ts';

/** Fake fetch: first route whose substring is in the URL answers; records URLs and headers. */
function fakeFetch(routes: [string, unknown][]) {
  const calls: { url: string; headers: Record<string, string> }[] = [];
  const f = (async (input: any, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, headers: (init?.headers ?? {}) as Record<string, string> });
    const hit = routes.find(([k]) => url.includes(k));
    if (!hit) return new Response('not found', { status: 404 });
    const body = typeof hit[1] === 'string' ? hit[1] : JSON.stringify(hit[1]);
    return new Response(body, { status: 200 });
  }) as typeof fetch;
  return { f, calls };
}

function ctx(f: typeof fetch, env: Record<string, string> = {}): ProviderContext {
  return { fetch: f, env, log: () => {}, store: null as any };
}

const get = (fs: Finding[], field: string) => fs.find((x) => x.field === field);
const q = (x: PersonQuery) => normalizeQuery(x);

test('registries: all exported, needs name + company or domain', () => {
  assert.deepEqual(REGISTRY_PROVIDERS.map((p) => p.id), ['uk-companies-house', 'fr-recherche-entreprises', 'no-brreg', 'sec-edgar', 'uk-parliament']);
  assert.equal(noBrregProvider.needs(q({ name: 'Jane Doe' })), false);
  assert.equal(noBrregProvider.needs(q({ name: 'Jane Doe', domain: 'acme.com' })), true);
  assert.equal(ukParliamentProvider.needs(q({ name: 'Jane Doe', domain: 'acme.com' })), false);
  assert.equal(ukParliamentProvider.needs(q({ name: 'Jane Doe', domain: 'parliament.uk' })), true);
});

test('companyMatch and personMatch', () => {
  assert.equal(companyMatch('STRIPE, INC.', q({ company: 'Stripe' })), 'exact');
  assert.equal(companyMatch('STRIPE PAYMENTS UK LTD', q({ domain: 'stripe.com' })), 'partial');
  assert.equal(companyMatch('STRIPES LTD', q({ domain: 'stripe.com' })), null);
  assert.equal(companyMatch('Apple Hospitality REIT', q({ company: 'Apple Inc.' })), 'partial');
  assert.equal(personMatch('COLLISON, Patrick', q({ name: 'Patrick Collison' })), 'exact');
  assert.equal(personMatch('COOK, TIMOTHY D', q({ name: 'Tim Cook' })), 'nick');
  assert.equal(personMatch('COLLISON, John', q({ name: 'Patrick Collison' })), null);
  assert.deepEqual(edgarOwner('COOK TIMOTHY D  (CIK 0001214156)'), { name: 'COOK, TIMOTHY D', cik: '0001214156' });
});

test('uk-companies-house: basic auth, active matching company, current officer only, no DOB/address', async () => {
  const { f, calls } = fakeFetch([
    ['/search/companies', { items: [
      { company_number: '1', title: 'STRIPE PAYMENTS UK LTD', company_status: 'active' },
      { company_number: '2', title: 'STRIPE OLD LTD', company_status: 'dissolved' },
      { company_number: '3', title: 'UNRELATED LTD', company_status: 'active' },
    ] }],
    ['/company/1/officers', { items: [
      { name: 'COLLISON, Patrick', officer_role: 'director', occupation: 'Chief Executive', country_of_residence: 'United States',
        date_of_birth: { month: 1, year: 1988 }, address: { premises: '1 Secret Rd' }, links: { officer: { appointments: '/officers/abc/appointments' } } },
      { name: 'COLLISON, Patrick', officer_role: 'secretary', resigned_on: '2015-01-01' },
      { name: 'DOE, Jane', officer_role: 'director' },
    ] }],
  ]);
  const out = await ukCompaniesHouseProvider.run(q({ name: 'Patrick Collison', domain: 'stripe.com' }), ctx(f, { COMPANIES_HOUSE_API_KEY: 'k' }));
  assert.equal(calls[0].headers.Authorization, `Basic ${Buffer.from('k:').toString('base64')}`);
  assert.ok(calls[0].url.includes('q=stripe'));
  assert.equal(get(out, 'title')!.value, 'Director, Chief Executive');
  assert.equal(get(out, 'company')!.value, 'STRIPE PAYMENTS UK LTD');
  assert.equal(get(out, 'profile')!.value, 'https://find-and-update.company-information.service.gov.uk/officers/abc/appointments');
  assert.equal(get(out, 'location')!.value, 'United States');
  assert.equal(get(out, 'title')!.confidence, 0.7); // partial company match
  assert.equal(out.filter((x) => x.field === 'title').length, 1); // resigned appointment skipped
  assert.ok(!JSON.stringify(out).includes('1988') && !JSON.stringify(out).includes('Secret'));
  assert.equal(calls.some((c) => c.url.includes('/company/2/') || c.url.includes('/company/3/')), false);
});

test('uk-companies-house: exact company gives 0.85; wrong person gives nothing', async () => {
  const { f } = fakeFetch([
    ['/search/companies', { items: [{ company_number: '9', title: 'ACME LIMITED', company_status: 'active' }] }],
    ['/company/9/officers', { items: [{ name: 'DOE, Jane', officer_role: 'director' }] }],
  ]);
  const hit = await ukCompaniesHouseProvider.run(q({ name: 'Jane Doe', company: 'Acme Ltd' }), ctx(f, { COMPANIES_HOUSE_API_KEY: 'k' }));
  assert.equal(get(hit, 'title')!.value, 'Director');
  assert.equal(get(hit, 'title')!.confidence, 0.85);
  const miss = await ukCompaniesHouseProvider.run(q({ name: 'John Doe', company: 'Acme' }), ctx(f, { COMPANIES_HOUSE_API_KEY: 'k' }));
  assert.deepEqual(miss, []);
});

test('fr-recherche-entreprises: dirigeant title, skips closed companies and legal persons', async () => {
  const { f, calls } = fakeFetch([
    ['recherche-entreprises', { results: [
      { siren: '1', nom_complet: 'FREE MOBILE', etat_administratif: 'A', dirigeants: [
        { nom: 'THOMAS', prenoms: 'NICOLAS HUBERT MARIE', qualite: 'Président de SAS', date_de_naissance: '1970-01', type_dirigeant: 'personne physique' },
        { denomination: 'DELOITTE', qualite: 'Commissaire aux comptes', type_dirigeant: 'personne morale' },
      ] },
      { siren: '2', nom_complet: 'FREE MOBILE', etat_administratif: 'C', dirigeants: [
        { nom: 'THOMAS', prenoms: 'NICOLAS', qualite: 'Gérant', type_dirigeant: 'personne physique' },
      ] },
      { siren: '3', nom_complet: 'OTHER CO', etat_administratif: 'A', dirigeants: [
        { nom: 'THOMAS', prenoms: 'NICOLAS', qualite: 'Gérant', type_dirigeant: 'personne physique' },
      ] },
    ] }],
  ]);
  const out = await frRechercheEntreprisesProvider.run(q({ name: 'Nicolas Thomas', company: 'Free Mobile' }), ctx(f));
  assert.ok(calls[0].url.includes('nom_personne=Thomas'));
  assert.deepEqual(out.filter((x) => x.field === 'title').map((x) => x.value), ['Président de SAS']);
  assert.equal(get(out, 'profile')!.value, 'https://annuaire-entreprises.data.gouv.fr/entreprise/1');
  assert.ok(!JSON.stringify(out).includes('1970'));
});

test('no-brreg: role code mapped to English, website match counts as exact, resigned roles skipped', async () => {
  const { f } = fakeFetch([
    ['/enheter?navn=', { _embedded: { enheter: [
      { organisasjonsnummer: '923609016', navn: 'EQUINOR ASA', hjemmeside: 'www.equinor.com' },
      { organisasjonsnummer: '999', navn: 'EQUINOR KONKURS AS', konkurs: true },
    ] } }],
    ['/enheter/923609016/roller', { rollegrupper: [
      { type: { kode: 'DAGL' }, roller: [{ type: { kode: 'DAGL', beskrivelse: 'Daglig leder' }, person: { fodselsdato: '1968-05-04', navn: { fornavn: 'Anders', etternavn: 'Opedal' }, erDoed: false }, avregistrert: false, fratraadt: false }] },
      { type: { kode: 'STYR' }, roller: [{ type: { kode: 'MEDL', beskrivelse: 'Styremedlem' }, person: { navn: { fornavn: 'Anders', etternavn: 'Opedal' } }, fratraadt: true }] },
    ] }],
  ]);
  const out = await noBrregProvider.run(q({ name: 'Anders Opedal', domain: 'equinor.com' }), ctx(f));
  assert.deepEqual(out.filter((x) => x.field === 'title').map((x) => x.value), ['Chief Executive (daglig leder)']);
  assert.equal(get(out, 'company')!.value, 'EQUINOR ASA');
  assert.equal(get(out, 'title')!.confidence, 0.85);
  assert.ok(!JSON.stringify(out).includes('1968'));
});

test('sec-edgar: requires SEC_USER_AGENT; ticker -> Form 4 -> officerTitle', async () => {
  const xml = `<ownershipDocument><issuer><issuerName>Apple Inc.</issuerName></issuer>
    <reportingOwner><reportingOwnerId><rptOwnerName>COOK TIMOTHY D</rptOwnerName></reportingOwnerId>
    <reportingOwnerRelationship><isDirector>true</isDirector><isOfficer>true</isOfficer><officerTitle>Chief Executive Officer</officerTitle></reportingOwnerRelationship></reportingOwner></ownershipDocument>`;
  const { f, calls } = fakeFetch([
    ['company_tickers.json', { 0: { cik_str: 320193, ticker: 'AAPL', title: 'Apple Inc.' }, 1: { cik_str: 1, ticker: 'APLE', title: 'Apple Hospitality REIT, Inc.' } }],
    ['efts.sec.gov', { hits: { hits: [
      { _id: '0000-25-1:old.xml', _source: { file_date: '2025-01-01', display_names: ['COOK TIMOTHY D  (CIK 0001214156)', 'Apple Inc.  (CIK 0000320193)'] } },
      { _id: '0001140361-26-038021:form4.xml', _source: { file_date: '2026-09-29', display_names: ['COOK TIMOTHY D  (CIK 0001214156)', 'Apple Inc.  (CIK 0000320193)'] } },
      { _id: '0000-26-2:x.xml', _source: { file_date: '2026-11-01', display_names: ['COOKE JANE  (CIK 0000000002)', 'Apple Inc.  (CIK 0000320193)'] } },
    ] } }],
    ['/Archives/edgar/data/320193/000114036126038021/form4.xml', xml],
  ]);
  assert.equal(secEdgarProvider.keyEnv, 'SEC_USER_AGENT');
  assert.deepEqual(await secEdgarProvider.run(q({ name: 'Tim Cook', domain: 'apple.com' }), ctx(f)), []);
  const out = await secEdgarProvider.run(q({ name: 'Tim Cook', domain: 'apple.com' }), ctx(f, { SEC_USER_AGENT: 'Me me@example.com' }));
  assert.equal(get(out, 'title')!.value, 'Chief Executive Officer');
  assert.equal(get(out, 'company')!.value, 'Apple Inc.');
  assert.equal(get(out, 'title')!.confidence, 0.8); // Tim ~ Timothy
  assert.ok(calls.every((c) => c.headers['User-Agent'] === 'Me me@example.com'));
  assert.ok(calls.some((c) => c.url.includes('ciks=0000320193')));
  assert.equal(calls.some((c) => c.url.includes('ciks=0000000001')), false); // only exact company names
});

test('sec-edgar: no exact company, or 10% owner only, gives nothing', async () => {
  const xml = `<reportingOwner><rptOwnerName>DOE JANE</rptOwnerName><isTenPercentOwner>1</isTenPercentOwner></reportingOwner>`;
  const { f } = fakeFetch([
    ['company_tickers.json', { 0: { cik_str: 5, ticker: 'ACME', title: 'Acme Corp' } }],
    ['efts.sec.gov', { hits: { hits: [{ _id: 'a-b-c:f.xml', _source: { file_date: '2026-01-01', display_names: ['DOE JANE  (CIK 0000000009)'] } }] } }],
    ['/Archives/', xml],
  ]);
  const e = { SEC_USER_AGENT: 'x x@example.com' };
  assert.deepEqual(await secEdgarProvider.run(q({ name: 'Jane Doe', company: 'Acme' }), ctx(f, e)), []);
  assert.deepEqual(await secEdgarProvider.run(q({ name: 'Jane Doe', company: 'Acmeco' }), ctx(f, e)), []);
});

test('uk-parliament: single match gives MP title; ambiguous names give nothing', async () => {
  const member = (id: number, name: string, end: string | null) => ({ value: {
    id, nameDisplayAs: name, latestParty: { name: 'Labour' }, thumbnailUrl: `https://t/${id}`,
    latestHouseMembership: { house: 1, membershipFrom: 'Somewhere', membershipEndDate: end },
  } });
  const one = fakeFetch([['Members/Search', { items: [member(1, 'Sir Keir Starmer', null), member(2, 'Keith Starmer', null)] }]]);
  const out = await ukParliamentProvider.run(q({ name: 'Keir Starmer', domain: 'parliament.uk' }), ctx(one.f));
  assert.equal(get(out, 'title')!.value, 'Member of Parliament for Somewhere (Labour)');
  assert.equal(get(out, 'profile')!.value, 'https://members.parliament.uk/member/1');
  const two = fakeFetch([['Members/Search', { items: [member(1, 'John Smith', null), member(3, 'John Smith', '2010-01-01T00:00:00')] }]]);
  assert.deepEqual(await ukParliamentProvider.run(q({ name: 'John Smith', domain: 'parliament.uk' }), ctx(two.f)), []);
});
