<p align="center">
  <img src="https://raw.githubusercontent.com/sk1122/openrich/main/assets/logo.svg" width="168" alt="openrich logo: a green valley inside a rounded tile">
</p>

<h1 align="center">openrich</h1>

<p align="center">
  <b>Free-first people enrichment.</b> One waterfall over 80 sources.<br>
  Give it a name and a company. Get back a work email, title, LinkedIn and profiles, each with a confidence score and the sources that agree.
</p>

<p align="center">
  <img alt="sources" src="https://img.shields.io/badge/sources-80-2f7d4f">
  <img alt="free" src="https://img.shields.io/badge/no--setup%20sources-38-3c9a5f">
  <img alt="deps" src="https://img.shields.io/badge/runtime%20deps-0-5aa870">
  <img alt="node" src="https://img.shields.io/badge/node-%E2%89%A522.13-6fb37f">
  <a href="https://www.npmjs.com/package/openrich"><img alt="npm" src="https://img.shields.io/npm/v/openrich?color=2f7d4f"></a>
</p>

---

## Why

Enrichment tools charge per lookup for data that is often public. openrich asks the free, open sources first
(GitHub, ORCID, Wikidata, Bluesky, company registries and 36 more). It uses your own free-plan API keys only
for the fields that are still missing, and it tracks each plan's quota so you never hit a paywall.

- **Free first.** 41 free sources; 38 work with no setup at all.
- **Pay nothing.** 39 free-tier APIs are used one at a time, only when needed, within their free quota.
- **Confidence, not guesses.** Every field says how sure it is and which sources agree.
- **Local only.** Results are cached on your machine. Nothing is shared.
- **Zero dependencies.** One small package, nothing else installed.

## Quick start

```bash
npx openrich person --name "Patrick Collison" --domain stripe.com --free-only
```

Or install it: `npm i -g openrich`, then `openrich …`. Needs Node 22.13 or newer.

Keys are optional. Put your own free-plan keys in `~/.openrich/.env`, one `KEY=value` per line
(see [`.env.example`](https://github.com/sk1122/openrich/blob/main/.env.example)). The cache lives in the same folder.

Real output, free sources only, no keys, 5–6 s:

```text
Patrick Collison @ stripe.com
  email     patrick@stripe.com                            0.88  gravatar+libravatar
  linkedin  https://www.linkedin.com/in/patrickcollison   0.97  parallel-search+wikidata
  company   Stripe                                        0.95  wikidata+github
  twitter   https://x.com/patrickc                        0.98  wikidata+keybase
  website   https://patrickcollison.com/                  0.98  wikidata+github+hackernews
  location  San Francisco                                 0.95  keybase+github
  github    https://github.com/pc                         0.97  keybase+github
  bio       Patrick Collison is an Irish entrepreneur, …  0.85  wikipedia
  …         photo, profile, title, name
```

A trace line under the result lists every source that ran, with its time and result.

## How it works

A lookup runs in two stages. The free stage asks every open source in parallel. The free-tier stage is a
waterfall: it calls one keyed API at a time, and only while a wanted field is still weak.

<p align="center"><img src="https://raw.githubusercontent.com/sk1122/openrich/main/assets/diagrams/flow.svg" alt="How a lookup flows: free sources in parallel, merge, then the free-tier waterfall"></p>

<details><summary>diagram source (mermaid)</summary>

```mermaid
flowchart LR
    Q([name + domain<br/>or email<br/>or GitHub login]) --> F

    subgraph F [Stage 1: free sources, in parallel]
      direction TB
      F1[GitHub · pattern · Gravatar · OpenPGP]
      F2[Wikidata · Wikipedia · ORCID · OpenAlex …]
      F3[GitLab · npm · Hacker News · Bluesky …]
      F4[Companies House · SEC EDGAR · Brreg …]
    end

    F --> M{{"merge<br/>1 − Π(1 − c)"}}
    M --> C{wanted field<br/>below 0.8?}
    C -- no --> R([result + sources])
    C -- yes --> W

    subgraph W [Stage 2: free-tier waterfall, one at a time]
      direction TB
      W1[profile finders] --> W2[verifiers] --> W3[email finders] --> W4[AI research] --> W5[one-time grants]
    end

    W -- "new inputs<br/>(email, username)" --> F
    W --> M
```

</details>

### Stage 1: free sources

Each source starts as soon as its inputs exist. It does not wait for a round to finish.
When one source finds something new (a confirmed email, a GitHub login, an X handle), the sources that
need it start right away.

<p align="center"><img src="https://raw.githubusercontent.com/sk1122/openrich/main/assets/diagrams/free-stage.svg" alt="Free stage: sources start as soon as their inputs exist"></p>

<details><summary>diagram source (mermaid)</summary>

```mermaid
sequenceDiagram
    autonumber
    participant R as router
    participant G as GitHub
    participant P as pattern
    participant V as Gravatar / OpenPGP
    participant D as dev platforms
    R->>G: search "Patrick Collison" + stripe.com
    R->>P: guess first@stripe.com, flast@ …
    G-->>R: login "pcollison", commit email
    Note over R: new inputs: username, email
    R->>V: profile for the email
    R->>D: npm / GitLab / HN for "pcollison"
    V-->>R: avatar, name confirmed
    D-->>R: bio, links
    Note over R: free budget 10 s, then merge
```

</details>

- Each request has a timeout (`ENRICH_TIMEOUT_MS`, default 6 s).
- The whole stage has a budget (`ENRICH_FREE_BUDGET_MS`, default 10 s).
- A source reruns on new inputs only if it opts in, and at most 3 times.

### Stage 2: free-tier waterfall

The router picks the next keyed provider only while `email`, `title`, `company` or `linkedin` is below
0.8 confidence. After each call it runs Stage 1 again with whatever is new.

<p align="center"><img src="https://raw.githubusercontent.com/sk1122/openrich/main/assets/diagrams/waterfall.svg" alt="Free-tier waterfall order"></p>

<details><summary>diagram source (mermaid)</summary>

```mermaid
flowchart TD
    A[need a field?] -->|yes| B[cheap profile finders<br/>exa-people · parallel-entity]
    B --> C[recurring verifiers<br/>check the best email candidate]
    C --> D[recurring email finders<br/>prospeo · enrow · getprospect · hunter · tomba …]
    D --> E[AI research<br/>pdl · parallel-task · exa-websets]
    E --> F[one-time grants<br/>emailable · bouncer · kickbox …]
    A -->|no| Z[stop]
```

</details>

Rules the waterfall keeps:

- **Recurring free quota before one-time credits.** Monthly plans refill. One-time grants do not.
- **A verifier never checks the same candidate twice.**
- **A provider that answers 402 or 429 is skipped** for the rest of the period.
- **Calls that cost credits even on a miss** (`chargesOnMiss`) are counted every time.

### Merge

The same value from independent sources raises confidence:

```
confidence = 1 − (1 − c₁)(1 − c₂)…(1 − cₙ)
```

Two sources at 0.6 give 0.84. A confirmed email also teaches the domain's pattern (for example
`{first}.{last}`), so the next person at that company gets a strong guess for free.

### Right person, not a namesake

Many people share a name, and copycat accounts copy a famous person's name, company, bio and website.
So every source scores a profile match by its evidence:

| Evidence | Confidence |
|---|---|
| **Linked**: the person's own site links to the account, or a confirmed account links to it | 0.9 |
| **Claimed**: name and company both match, but only as text on the profile | 0.7 at most |
| **Name only**, and it is the one profile with that name in the results | 0.5 |
| Name only, with namesakes | dropped |

A claimed match stays below the 0.8 "confident" line until a second, independent source agrees.

## Sources

**80 sources**: 41 with no key, 23 free-tier finders, 16 free-tier verifiers.

<details open>
<summary><b>Free, no key (41)</b></summary>

| Group | Sources |
|---|---|
| Core | github, email pattern, gravatar, openpgp |
| Knowledge | wikidata, wikipedia |
| Research | orcid, openalex, semantic-scholar, inspire-hep, nsf-awards, nih-reporter, europe-pmc, openreview |
| Dev platforms | gitlab, stackexchange, hackernews, devto, keybase, npm, crates, rubygems, metacpan, launchpad, huggingface, codeberg, dockerhub |
| Social and web | bluesky, mastodon, nostr-nip05, medium, team-page, humans-txt, wkd, libravatar |
| Registries | uk-companies-house¹, fr-recherche-entreprises, no-brreg, sec-edgar², uk-parliament |
| Web search | parallel-search (keyless MCP) |

<sub>¹ free key. ² needs `ENRICH_CONTACT` with an email, per SEC rules.</sub>
</details>

<details>
<summary><b>Free-tier email and profile finders (23)</b></summary>

| Provider | Free quota | Key |
|---|---|---|
| exa-people | 2000/month | `EXA_API_KEY` |
| parallel-entity | 1000/month | `PARALLEL_API_KEY` |
| prospeo | 100/month | `PROSPEO_API_KEY` |
| enrow | 50/month | `ENROW_API_KEY` or `openrich login enrow` |
| getprospect | 50/month | `GETPROSPECT_API_KEY` |
| hunter | 50/month | `HUNTER_API_KEY` |
| tomba | 25/month | `TOMBA_KEY` |
| snov | 50/month | `SNOV_CLIENT_ID` |
| skrapp | 50/month | `SKRAPP_API_KEY` |
| surfe | 20/month | `SURFE_API_KEY` |
| minelead | 25/month | `MINELEAD_API_KEY` |
| getemail | 10/month | `GETEMAIL_API_KEY` |
| cufinder | 16/month | `CUFINDER_API_KEY` |
| datagma | 100/month | `DATAGMA_API_KEY` |
| diffbot | 400/month | `DIFFBOT_TOKEN` |
| apollo | 75/month | `APOLLO_API_KEY` |
| pdl | 100/month | `PDL_API_KEY` |
| parallel-task | 500/month | `PARALLEL_API_KEY` |
| exa-websets | 150/month | `EXA_API_KEY` |
| google-kg | 100000/day | `GOOGLE_KG_API_KEY` |
| voilanorbert | 50 one-time | `VOILANORBERT_API_KEY` |
| dropcontact | 50 one-time | `DROPCONTACT_API_KEY` |
| icypeas | 50 one-time | `ICYPEAS_API_KEY` |
</details>

<details>
<summary><b>Free-tier email verifiers (16)</b></summary>

| Provider | Free quota | Key |
|---|---|---|
| mailboxvalidator | 300/month | `MAILBOXVALIDATOR_API_KEY` |
| verifalia | 25/day | `VERIFALIA_USER` |
| reoon | 20/day | `REOON_API_KEY` |
| zerobounce | 100/month | `ZEROBOUNCE_API_KEY` |
| quickemailverification | 100/month | `QEV_API_KEY` |
| abstract-email | 100/month | `ABSTRACT_EMAIL_API_KEY` |
| enrow-verify | 200/month | `ENROW_API_KEY` |
| hunter-verify | 100/month | `HUNTER_API_KEY` |
| getprospect-verify | 1250 one-time | `GETPROSPECT_API_KEY` |
| emailable | 250 one-time | `EMAILABLE_API_KEY` |
| millionverifier | 100 one-time | `MILLIONVERIFIER_API_KEY` |
| bouncer | 100 one-time | `BOUNCER_API_KEY` |
| clearout | 100 one-time | `CLEAROUT_API_TOKEN` |
| debounce | 100 one-time | `DEBOUNCE_API_KEY` |
| kickbox | 100 one-time | `KICKBOX_API_KEY` |
| neverbounce | 10 one-time | `NEVERBOUNCE_API_KEY` |
</details>

Run `openrich providers` to see which are on and how much quota is left.

**Left out on purpose:** breach and leak data, court and inmate records, salary lists, gaming sites, and
sources that block bots (DBLP) or forbid this use. The research behind every choice (426 sources reviewed)
is in [`research/people-sources.md`](https://github.com/sk1122/openrich/blob/main/research/people-sources.md).

## Usage

```bash
openrich person --name "Linus Torvalds" --domain linux-foundation.org
openrich person --email torvalds@linux-foundation.org
openrich person --github torvalds
openrich eval people.csv          # score against people whose email you know
openrich providers                # what is on, quota left
openrich serve --port 8787        # HTTP: POST /enrich {name, domain, ...}, POST /mcp
openrich mcp                      # MCP server on stdio, for AI agents
openrich login enrow              # sign in to a provider's MCP server
openrich mcp-tools enrow          # list that server's tools
```


### HTTP

```bash
curl -s localhost:8787/enrich -H 'content-type: application/json' \
  -d '{"name":"Grace Hopper","company":"US Navy"}'
```

## Use it from AI agents (MCP)

openrich is an MCP server too, so Claude Code, Cursor, Claude Desktop or any agent can look people up.

```bash
claude mcp add openrich -- npx -y openrich mcp
```

Or for any client that takes a JSON config:

```json
{ "mcpServers": { "openrich": { "command": "npx", "args": ["-y", "openrich", "mcp"] } } }
```

| Tool | What it does |
|---|---|
| `enrich_person` | `{name, domain}` or `{email}` or `{github}` → each field with value, confidence and sources. `free_only: true` skips free-tier credits. |
| `list_sources` | Every source, whether it is on, and the free quota left. |

Remote agents can use the same tools over HTTP: `openrich serve`, then `POST http://127.0.0.1:8787/mcp`.

## Calling MCP servers as APIs

Some providers give their free plan only through an MCP server (Enrow is one). `src/mcp/` is a small MCP
client: Streamable HTTP, JSON-RPC, OAuth with dynamic client registration and PKCE. A provider calls
`tools/call` the same way it calls a REST endpoint.

<p align="center"><img src="https://raw.githubusercontent.com/sk1122/openrich/main/assets/diagrams/mcp-login.svg" alt="MCP sign-in and call sequence"></p>

<details><summary>diagram source (mermaid)</summary>

```mermaid
sequenceDiagram
    participant U as you
    participant O as openrich
    participant A as provider auth
    participant M as provider MCP
    U->>O: openrich login enrow
    O->>A: register client, PKCE challenge
    O-->>U: open sign-in URL
    U->>A: sign in with your own account
    A-->>O: code → 127.0.0.1 callback
    O->>A: exchange code + verifier
    A-->>O: access token (saved to .env)
    O->>M: tools/call find_email {...}
    M-->>O: result
```

</details>

Keyless servers work too: Parallel's web search MCP needs no token.

## Settings

| Variable | Default | What it does |
|---|---|---|
| `ENRICH_CONTACT` | none | Your contact (email or URL) in the User-Agent. Wikimedia allows ~20× more requests with it. SEC requires it. |
| `ENRICH_TIMEOUT_MS` | 6000 | Timeout per request. |
| `ENRICH_FREE_BUDGET_MS` | 10000 | Total time for the free stage. |
| `OPENRICH_HOME` | `~/.openrich` | Folder for keys (`.env`) and the cache. |
| `ENRICH_DB` | `~/.openrich/db.sqlite` | Where the cache, quotas and learned patterns live. |
| `OPENRICH_OPENALEX` | `~/.openrich/openalex.sqlite` | Local OpenAlex file (see [Local mode](#local-mode-optional)). |
| `OPENRICH_LOCAL` | on | Set `off` to ignore the local file and call the API. |
| `PARALLEL_KEYLESS` | on | Set `off` to skip Parallel's keyless search. |
| `*_API_KEY` | none | Free-plan keys. See [`.env.example`](https://github.com/sk1122/openrich/blob/main/.env.example). |

## Cache

Everything is stored in one local SQLite file (`node:sqlite`):

| Table | Holds |
|---|---|
| `cache` | each provider's answers, plus whole lookups (row `lookup`) keyed on the original query and the enabled sources |
| `quota` | calls used per provider per period |
| `patterns` | learned email patterns per domain |
| `domain_info` | MX and mail host per domain |

A repeat lookup is answered from the `lookup` row without calling any source. Adding a key or changing the wanted fields runs a fresh lookup; `--fresh` forces one.

The cache is never shared. A shared cache would turn this into a data broker.

## Local mode (optional)

Build a local copy of OpenAlex authors once, and the `openalex` source reads it instead of calling the API: about 1 ms per lookup, no network, no rate limit.

Needs the [DuckDB](https://duckdb.org) CLI, for the build step only. openrich itself still has zero dependencies and reads the file with `node:sqlite`.

```bash
brew install duckdb
npm run build:local -- --sample   # ~50 MB download, 17 MB test file (openalex-sample.sqlite)
npm run build:local               # full build: ~20–25 GB read from S3, 1–3 GB file kept
```

DuckDB reads only the needed columns of the public [OpenAlex snapshot](https://docs.openalex.org/download-all-data/openalex-snapshot) (CC0) straight from S3, so the full snapshot is never stored. It keeps authors with at least 2 works and an institution (current, or active in the last 3 years): name, ORCID, works count, institutions and their homepages. Same matching rule as the API path. Re-run monthly for fresh data.

## Speed

The free stage is event-driven, not round-based. On a laptop:

| | before | now |
|---|---|---|
| full lookup, cold | ~36 s | 5–8 s |
| repeat lookup, cached | ~2.6 s | **1 ms** (0.09 s for the whole command) |

## Layout

```text
src/
  cli.ts            commands
  router.ts         two-stage router, merge, quotas
  store.ts          SQLite cache
  env.ts            loads .env first
  mcp/              MCP server (for agents), MCP client + OAuth (for providers)
  providers/        one file per source group
    knowledge.ts research.ts devplatforms.ts social.ts registries.ts
    finders.ts verifiers.ts freetier.ts websearch.ts index.ts
  local/            local OpenAlex reader
  util/             http, names, matching
local/build.sh      builds the local OpenAlex file (DuckDB)
test/               node:test, no network (mocked fetch)
bench/              accuracy benchmark (Wikidata answer key)
research/           the source review
```

## Benchmark

Our own benchmark, not a third-party one: anyone can rerun it from [`bench/`](https://github.com/sk1122/openrich/tree/main/bench).
The answers come from Wikidata (public, community-curated): 60 people whose GitHub, X or LinkedIn is recorded there.
Wikidata, Wikipedia and Google KG are switched off during the run, since they hold the answers. No LLM is used.
The sample leans towards researchers and open-source developers, and only 2 of the 60 have a public email, so email is not graded here.

Run on 2026-12-05, any confidence:

| Field | Free sources only | Free + free-tier waterfall | Precision (waterfall) |
|---|---|---|---|
| GitHub | 5 / 60 (8%) | **18 / 60 (30%)** | 95% |
| X | 1 / 24 (4%) | **7 / 24 (29%)** | 100% |
| LinkedIn | 19 / 30 (63%) | **22 / 30 (73%)** | 96% |
| Time per lookup | 6.9 s | 19 s | |

The waterfall used People Data Labs, Prospeo, Hunter, GetProspect and Enrow on their free plans, called only while a field was still missing.
People Data Labs did most of the extra work (31 hits in 60 calls; 11 GitHub and 6 X accounts the free sources missed).
At confidence ≥ 0.8, LinkedIn goes from 0 to 13: one web-search match is capped at 0.7, and a second source agreeing lifts it.

```bash
node bench/run.ts                          # free sources only, costs nothing
node bench/run.ts --with pdl,hunter,enrow  # then the waterfall with these keys (uses their credits)
node bench/run.ts --only pdl               # one source alone
```

Each person prints a progress line with the paid sources called; the end shows calls, hits and errors per paid source.

## Develop

```bash
npm test             # 115 tests, no network
npm run typecheck    # tsc --noEmit
node bench/build.ts   # answer key: 60 people with GitHub/X/LinkedIn curated on Wikidata (hashed)
node bench/run.ts     # grade against it (see Benchmark)
```

The benchmark uses no LLM. A run where sources hit rate limits is reported as invalid instead of scored.

Adding a source: write a `Provider` (`id`, `kind`, `needs`, `run`) in the right file under
`src/providers/`, add a test with a mocked fetch, and add it to `DEFAULT_PROVIDERS` in
`src/providers/index.ts`.

## License

MIT. See [LICENSE](https://github.com/sk1122/openrich/blob/main/LICENSE).
