/**
 * Minimal MCP client over Streamable HTTP (JSON-RPC 2.0). Lets the router call a provider's
 * MCP server like an API: initialize once, then tools/call. Handles JSON and SSE responses.
 */
export class McpError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

export class McpClient {
  private sessionId: string | null = null;
  private nextId = 1;
  private ready: Promise<void> | null = null;

  private url: string;
  private token: string;
  private f: typeof fetch;

  constructor(url: string, token: string, f: typeof fetch = fetch) {
    this.url = url; this.token = token; this.f = f;
  }

  private async post(body: object, timeoutMs = 120000): Promise<Response> {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2025-06-18',
    };
    if (this.token) headers.authorization = `Bearer ${this.token}`; // empty token = keyless server
    if (this.sessionId) headers['mcp-session-id'] = this.sessionId;
    const res = await this.f(this.url, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
    const sid = res.headers.get('mcp-session-id');
    if (sid) this.sessionId = sid;
    return res;
  }

  private async rpc(method: string, params: object = {}, timeoutMs?: number): Promise<any> {
    const id = this.nextId++;
    const res = await this.post({ jsonrpc: '2.0', id, method, params }, timeoutMs);
    if (!res.ok) throw new McpError(res.status, `${method}: HTTP ${res.status} ${(await res.text()).slice(0, 300)}`);
    const msg = await readMessage(res, id);
    if (msg.error) throw new McpError(res.status, `${method}: ${msg.error.message ?? JSON.stringify(msg.error)}`);
    return msg.result;
  }

  init(): Promise<void> {
    this.ready ??= (async () => {
      await this.rpc('initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'openrich', version: '0.1.0' },
      });
      await this.post({ jsonrpc: '2.0', method: 'notifications/initialized' }).then((r) => r.body?.cancel());
    })();
    return this.ready;
  }

  async listTools(): Promise<{ name: string; description?: string; inputSchema?: any }[]> {
    await this.init();
    return (await this.rpc('tools/list')).tools ?? [];
  }

  /** Calls a tool. Returns structuredContent if present, else the parsed JSON of the first text block, else the text. */
  async callTool(name: string, args: object, timeoutMs?: number): Promise<{ isError: boolean; data: any; text: string }> {
    await this.init();
    const r = await this.rpc('tools/call', { name, arguments: args }, timeoutMs);
    const text = (r.content ?? []).filter((c: any) => c.type === 'text').map((c: any) => c.text).join('\n');
    let data = r.structuredContent;
    if (data === undefined) { try { data = JSON.parse(text); } catch { data = text; } }
    return { isError: Boolean(r.isError), data, text };
  }
}

/** Reads the JSON-RPC response with this id from a JSON or text/event-stream body. */
async function readMessage(res: Response, id: number): Promise<any> {
  const type = res.headers.get('content-type') ?? '';
  if (!type.includes('text/event-stream')) return res.json();
  const text = await res.text();
  for (const event of text.split(/\r?\n\r?\n/)) {
    const data = event.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trimStart()).join('\n');
    if (!data) continue;
    const msg = JSON.parse(data);
    if (msg.id === id) return msg;
  }
  throw new Error(`no response for request ${id} in event stream`);
}
