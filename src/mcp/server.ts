import { createInterface } from 'node:readline';
import { enrich, isEnabled } from '../router.ts';
import { DEFAULT_PROVIDERS } from '../providers/index.ts';
import { Store } from '../store.ts';
import type { EnrichResult, Field } from '../types.ts';

/**
 * openrich as an MCP server, so any agent can look people up. One JSON-RPC handler, two transports:
 * stdio (`openrich mcp`, for Claude Code / Cursor / Claude Desktop) and Streamable HTTP (POST /mcp on `openrich serve`).
 * Tools: enrich_person, list_sources.
 */

const PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];

export const TOOLS = [
  {
    name: 'enrich_person',
    title: 'Enrich a person',
    description:
      'Find a person\'s work email, title, company, LinkedIn, GitHub, X and other public profiles. ' +
      'Give a name plus a company domain or company name, or an email, or a GitHub login. ' +
      'Free sources run first; the user\'s free-tier API keys are used only for fields still missing. ' +
      'Every field comes with a confidence (0-1) and the sources that agree. Below 0.8 means unconfirmed.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Full name, e.g. "Jane Doe"' },
        domain: { type: 'string', description: 'Company domain, e.g. "acme.com"' },
        company: { type: 'string', description: 'Company name, if no domain' },
        email: { type: 'string', description: 'A known email address' },
        github: { type: 'string', description: 'GitHub login' },
        free_only: { type: 'boolean', description: 'Use free sources only (no free-tier API credits). Default false.' },
      },
      anyOf: [{ required: ['name'] }, { required: ['email'] }, { required: ['github'] }],
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: 'list_sources',
    title: 'List sources',
    description: 'List the sources openrich can use, whether each is on, and the free quota left for keyed ones.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true },
  },
];

/** The compact answer an agent needs: per field, the best value, its confidence and sources. */
export function summarize(r: EnrichResult) {
  const fields: Record<string, { value: string; confidence: number; sources: string[] }> = {};
  for (const [f, v] of Object.entries(r.best) as [Field, NonNullable<EnrichResult['best'][Field]>][]) {
    fields[f] = { value: v.value, confidence: Math.round(v.confidence * 100) / 100, sources: v.sources };
  }
  const used = r.trace.filter((t) => t.status === 'hit' || t.status === 'miss').length;
  return { query: r.query, fields, sourcesCalled: used, cached: r.trace.some((t) => t.status === 'cached') };
}

type Rpc = { jsonrpc: '2.0'; id?: string | number | null; method: string; params?: any };

export function createHandler(opts: { store?: Store; env?: Record<string, string | undefined> } = {}) {
  const store = opts.store ?? new Store();
  const env = opts.env ?? process.env;

  async function callTool(name: string, args: any) {
    if (name === 'enrich_person') {
      const { name: n, domain, company, email, github, free_only } = args ?? {};
      if (!n && !email && !github) return toolError('Give a name (with a domain or company), an email, or a GitHub login.');
      const r = await enrich({ name: n, domain, company, email, github }, { store, env, freeTier: free_only !== true });
      const s = summarize(r);
      return { content: [{ type: 'text', text: JSON.stringify(s, null, 2) }], structuredContent: s };
    }
    if (name === 'list_sources') {
      const sources = DEFAULT_PROVIDERS.map((p) => ({
        id: p.id, kind: p.kind, on: isEnabled(p, env), provides: p.provides,
        quotaLeft: p.quota ? `${store.quotaLeft(p.id, p.quota)}/${p.quota.limit} per ${p.quota.period}` : null,
      }));
      return { content: [{ type: 'text', text: JSON.stringify(sources, null, 2) }], structuredContent: { sources } };
    }
    return toolError(`Unknown tool: ${name}`);
  }

  /** One JSON-RPC message in; the reply, or null for notifications. */
  return async function handle(msg: Rpc): Promise<object | null> {
    const reply = (result: object) => ({ jsonrpc: '2.0', id: msg.id ?? null, result });
    const fail = (code: number, message: string) => ({ jsonrpc: '2.0', id: msg.id ?? null, error: { code, message } });
    if (msg.id === undefined || msg.id === null) return null; // notification (e.g. notifications/initialized)
    try {
      switch (msg.method) {
        case 'initialize': {
          const asked = msg.params?.protocolVersion;
          return reply({
            protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0],
            capabilities: { tools: {} },
            serverInfo: { name: 'openrich', version: '0.1.0' },
            instructions: 'Use enrich_person to look up a person. Treat fields below 0.8 confidence as unconfirmed.',
          });
        }
        case 'ping': return reply({});
        case 'tools/list': return reply({ tools: TOOLS });
        case 'tools/call': return reply(await callTool(msg.params?.name, msg.params?.arguments));
        default: return fail(-32601, `Method not found: ${msg.method}`);
      }
    } catch (e) {
      // Tool failures are results the agent can read, not protocol errors.
      if (msg.method === 'tools/call') return reply(toolError((e as Error).message));
      return fail(-32603, (e as Error).message);
    }
  };
}

function toolError(text: string) {
  return { content: [{ type: 'text', text }], isError: true };
}

/** stdio transport: one JSON-RPC message per line on stdin, replies on stdout. Logs go to stderr only. */
export function serveStdio() {
  const handle = createHandler();
  const rl = createInterface({ input: process.stdin });
  rl.on('line', async (line) => {
    if (!line.trim()) return;
    let msg: Rpc;
    try { msg = JSON.parse(line); } catch {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }) + '\n');
      return;
    }
    const out = await handle(msg);
    if (out) process.stdout.write(JSON.stringify(out) + '\n');
  });
  rl.on('close', () => process.exit(0));
}
