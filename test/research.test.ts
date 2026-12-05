import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  europePmcProvider,
  inspireHepProvider,
  nihReporterProvider,
  nsfAwardsProvider,
  openalexProvider,
  openreviewProvider,
  orcidProvider,
  orgMatches,
  plausibleLocal,
  RESEARCH_PROVIDERS,
  semanticScholarProvider,
} from '../src/providers/research.ts';
import { normalizeQuery } from '../src/util/names.ts';
import { QuotaExceeded } from '../src/util/http.ts';
import type { Finding, PersonQuery, Provider } from '../src/types.ts';

type Routes = Record<string, unknown>;

/** Fake fetch: first route whose key is a substring of the URL wins. A number value is an HTTP status. */
function fakeFetch(routes: Routes): typeof fetch & { urls: string[] } {
  const urls: string[] = [];
  const f = (async (input: any) => {
    const url = String(input);
    urls.push(url);
    for (const [k, v] of Object.entries(routes)) {
      if (!url.includes(k)) continue;
      if (typeof v === 'number') return new Response('nope', { status: v });
      return new Response(JSON.stringify(v), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch & { urls: string[] };
  f.urls = urls;
  return f;
}

async function run(p: Provider, q: PersonQuery, routes: Routes, env: Record<string, string> = { OPENRICH_LOCAL: 'off' }): Promise<Finding[]> {
  return p.run(normalizeQuery(q), { fetch: fakeFetch(routes), env, log: () => {}, store: null as any });
}

const get = (fs: Finding[], field: string) => fs.filter((f) => f.field === field).map((f) => f.value);

test('helpers: org match forms and mailbox plausibility', () => {
  const q = normalizeQuery({ name: 'Yann LeCun', domain: 'nyu.edu' });
  assert.ok(orgMatches('New York University', q));
  assert.ok(orgMatches('NYU', q));
  assert.ok(orgMatches('Courant Institute, New York University, NY', q));
  assert.ok(!orgMatches('Columbia University', q));
  assert.ok(orgMatches('University of Toronto', normalizeQuery({ name: 'G H', domain: 'utoronto.ca' })));
  assert.ok(plausibleLocal('jane.doe', 'Jane', 'Doe'));
  assert.ok(plausibleLocal('fli', 'Fei', 'Li'));
  assert.ok(!plausibleLocal('guohongli', 'Fei', 'Li'));
  assert.ok(plausibleLocal('witten', 'Edward', 'Witten'));
  assert.ok(!plausibleLocal('info', 'Edward', 'Witten'));
});

test('needs: name plus company or domain', () => {
  for (const p of RESEARCH_PROVIDERS) {
    assert.equal(p.needs(normalizeQuery({ name: 'Jane Doe', domain: 'acme.edu' })), true, p.id);
    assert.equal(p.needs(normalizeQuery({ name: 'Jane Doe' })), false, p.id);
    assert.equal(p.needs(normalizeQuery({ domain: 'acme.edu' })), false, p.id);
  }
});

const oaAuthor = (inst: string, id = 'A1', instId = 'I1') => ({
  id: `https://openalex.org/${id}`,
  display_name: 'Jane Doe',
  orcid: 'https://orcid.org/0000-0001-2345-6789',
  last_known_institutions: [{ id: `https://openalex.org/${instId}`, display_name: inst }],
  affiliations: [],
});

test('openalex: match maps institution, orcid, profile; namesake elsewhere returns []', async () => {
  const q = { name: 'Jane Doe', domain: 'acme.edu', company: 'Acme University' };
  const hit = await run(openalexProvider, q, { 'api.openalex.org/authors': { results: [oaAuthor('Other College', 'A0', 'I0'), oaAuthor('Acme University')] } });
  assert.deepEqual(get(hit, 'company'), ['Acme University']);
  assert.deepEqual(get(hit, 'orcid'), ['https://orcid.org/0000-0001-2345-6789']);
  assert.deepEqual(get(hit, 'profile'), ['https://openalex.org/A1']);
  const miss = await run(openalexProvider, q, {
    'api.openalex.org/authors': { results: [oaAuthor('Other College')] },
    'api.openalex.org/institutions': { results: [{ id: 'https://openalex.org/I1', homepage_url: 'https://www.other.edu' }] },
  });
  assert.deepEqual(miss, []);
  const wrongName = await run(openalexProvider, q, { 'api.openalex.org/authors': { results: [{ ...oaAuthor('Acme University'), display_name: 'John Doe' }] } });
  assert.deepEqual(wrongName, []);
});

test('openalex: institution matched by homepage domain', async () => {
  const r = await run(openalexProvider, { name: 'Jane Doe', domain: 'ac.edu' }, {
    'api.openalex.org/authors': { results: [oaAuthor('Big Name Institute')] },
    'api.openalex.org/institutions': { results: [{ id: 'https://openalex.org/I1', display_name: 'Big Name Institute', homepage_url: 'https://www.ac.edu/' }] },
  });
  assert.deepEqual(get(r, 'company'), ['Big Name Institute']);
});

const orcidRecord = (org: string, email: string, ended = false) => ({
  person: {
    emails: { email: email ? [{ email }] : [] },
    'researcher-urls': { 'researcher-url': [{ url: { value: 'https://jane.example.org' } }] },
  },
  'activities-summary': {
    employments: {
      'affiliation-group': [{ summaries: [{ 'employment-summary': { 'role-title': 'Professor', organization: { name: org }, 'end-date': ended ? { year: { value: '2010' } } : null } }] }],
    },
  },
});

test('orcid: current job + email at domain; personal email split; past job only returns []', async () => {
  const q = { name: 'Jane Doe', domain: 'acme.edu', company: 'Acme University' };
  const search = { 'expanded-result': [{ 'orcid-id': '0000-0001-2345-6789', 'given-names': 'Jane', 'family-names': 'Doe', 'institution-name': ['Acme University'], email: [] }] };
  const r = await run(orcidProvider, q, { 'expanded-search': search, '/record': orcidRecord('Acme University', 'jane@cs.acme.edu') });
  assert.deepEqual(get(r, 'orcid'), ['https://orcid.org/0000-0001-2345-6789']);
  assert.deepEqual(get(r, 'company'), ['Acme University']);
  assert.deepEqual(get(r, 'title'), ['Professor']);
  assert.deepEqual(get(r, 'email'), ['jane@cs.acme.edu']);
  assert.equal(r.find((f) => f.field === 'email')!.confidence, 0.9);
  assert.deepEqual(get(r, 'website'), ['https://jane.example.org']);
  const personal = await run(orcidProvider, q, { 'expanded-search': search, '/record': orcidRecord('Acme University', 'jane@gmail.com') });
  assert.deepEqual(get(personal, 'personal_email'), ['jane@gmail.com']);
  assert.deepEqual(get(personal, 'email'), []);
  const past = await run(orcidProvider, q, { 'expanded-search': search, '/record': orcidRecord('Acme University', '', true) });
  assert.deepEqual(past, []);
  const namesake = await run(orcidProvider, q, { 'expanded-search': { 'expanded-result': [{ ...search['expanded-result'][0], 'institution-name': ['Other College'] }] } });
  assert.deepEqual(namesake, []);
});

test('semantic-scholar: affiliation required; 429 raises QuotaExceeded', async () => {
  const q = { name: 'Jane Doe', domain: 'acme.edu' };
  const data = (aff: string[]) => ({ data: [{ name: 'Jane Doe', affiliations: aff, homepage: null, url: 'https://www.semanticscholar.org/author/1', externalIds: { ORCID: '0000-0001-2345-6789' } }] });
  const r = await run(semanticScholarProvider, q, { semanticscholar: data(['Acme']) });
  assert.deepEqual(get(r, 'company'), ['Acme']);
  assert.deepEqual(get(r, 'profile'), ['https://www.semanticscholar.org/author/1']);
  assert.deepEqual(get(r, 'orcid'), ['https://orcid.org/0000-0001-2345-6789']);
  assert.deepEqual(await run(semanticScholarProvider, q, { semanticscholar: data(['Other']) }), []);
  await assert.rejects(run(semanticScholarProvider, q, { semanticscholar: 429 }), QuotaExceeded);
});

test('nsf-awards: newest matching award; email at domain vs personal; other institution []', async () => {
  const q = { name: 'Jane Doe', domain: 'acme.edu' };
  const award = (id: string, start: string, awardee: string, email: string) => ({ id, startDate: start, awardeeName: awardee, piFirstName: 'Jane', piLastName: 'Doe', piEmail: email });
  const r = await run(nsfAwardsProvider, q, {
    'api.nsf.gov': { response: { award: [award('1', '01/01/2010', 'Acme University', 'old@acme.edu'), award('2', '01/01/2022', 'Acme University', 'jdoe@acme.edu')] } },
  });
  assert.deepEqual(get(r, 'email'), ['jdoe@acme.edu']);
  assert.equal(r.find((f) => f.field === 'email')!.confidence, 0.85);
  assert.deepEqual(get(r, 'company'), ['Acme University']);
  assert.equal(r.find((f) => f.field === 'title')!.confidence, 0.4);
  const personal = await run(nsfAwardsProvider, q, { 'api.nsf.gov': { response: { award: [award('3', '01/01/2022', 'Acme University', 'jane@gmail.com')] } } });
  assert.deepEqual(get(personal, 'personal_email'), ['jane@gmail.com']);
  const other = await run(nsfAwardsProvider, q, { 'api.nsf.gov': { response: { award: [award('4', '01/01/2022', 'Other College', 'jane@other.edu')] } } });
  assert.deepEqual(other, []);
});

test('nih-reporter: org match only, title-cased', async () => {
  const q = { name: 'Jane Doe', company: 'Acme University' };
  const proj = (org: string) => ({ project_num: 'R01', fiscal_year: 2020, organization: { org_name: org }, principal_investigators: [{ first_name: 'Jane', last_name: 'Doe' }] });
  const r = await run(nihReporterProvider, q, { 'reporter.nih.gov': { results: [proj('ACME UNIVERSITY')] } });
  assert.deepEqual(get(r, 'company'), ['Acme University']);
  assert.deepEqual(await run(nihReporterProvider, q, { 'reporter.nih.gov': { results: [proj('OTHER COLLEGE')] } }), []);
});

test('europe-pmc: email only when local part fits the person and domain matches', async () => {
  const q = { name: 'Jane Doe', domain: 'acme.edu' };
  const res = (aff: string, first = 'Jane') => ({
    resultList: { result: [{ id: '1', source: 'MED', authorList: { author: [{ firstName: first, lastName: 'Doe', authorId: { type: 'ORCID', value: '0000-0001-2345-6789' }, authorAffiliationDetailsList: { authorAffiliation: [{ affiliation: aff }] } }] } }] },
  });
  const r = await run(europePmcProvider, q, { europepmc: res('Dept of Biology, Acme University, Town, USA. jane.doe@acme.edu.') });
  assert.deepEqual(get(r, 'email'), ['jane.doe@acme.edu']);
  assert.equal(r.find((f) => f.field === 'email')!.confidence, 0.8);
  assert.deepEqual(get(r, 'orcid'), ['https://orcid.org/0000-0001-2345-6789']);
  const lab = await run(europePmcProvider, q, { europepmc: res('Acme University, Town. labinfo@acme.edu') });
  assert.deepEqual(get(lab, 'email'), []);
  const offDomain = await run(europePmcProvider, q, { europepmc: res('Acme University, Town. jane.doe@gmail.com') });
  assert.deepEqual(get(offDomain, 'email'), []);
  const namesake = await run(europePmcProvider, q, { europepmc: res('Acme University, Town. jdoe@acme.edu', 'John') });
  assert.deepEqual(namesake, []);
});

test('openreview: masked email domain or current history; namesake []', async () => {
  const q = { name: 'Jane Doe', domain: 'acme.edu' };
  const prof = (domain: string, emails: string[], inst = 'Acme U') => ({
    profiles: [{ id: '~Jane_Doe1', content: { names: [{ fullname: 'Jane Doe' }], emails, history: [{ position: 'PhD student', start: 2021, end: null, institution: { name: inst, domain } }] } }],
  });
  const r = await run(openreviewProvider, q, { openreview: prof('acme.edu', ['****@acme.edu']) }, { OPENREVIEW_TOKEN: 't' });
  assert.deepEqual(get(r, 'title'), ['PhD student']);
  assert.deepEqual(get(r, 'company'), ['Acme U']);
  assert.deepEqual(get(r, 'profile'), ['https://openreview.net/profile?id=~Jane_Doe1']);
  assert.deepEqual(await run(openreviewProvider, q, { openreview: prof('other.edu', ['****@other.edu'], 'Other U') }, { OPENREVIEW_TOKEN: 't' }), []);
});

test('inspire-hep: current position, public emails, ids; hidden email ignored', async () => {
  const q = { name: 'Jane Doe', domain: 'acme.edu' };
  const hit = (inst: string) => ({
    hits: { hits: [{ metadata: {
      control_number: 42,
      name: { value: 'Doe, Jane' },
      positions: [{ institution: inst, current: true }],
      email_addresses: [{ value: 'jane@acme.edu' }, { value: 'secret@acme.edu', hidden: true }],
      ids: [{ schema: 'ORCID', value: '0000-0001-2345-6789' }, { schema: 'TWITTER', value: 'janedoe' }],
      urls: [{ value: 'https://jane.example.org' }],
    } }] },
  });
  const r = await run(inspireHepProvider, q, { inspirehep: hit('Acme U.') });
  assert.deepEqual(get(r, 'company'), ['Acme U.']);
  assert.deepEqual(get(r, 'email'), ['jane@acme.edu']);
  assert.deepEqual(get(r, 'orcid'), ['https://orcid.org/0000-0001-2345-6789']);
  assert.deepEqual(get(r, 'twitter'), ['https://x.com/janedoe']);
  assert.deepEqual(get(r, 'profile'), ['https://inspirehep.net/authors/42']);
  const other = hit('Other U.');
  other.hits.hits[0].metadata.email_addresses = [{ value: 'jane@other.edu' }];
  assert.deepEqual(await run(inspireHepProvider, q, { inspirehep: other }), []);
});
