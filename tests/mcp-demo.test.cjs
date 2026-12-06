const test = require('node:test');
const assert = require('node:assert/strict');
const { handleDemoMcp } = require('../.test-build/mcp/lib/mcp-demo');
const { POST, GET } = require('../.test-build/mcp/app/api/mcp/route');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');

const endpoint = 'https://demo.invalid/api/mcp';
const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
const call = (method, params = {}, id = 1) => ({ jsonrpc: '2.0', id, method, params });
const req = (message, extra = {}) => new Request(endpoint, { method: 'POST', headers: { ...headers, ...extra }, body: JSON.stringify(message) });

// No network, even if a future regression adds a provider request.
test('SDK client can initialize, discover and call only the read-only demo tool', async t => {
  t.mock.method(global, 'fetch', () => assert.fail('Unexpected outbound request'));
  const transport = new StreamableHTTPClientTransport(new URL(endpoint), {
    fetch: (input, init) => handleDemoMcp(new Request(input, init), true),
  });
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  try {
    await client.connect(transport);
    assert.equal(client.getServerVersion().name, 'ohvatych');
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map(t => t.name), ['ohvatych_connection_test']);
    assert.equal(tools[0].annotations.readOnlyHint, true);
    const result = await client.callTool({ name: 'ohvatych_connection_test', arguments: {} });
    assert.equal(result.isError, undefined);
    assert.deepEqual(result.structuredContent, {
      product: 'Охватыч', status: 'connected', mode: 'demo', threadsConnected: false, liveData: false, publishingEnabled: false,
    });
  } finally { await client.close(); }
});

test('closed by default, disabled for all non-exact flag values', async () => {
  const prev = process.env.OHV_MCP_DEMO_ENABLED;
  try {
    for (const value of [undefined, '0', 'true', '']) {
      if (value === undefined) delete process.env.OHV_MCP_DEMO_ENABLED;
      else process.env.OHV_MCP_DEMO_ENABLED = value;
      assert.equal((await POST(req(call('tools/list')))).status, 404);
      assert.equal((await GET(new Request(endpoint))).status, 404);
    }
    process.env.OHV_MCP_DEMO_ENABLED = '1';
    assert.equal((await POST(req(call('tools/list')))).status, 200);
  } finally {
    if (prev === undefined) delete process.env.OHV_MCP_DEMO_ENABLED;
    else process.env.OHV_MCP_DEMO_ENABLED = prev;
  }
});

test('rejects hostile origins, GET/DELETE, malformed JSON and oversized bodies', async () => {
  assert.equal((await handleDemoMcp(req(call('tools/list'), { origin: 'https://evil.invalid' }), true)).status, 403);
  for (const method of ['GET','DELETE']) {
    const r = await handleDemoMcp(new Request(endpoint,{method}),true);
    assert.equal(r.status,405); assert.equal(r.headers.get('allow'),'POST');
  }
  assert.equal((await handleDemoMcp(new Request(endpoint,{method:'POST',headers,body:'{' }),true)).status, 400);
  assert.equal((await handleDemoMcp(req(call('tools/call',{name:'ohvatych_connection_test',arguments:{x:'a'.repeat(17000)}})),true)).status, 413);
});

test('unknown tools and unexpected fields cannot trigger operations', async () => {
  for (const params of [{name:'publish',arguments:{}},{name:'ohvatych_connection_test',arguments:{accountId:'other'}}]) {
    const res = await handleDemoMcp(req(call('tools/call', params)), true);
    const body = await res.json();
    assert.ok(body.error || body.result.isError);
  }
});

test('concurrent calls are isolated and cannot collide by RPC request ID', async () => {
  const results = await Promise.all(Array.from({length: 8}, () => handleDemoMcp(req(call('tools/call',{name:'ohvatych_connection_test',arguments:{}})), true)));
  for (const res of results) {
    assert.equal(res.headers.get('cache-control'),'no-store');
    assert.equal((await res.json()).result.structuredContent.mode, 'demo');
  }
});
