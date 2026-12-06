const test = require('node:test');
const assert = require('node:assert/strict');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const { POST } = require('../.test-build/mcp/app/api/mcp/route');
const { GET: metadata } = require('../.test-build/mcp/app/.well-known/oauth-protected-resource/api/mcp/route');
const { GET: rootMetadata } = require('../.test-build/mcp/app/.well-known/oauth-protected-resource/route');
const { authenticateMcp, createWorkspace, bindVerifiedThreadsAccount, issueMcpSession } = require('../.test-build/mcp/lib/mcp-auth');
const { readOwnedThreadsAnalytics } = require('../.test-build/mcp/lib/mcp-analytics');

const resource = 'https://ohv.invalid/api/mcp';
const issuer = 'https://auth.invalid';
const introspectionUrl = issuer + '/oauth/introspect';
const clientId = 'chatgpt-test';
const tool = 'ohvatych_get_threads_account';
const aliceToken = 'synthetic-alice-access-token';
const bobToken = 'synthetic-bob-access-token';
const nativeId = '90071992547409930001';

function claims(sub = 'alice', overrides = {}) {
  const now = Math.floor(Date.now() / 1000);
  return { active: true, sub, iss: issuer, aud: resource, client_id: clientId,
    token_type: 'Bearer', token_use: 'access', scope: 'threads:read', iat: now - 1, exp: now + 300, ...overrides };
}

function request(method = 'tools/list', params = {}, token, headers = {}) {
  return new Request(resource, {
    method: 'POST', headers: { 'Content-Type': 'application/json',
      accept: 'application/json, text/event-stream', ...(token ? { authorization: 'Bearer ' + token } : {}), ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
}

function setup(t) {
  const env = {
    OHV_MCP_OAUTH_ENABLED: '1', OHV_MCP_AUTH_ENABLED: '1', OHV_MCP_DEMO_ENABLED: '1',
    OHV_MCP_OAUTH_RESOURCE: resource, OHV_MCP_OAUTH_ISSUER: issuer,
    OHV_MCP_OAUTH_INTROSPECTION_URL: introspectionUrl, OHV_MCP_OAUTH_CHATGPT_CLIENT_ID: clientId,
    OHV_MCP_OAUTH_INTROSPECTION_CLIENT_ID: 'resource:server',
    OHV_MCP_OAUTH_INTROSPECTION_SECRET: 'fake+secret&only',
    UPSTASH_REDIS_REST_URL: 'https://redis.invalid', UPSTASH_REDIS_REST_TOKEN: 'synthetic',
  };
  const prior = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => { for (const [k,v] of Object.entries(prior)) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  } });
  const tokens = new Map([[aliceToken, claims()], [bobToken, claims('bob')]]);
  const records = new Map();
  const calls = [];
  let failure;
  t.mock.method(global, 'fetch', async (url, init) => {
    calls.push(url);
    if (url === introspectionUrl) {
      assert.equal(init.method, 'POST');
      assert.equal(init.cache, 'no-store');
      assert.equal(init.redirect, 'error');
      assert.ok(init.signal instanceof AbortSignal);
      assert.equal(init.headers.Authorization, 'Basic ' + Buffer.from('resource%3Aserver:fake%2Bsecret%26only').toString('base64'));
      const params = new URLSearchParams(init.body);
      assert.equal(params.get('token_type_hint'), 'access_token');
      assert.deepEqual([...params.keys()], ['token', 'token_type_hint']);
      if (failure) return failure();
      return Response.json(tokens.get(params.get('token')) ?? { active: false });
    }
    assert.equal(url, env.UPSTASH_REDIS_REST_URL);
    assert.equal(init.headers.Authorization, 'Bearer synthetic');
    const [command, key, value, flag] = JSON.parse(init.body);
    if (command === 'GET') return Response.json({ result: records.get(key) ?? null });
    assert.equal(command, 'SET');
    if (flag === 'NX' && records.has(key)) return Response.json({ result: null });
    records.set(key, JSON.parse(value));
    return Response.json({ result: 'OK' });
  });
  return { tokens, records, calls, setFailure: f => { failure = f; } };
}

test('discovery metadata is canonical, read-only and contains no credentials', async t => {
  const { calls } = setup(t);
  for (const handler of [metadata, rootMetadata]) {
    const res = handler();
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await res.json(), { resource, authorization_servers: [issuer],
      scopes_supported: ['threads:read'], bearer_methods_supported: ['header'] });
  }
  assert.deepEqual(calls, []);
  delete process.env.OHV_MCP_OAUTH_ENABLED;
  assert.equal(metadata().status, 404);
});

test('missing or malformed authorization never calls any service; discovery challenge ignores forged host', async t => {
  const { calls } = setup(t);
  for (const auth of [undefined, 'Basic secret', 'Bearer x y', 'Bearer ' + 'x'.repeat(8193), 'Bearer x,Bearer y']) {
    const res = await POST(request('tools/list', {}, undefined, {
      ...(auth ? { authorization: auth } : {}), 'x-forwarded-host': 'attacker.invalid',
      'x-user-id': '00000000-0000-4000-8000-000000000001',
    }));
    assert.equal(res.status, 401);
    assert.match(res.headers.get('www-authenticate'), /resource_metadata="https:\/\/ohv\.invalid\/\.well-known\/oauth-protected-resource\/api\/mcp"/);
    assert.match(res.headers.get('www-authenticate'), /scope="threads:read"/);
    assert.equal(res.headers.get('cache-control'), 'no-store');
  }
  assert.equal((await POST(request('tools/list', {}, aliceToken, { origin: 'https://unrelated.invalid' }))).status, 403);
  assert.deepEqual(calls, []);
});

test('missing or invalid configuration hard-closes OAuth, without demo or session fallback', async t => {
  const { calls } = setup(t);
  const fields = [
    ['OHV_MCP_OAUTH_RESOURCE', 'https://ohv.invalid/api/mcp?'],
    ['OHV_MCP_OAUTH_ISSUER', 'http://auth.invalid'],
    ['OHV_MCP_OAUTH_INTROSPECTION_URL', 'https://attacker.invalid/introspect'],
    ['OHV_MCP_OAUTH_INTROSPECTION_URL', 'https://auth.invalid/oauth/introspect#'],
    ['OHV_MCP_OAUTH_INTROSPECTION_CLIENT_ID', clientId],
    ['OHV_MCP_OAUTH_INTROSPECTION_SECRET', ''],
  ];
  for (const [key, value] of fields) {
    const old = process.env[key];
    process.env[key] = value;
    assert.equal(metadata().status, 503);
    assert.equal((await POST(request('tools/list', {}, aliceToken))).status, 503);
    process.env[key] = old;
  }
  assert.deepEqual(calls, []);
});

test('inactive, malformed, wrong issuer/audience/client, expired, wrong token type and future tokens denied', async t => {
  const { tokens, calls } = setup(t);
  const now = Math.floor(Date.now() / 1000);
  for (const overrides of [
    { active: false }, { active: 'true' }, { iss: undefined }, { iss: issuer + '/' }, { aud: undefined },
    { aud: 'https://else.invalid' }, { aud: [resource, 'https://else.invalid'] },
    { client_id: 'other-client' }, { client_id: undefined }, { exp: now }, { exp: '9999999999' },
    { nbf: now + 60 }, { iat: now + 60 }, { sub: '' }, { sub: 'x'.repeat(256) }, { sub: 5 },
    { token_type: 'refresh_token' }, { token_type: undefined }, { token_use: 'refresh' }, { token_use: 'id' },
  ]) {
    tokens.set(aliceToken, claims('alice', overrides));
    const res = await POST(request('tools/list', {}, aliceToken));
    assert.equal(res.status, 401, JSON.stringify(overrides));
    assert.match(res.headers.get('www-authenticate'), /error="invalid_token"/);
    assert.equal(await res.text(), 'Unauthorized');
  }
  assert.ok(calls.every(url => url === introspectionUrl));
});

test('insufficient scope advertises just the required read scope and never touches Redis', async t => {
  const { tokens, calls } = setup(t);
  for (const scope of ['threads:write', 'not-threads:read', '', undefined, ['threads:read']]) {
    tokens.set(aliceToken, claims('alice', { scope }));
    const res = await POST(request('tools/list', {}, aliceToken));
    assert.equal(res.status, 403);
    assert.match(res.headers.get('www-authenticate'), /error="insufficient_scope"/);
  }
  assert.ok(calls.every(url => url === introspectionUrl));
});

test('unavailable introspection, invalid JSON, redirects and oversize output fail closed without leaking secrets', async t => {
  const { calls, setFailure } = setup(t);
  for (const failure of [
    () => { throw Error('fake+secret&only'); },
    () => new Response('fake+secret&only', { status: 503 }),
    () => new Response(null, { status: 302, headers: { location: 'https://attacker.invalid' } }),
    () => new Response('not json'),
    () => new Response('x'.repeat(16385)),
    () => Response.json(['invalid']),
  ]) {
    setFailure(failure);
    const res = await POST(request('tools/list', {}, aliceToken));
    assert.equal(res.status, 503);
    assert.equal(await res.text(), 'Authentication unavailable');
  }
  assert.ok(calls.every(url => url === introspectionUrl));
});

test('owner identity is stable across fresh tokens, issuer scoped and not taken from headers', async t => {
  const { tokens, calls } = setup(t);
  const token2 = 'another-token-for-alice';
  tokens.set(token2, claims('alice', { aud: [resource] }));
  const alice = await authenticateMcp(request('tools/list', {}, aliceToken, { 'x-user-id': 'forged' }));
  const alice2 = await authenticateMcp(request('tools/list', {}, token2));
  const bob = await authenticateMcp(request('tools/list', {}, bobToken));
  assert.match(alice.userId, /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.deepEqual(alice, alice2);
  assert.notDeepEqual(alice, bob);
  assert.equal(calls.length, 3);
  assert.ok(calls.every(url => url === introspectionUrl));
  process.env.OHV_MCP_OAUTH_ISSUER = issuer + '/';
  tokens.set(token2, claims('alice', { iss: issuer + '/' }));
  assert.notDeepEqual(await authenticateMcp(request('tools/list', {}, token2)), alice);
});

test('OAuth supersedes valid legacy sessions and old token cannot be exchanged by caller', async t => {
  const { calls } = setup(t);
  const legacyToken = await issueMcpSession('00000000-0000-4000-8000-000000000001');
  const before = calls.length;
  const res = await POST(request('tools/list', {}, legacyToken));
  assert.equal(res.status, 401);
  assert.deepEqual(calls.slice(before), [introspectionUrl]);
});

test('MCP SDK discovers OAuth read-only policy and isolates account ownership', async t => {
  setup(t);
  const alice = await authenticateMcp(request('tools/list', {}, aliceToken));
  const ws = await createWorkspace(alice);
  assert.equal(await bindVerifiedThreadsAccount(alice, ws, nativeId), true);
  const transport = new StreamableHTTPClientTransport(new URL(resource), {
    requestInit: { headers: { authorization: 'Bearer ' + aliceToken } },
    fetch: (input, init) => POST(new Request(input, init)),
  });
  const client = new Client({ name: 'synthetic-client', version: '1' });
  try {
    await client.connect(transport);
    const discovery = await client.listTools();
    assert.deepEqual(discovery.tools.map(t => t.name), [tool]);
    assert.deepEqual(discovery.tools[0]._meta.securitySchemes, [{ type: 'oauth2', scopes: ['threads:read'] }]);
    assert.equal(discovery.tools[0].annotations.readOnlyHint, true);
    const result = await client.callTool({ name: tool, arguments: { workspaceId: ws, accountId: nativeId } });
    assert.deepEqual(result.structuredContent, { accountId: nativeId });
  } finally { await client.close(); }
  const response = await POST(request('tools/call', { name: tool, arguments: { workspaceId: ws, accountId: nativeId } }, bobToken));
  assert.equal(response.status, 200);
  assert.equal((await response.json()).result.isError, true);
});

test('revoked OAuth token is rechecked on every request and no data returns after in-flight revocation', async t => {
  const { tokens, calls } = setup(t);
  const alice = await authenticateMcp(request('tools/list', {}, aliceToken));
  const ws = await createWorkspace(alice);
  await bindVerifiedThreadsAccount(alice, ws, nativeId);
  let providerCalls = 0;
  const binding = { profileId: 'a'.repeat(24), accountId: 'b'.repeat(24), platformUserId: nativeId };
  const result = await readOwnedThreadsAnalytics(
    request('tools/list', {}, aliceToken), { workspaceId: ws, accountId: nativeId, fromDate: '2026-12-01', toDate: '2026-12-05' }, {
      now: () => Date.parse('2026-12-06T12:00:00Z'),
      resolveProviderBinding: async () => binding,
      provider: { async readAnalytics(_, fromDate, toDate) {
        providerCalls++;
        tokens.set(aliceToken, { active: false });
        return { fromDate, toDate, posts: [], hasMore: false, pageSize: 25 };
      } },
    });
  assert.equal(providerCalls, 1);
  assert.deepEqual(result, { ok: false, code: 'unauthorized' });
  const before = calls.length;
  assert.equal((await POST(request('tools/list', {}, aliceToken))).status, 401);
  assert.deepEqual(calls.slice(before), [introspectionUrl]);
});
