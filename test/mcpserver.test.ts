import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHandler } from '../src/mcp/server.ts';
import { Store } from '../src/store.ts';

test('mcp server: initialize, list tools, notifications get no reply', async () => {
  const h = createHandler({ store: new Store(':memory:'), env: {} });
  const init: any = await h({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } });
  assert.equal(init.result.protocolVersion, '2025-03-26');
  assert.equal(init.result.serverInfo.name, 'openrich');
  assert.equal(await h({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
  const list: any = await h({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.deepEqual(list.result.tools.map((t: any) => t.name), ['enrich_person', 'list_sources']);
  const bad: any = await h({ jsonrpc: '2.0', id: 3, method: 'nope' });
  assert.equal(bad.error.code, -32601);
});

test('mcp server: tool errors are readable results, list_sources works offline', async () => {
  const h = createHandler({ store: new Store(':memory:'), env: {} });
  const empty: any = await h({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'enrich_person', arguments: {} } });
  assert.equal(empty.result.isError, true);
  const src: any = await h({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_sources', arguments: {} } });
  assert.ok(src.result.structuredContent.sources.length >= 80);
  assert.equal(src.result.structuredContent.sources.find((s: any) => s.id === 'hunter').on, false);
});
