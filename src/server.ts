import { createServer } from 'node:http';
import { enrich, isEnabled } from './router.ts';
import { DEFAULT_PROVIDERS } from './providers/index.ts';
import { Store } from './store.ts';
import { createHandler } from './mcp/server.ts';

/** POST /enrich {name, domain, company, email, github, freeTier?} -> EnrichResult.  GET /providers.  POST /mcp (MCP). Binds to localhost. */
export function serve(port = 8787, host = '127.0.0.1') {
  const store = new Store();
  const mcp = createHandler({ store });
  const server = createServer(async (req, res) => {
    const send = (code: number, body: unknown) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body, null, 2));
    };
    try {
      if (req.method === 'GET' && req.url === '/providers') {
        return send(200, DEFAULT_PROVIDERS.map((p) => ({ id: p.id, kind: p.kind, provides: p.provides, enabled: isEnabled(p, process.env), quota: p.quota ?? null, quotaLeft: p.quota ? store.quotaLeft(p.id, p.quota) : null })));
      }
      if (req.method === 'POST' && req.url === '/enrich') {
        let raw = '';
        for await (const chunk of req) raw += chunk;
        const body = JSON.parse(raw || '{}');
        const { freeTier, ...q } = body;
        return send(200, await enrich(q, { store, freeTier: freeTier !== false }));
      }
      if (req.url === '/mcp') {
        // MCP Streamable HTTP, JSON replies only (no server-initiated messages, so no SSE stream).
        if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST' }).end(); return; }
        let raw = '';
        for await (const chunk of req) raw += chunk;
        const msg = JSON.parse(raw || 'null');
        const out = Array.isArray(msg) ? (await Promise.all(msg.map(mcp))).filter(Boolean) : await mcp(msg);
        if (!out || (Array.isArray(out) && !out.length)) { res.writeHead(202).end(); return; }
        return send(200, out);
      }
      send(404, { error: 'not found' });
    } catch (e) {
      send(400, { error: (e as Error).message });
    }
  });
  server.listen(port, host, () => console.log(`openrich listening on http://${host}:${port}`));
  return server;
}
