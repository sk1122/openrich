#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
import { envFileForWrite } from './env.ts';
import { parseArgs } from 'node:util';
import { existsSync, readFileSync } from 'node:fs';
import { enrich, isEnabled } from './router.ts';
import { evaluate } from './eval.ts';
import { serve } from './server.ts';
import { DEFAULT_PROVIDERS } from './providers/index.ts';
import { Store } from './store.ts';
import { mcpLogin } from './mcp/oauth.ts';
import { McpClient } from './mcp/client.ts';
import { serveStdio } from './mcp/server.ts';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/** Providers whose free plan works only through their MCP server: sign in once, token goes to .env. */
const MCP_LOGINS: Record<string, { url: string; env: string }> = {
  enrow: { url: 'https://mcp.enrow.io/mcp', env: 'ENROW_MCP_TOKEN' },
};
import type { EnrichResult } from './types.ts';


const HELP = `openrich: free-first people enrichment (one waterfall over 80+ free sources)

  openrich person --name "Jane Doe" --domain acme.com [--company Acme] [--email x@y] [--github login]
                [--free-only] [--fresh] [--only github,pattern] [--json] [--verbose]
  openrich eval people.csv [--free-only] [--json]     # CSV columns: name, domain|company, email
  openrich providers                                  # what is enabled, quota left
  openrich serve [--port 8787]                        # HTTP API on localhost (POST /enrich, POST /mcp)
  openrich mcp                                        # MCP server on stdio, for AI agents
  openrich login enrow                                # sign in to a provider's MCP server (free plan via MCP)
  openrich mcp-tools enrow                            # list that MCP server's tools

Keys (optional, your own free-plan accounts) go in ~/.openrich/.env (or ./.env), KEY=value per line:
  GITHUB_TOKEN  HUNTER_API_KEY  PDL_API_KEY  ENROW_API_KEY  GETPROSPECT_API_KEY  GRAVATAR_API_KEY
  REACHER_URL   (self-hosted Reacher, needs a server with outbound port 25)
`;

function printResult(r: EnrichResult, verbose: boolean) {
  const rows = Object.entries(r.best).map(([f, v]) => [f, v!.value, v!.confidence.toFixed(2), v!.sources.join('+')]);
  const w = [0, 1, 2].map((i) => Math.max(...rows.map((x) => x[i].length), 6));
  console.log(`\n${r.query.name ?? r.query.email ?? r.query.github}${r.query.domain ? ` @ ${r.query.domain}` : ''}`);
  for (const x of rows) console.log(`  ${x[0].padEnd(w[0])}  ${x[1].padEnd(w[1])}  ${x[2].padEnd(w[2])}  ${x[3]}`);
  if (verbose) {
    for (const [f, alts] of Object.entries(r.alternatives)) for (const a of alts!) console.log(`  (alt ${f}) ${a.value} ${a.confidence.toFixed(2)} ${a.sources.join('+')}`);
  }
  console.log('\n  trace: ' + r.trace.map((t) => `${t.provider}:${t.status}${t.ms ? `(${t.ms}ms)` : ''}`).join('  '));
  if (verbose) for (const t of r.trace) if (t.note) console.log(`    ${t.provider}: ${t.note}`);
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (cmd === '--version' || cmd === '-V' || cmd === 'version') {
    console.log(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version);
    return;
  }
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      name: { type: 'string' }, domain: { type: 'string' }, company: { type: 'string' },
      email: { type: 'string' }, github: { type: 'string' }, only: { type: 'string' },
      'free-only': { type: 'boolean' }, fresh: { type: 'boolean' }, json: { type: 'boolean' },
      verbose: { type: 'boolean', short: 'v' }, port: { type: 'string' },
    },
  });
  const opts = {
    freeTier: !values['free-only'],
    fresh: values.fresh,
    only: values.only?.split(','),
    log: values.verbose ? (m: string) => console.error(`  · ${m}`) : undefined,
  };

  if (cmd === 'person') {
    const r = await enrich({ name: values.name, domain: values.domain, company: values.company, email: values.email, github: values.github }, opts);
    if (values.json) console.log(JSON.stringify(r, null, 2));
    else printResult(r, Boolean(values.verbose));
  } else if (cmd === 'eval') {
    if (!positionals[0]) throw new Error('usage: enrich eval people.csv');
    const rep = await evaluate(positionals[0], opts);
    if (values.json) return console.log(JSON.stringify(rep, null, 2));
    const pct = (n: number) => `${((100 * n) / Math.max(rep.people, 1)).toFixed(0)}%`;
    console.log(`people: ${rep.people}`);
    console.log(`email found (>= threshold): ${rep.emailFound} (${pct(rep.emailFound)})`);
    console.log(`email correct: ${rep.emailCorrect} (${pct(rep.emailCorrect)}), wrong: ${rep.emailWrong}`);
    console.log(`free-tier API calls: ${rep.freeTierCalls}`);
    console.log('per source (returned / correct):');
    for (const [s, v] of Object.entries(rep.sources).sort((a, b) => b[1].correct - a[1].correct)) console.log(`  ${s.padEnd(12)} ${v.returned} / ${v.correct}`);
    for (const r of rep.rows) console.log(`  ${r.correct ? 'OK ' : '-- '} ${r.name.padEnd(24)} ${String(r.got).padEnd(36)} ${r.confidence.toFixed(2)} ${r.sources.join('+')}`);
  } else if (cmd === 'providers') {
    const store = new Store();
    for (const p of DEFAULT_PROVIDERS) {
      const on = isEnabled(p, process.env);
      const q = p.quota ? `${store.quotaLeft(p.id, p.quota)}/${p.quota.limit} per ${p.quota.period}` : 'no quota';
      console.log(`${on ? 'on ' : 'off'}  ${p.id.padEnd(12)} ${p.kind.padEnd(9)} ${q.padEnd(18)} ${p.description}${on ? '' : `  [set ${p.id === 'enrow' ? 'ENROW_API_KEY or run: openrich login enrow' : p.keyEnv}]`}`);
    }
  } else if (cmd === 'login') {
    const m = MCP_LOGINS[positionals[0] ?? ''];
    if (!m) throw new Error(`usage: openrich login ${Object.keys(MCP_LOGINS).join('|')}`);
    const { accessToken, expiresIn } = await mcpLogin(m.url, {
      onUrl: (u) => console.log(`Open this link and sign in with your own account:\n\n${u}\n\nWaiting for the sign-in...`),
    });
    const file = envFileForWrite();
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const lines = existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter((l) => !l.startsWith(`${m.env}=`)) : [];
    lines.push(`${m.env}=${accessToken}`);
    writeFileSync(file, lines.filter((l, i) => l || i < lines.length - 1).join('\n') + '\n');
    chmodSync(file, 0o600);
    console.log(`Saved ${m.env} to ${file}${expiresIn ? ` (expires in ${Math.round(expiresIn / 86400)} days)` : ''}.`);
  } else if (cmd === 'mcp-tools') {
    const m = MCP_LOGINS[positionals[0] ?? ''];
    if (!m || !process.env[m.env]) throw new Error('usage: openrich mcp-tools <provider> (run openrich login <provider> first)');
    const tools = await new McpClient(m.url, process.env[m.env]!).listTools();
    console.log(values.json ? JSON.stringify(tools, null, 2) : tools.map((t) => `${t.name}: ${(t.description ?? '').split('\n')[0]}`).join('\n'));
  } else if (cmd === 'mcp') {
    serveStdio();
  } else if (cmd === 'serve') {
    serve(Number(values.port ?? 8787));
  } else {
    console.log(HELP);
  }
}

main().then(() => {
  // Exit as soon as the answer is printed; otherwise open keep-alive connections hold the process for seconds.
  if (!['serve', 'mcp'].includes(process.argv[2])) process.exit(0);
}).catch((e) => {
  console.error(`error: ${e.message}`);
  process.exit(1);
});
