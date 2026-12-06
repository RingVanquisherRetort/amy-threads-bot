const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const { POST } = require('../.test-build/mcp/app/api/mcp/route');
const {
  authenticateMcp, bindVerifiedThreadsAccount, createWorkspace, getOwnedThreadsAccount, issueMcpSession,
} = require('../.test-build/mcp/lib/mcp-auth');

const endpoint = 'https://mcp.invalid/api/mcp';
const tool = 'ohvatych_get_threads_account';
const alice = { userId: '00000000-0000-4000-8000-000000000001' };
const bob = { userId: '00000000-0000-4000-8000-000000000002' };
const accountId = '90071992547409930001';

function setup(t) {
  const env = {
    OHV_MCP_AUTH_ENABLED: '1',
    OHV_MCP_DEMO_ENABLED: '1',
    UPSTASH_REDIS_REST_URL: 'https://redis.invalid',
    UPSTASH_REDIS_REST_TOKEN: 'test-secret',
  };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const records = new Map();
  const commands = [];
  const failures = new Set();
  t.mock.method(global, 'fetch', async (url, init) => {
    assert.equal(url, env.UPSTASH_REDIS_REST_URL);
    assert.equal(init.headers.Authorization, 'Bearer test-secret');
    assert.equal(init.cache, 'no-store');
    const [command, key, value, option, ttl] = JSON.parse(init.body);
    commands.push([command, key]);
    if (failures.has(key)) return new Response('do not expose this backend error', { status: 503 });
    if (command === 'GET') return Response.json({ result: records.get(key) ?? null });
    assert.equal(command, 'SET');
    if (option === 'NX' && records.has(key)) return Response.json({ result: null });
    if (key.startsWith('ohv:mcp:session:')) {
      assert.equal(option, 'EX');
      assert.equal(ttl, 900);
    } else {
      assert.equal(option, 'NX');
    }
    records.set(key, JSON.parse(value));
    return Response.json({ result: 'OK' });
  });
  return { records, commands, failures };
}

const hashKey = token => 'ohv:mcp:session:' + createHash('sha256').update(token).digest('hex');

function request(method, params = {}, headers = {}) {
  return new Request(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
}

async function call(token, args, headers = {}) {
  const response = await POST(request('tools/call', { name: tool, arguments: args }, {
    authorization: 'Bearer ' + token, ...headers,
  }));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const message = await response.json();
  return message.result ?? message.error;
}

test('enabled auth mode requires a verified session before MCP discovery or execution', async t => {
  const { commands } = setup(t);
  for (const [method, params] of [
    ['initialize', { clientInfo: { name: 'client', version: '1' } }],
    ['tools/list', {}],
    ['tools/call', { name: tool, arguments: { userId: alice.userId, ownerId: alice.userId } }],
    ['tools/call', { name: 'ohvatych_connection_test', arguments: {} }],
  ]) {
    const response = await POST(request(method, params, {
      'x-user-id': alice.userId, 'mcp-session-id': alice.userId,
    }));
    assert.equal(response.status, 401);
    assert.equal(response.headers.get('www-authenticate'), 'Bearer');
    assert.equal(response.headers.get('cache-control'), 'no-store');
  }
  for (const authorization of ['Bearer ' + alice.userId, 'Basic ' + 'A'.repeat(43), 'Bearer ' + 'A'.repeat(44)]) {
    assert.equal((await POST(request('tools/list', {}, { authorization }))).status, 401);
  }
  assert.deepEqual(commands, []);
  assert.equal((await POST(request('tools/list', {}, { authorization: 'Bearer ' + 'A'.repeat(43) }))).status, 401);
  assert.equal((await POST(request('tools/list', {}, { origin: 'https://unrelated.invalid' }))).status, 403);
});

test('session tokens are opaque, expiring and resolved without trusting identity headers', async t => {
  const { records, failures } = setup(t);
  const token = await issueMcpSession(alice.userId);
  const key = hashKey(token);
  const headers = { authorization: 'Bearer ' + token, 'x-user-id': bob.userId };
  assert.match(token, /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(await issueMcpSession(alice.userId), token);
  assert.ok([...records.keys()].every(key => !key.includes(token)));
  assert.deepEqual(await authenticateMcp(request('tools/list', {}, headers)), alice);

  const response = await POST(request('tools/list', {}, headers));
  const discovery = await response.json();
  assert.deepEqual(discovery.result.tools.map(tool => tool.name), [tool]);
  assert.equal(discovery.result.tools[0].annotations.readOnlyHint, true);

  const record = records.get(key);
  records.set(key, { ...record, expiresAt: Date.now() });
  assert.equal((await POST(request('tools/list', {}, headers))).status, 401);
  records.set(key, { ...record, userId: 'invalid' });
  assert.equal((await POST(request('tools/list', {}, headers))).status, 401);
  failures.add(key);
  const unavailable = await POST(request('tools/list', {}, headers));
  assert.equal(unavailable.status, 503);
  assert.equal(await unavailable.text(), 'Authentication unavailable');
});

test('accounts are isolated by both owner and workspace on each concurrent MCP call', async t => {
  const { records, failures } = setup(t);
  const [aliceWorkspace, aliceOtherWorkspace, bobWorkspace, aliceToken, bobToken] = await Promise.all([
    createWorkspace(alice), createWorkspace(alice), createWorkspace(bob),
    issueMcpSession(alice.userId), issueMcpSession(bob.userId),
  ]);
  assert.equal(await bindVerifiedThreadsAccount(alice, aliceWorkspace, accountId), true);
  assert.equal(await bindVerifiedThreadsAccount(bob, bobWorkspace, '42'), true);
  const args = { workspaceId: aliceWorkspace, accountId };

  const [allowed, denied, ownOtherWorkspace, foreignInOwnWorkspace, missing, bobAllowed] = await Promise.all([
    call(aliceToken, args, { 'x-user-id': bob.userId }),
    call(bobToken, args, { 'x-user-id': alice.userId }),
    call(aliceToken, { ...args, workspaceId: aliceOtherWorkspace }),
    call(bobToken, { ...args, workspaceId: bobWorkspace }),
    call(aliceToken, { ...args, accountId: '999999' }),
    call(bobToken, { workspaceId: bobWorkspace, accountId: '42' }),
  ]);
  assert.deepEqual(allowed.structuredContent, { accountId });
  assert.deepEqual(bobAllowed.structuredContent, { accountId: '42' });
  assert.equal(denied.isError, true);
  for (const result of [ownOtherWorkspace, foreignInOwnWorkspace, missing]) assert.deepEqual(result, denied);

  for (const field of ['userId', 'ownerId', 'threadsUserId']) {
    assert.equal((await call(aliceToken, { ...args, [field]: alice.userId })).isError, true);
  }
  assert.equal((await call(aliceToken, { ...args, accountId: Number(accountId) })).isError, true);

  const bindingKey = 'ohv:mcp:threads:' + accountId;
  const binding = records.get(bindingKey);
  records.set(bindingKey, { ...binding, ownerId: bob.userId });
  assert.deepEqual(await call(aliceToken, args), denied);
  records.set(bindingKey, binding);
  failures.add(bindingKey);
  const unavailable = await call(aliceToken, args);
  assert.equal(unavailable.isError, true);
  assert.deepEqual(unavailable.content, [{ type: 'text', text: 'Проверка привязки временно недоступна.' }]);
});

test('concurrent binding has one owner and only the identical claim can be retried', async t => {
  setup(t);
  const aliceWorkspace = await createWorkspace(alice);
  const bobWorkspace = await createWorkspace(bob);
  assert.equal(await bindVerifiedThreadsAccount(bob, aliceWorkspace, accountId), false);
  const claimants = [[alice, aliceWorkspace], [bob, bobWorkspace]];
  const results = await Promise.all(claimants.map(([actor, workspace]) =>
    bindVerifiedThreadsAccount(actor, workspace, accountId)));
  assert.equal(results.filter(Boolean).length, 1);
  for (const [index, [actor, workspace]] of claimants.entries()) {
    assert.equal(await bindVerifiedThreadsAccount(actor, workspace, accountId), results[index]);
    assert.deepEqual(await getOwnedThreadsAccount(actor, workspace, accountId), results[index] ? { accountId } : null);
  }
});

test('SDK client can initialize and use the read-only tool with a server-issued session', async t => {
  setup(t);
  const token = await issueMcpSession(alice.userId);
  const workspaceId = await createWorkspace(alice);
  await bindVerifiedThreadsAccount(alice, workspaceId, accountId);

  const transport = new StreamableHTTPClientTransport(new URL(endpoint), {
    requestInit: { headers: { authorization: 'Bearer ' + token } },
    fetch: (input, init) => POST(new Request(input, init)),
  });
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  try {
    await client.connect(transport);
    const result = await client.callTool({ name: tool, arguments: { workspaceId, accountId } });
    assert.deepEqual(result.structuredContent, { accountId });
  } finally { await client.close(); }
});
