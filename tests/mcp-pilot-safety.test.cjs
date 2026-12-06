const test = require('node:test');
const assert = require('node:assert/strict');
const { execFile, spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const { mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { promisify } = require('node:util');

const { POST } = require('../.test-build/mcp/app/api/mcp/route');
const { authenticateMcp, createWorkspace, bindVerifiedThreadsAccount } = require('../.test-build/mcp/lib/mcp-auth');
const { bindVerifiedProviderAccount, revokeProviderBinding } = require('../.test-build/mcp/lib/mcp-bindings');
const { checkPilotConfiguration } = require('../.test-build/mcp/lib/mcp-pilot-preflight');
const { pilotAnalyticsEnabled, readPilotAnalytics } = require('../.test-build/mcp/lib/mcp-live-analytics');
const workspaceLimit = 'OHV_MCP_ZERNIO_WORKSPACE_DAILY_LIMIT';
const globalLimit = 'OHV_MCP_ZERNIO_GLOBAL_DAILY_LIMIT';
const native = '90071992547409930001';
const profile = 'a'.repeat(24);
const providerAccount = 'b'.repeat(24);
const binding = { profileId: profile, accountId: providerAccount, platformUserId: native };
const resource = 'https://ohv.invalid/api/mcp';
const issuer = 'https://auth.invalid';
const authUrl = issuer + '/oauth/introspect';
const tool = 'ohvatych_get_threads_analytics';
const day = 86400000;
const utcDay = delta => new Date(Date.now() - delta * day).toISOString().slice(0, 10);
const request = (who = 'alice', method = 'tools/list', params = {}) => new Request(resource, {
  method: 'POST', headers: { authorization: 'Bearer synthetic-' + who, 'Content-Type': 'application/json',
    accept: 'application/json, text/event-stream' },
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
});
const configured = {
  OHV_MCP_OAUTH_ENABLED: '1', OHV_MCP_ANALYTICS_ENABLED: '1', OHV_MCP_AUTH_ENABLED: '0',
  OHV_MCP_DEMO_ENABLED: '0', OHV_MCP_THREADS_ONBOARDING_ENABLED: '0',
  OHV_MCP_OAUTH_RESOURCE: resource, OHV_MCP_OAUTH_ISSUER: issuer,
  OHV_MCP_OAUTH_INTROSPECTION_URL: authUrl, OHV_MCP_OAUTH_CHATGPT_CLIENT_ID: 'chatgpt-test',
  OHV_MCP_OAUTH_INTROSPECTION_CLIENT_ID: 'server', OHV_MCP_OAUTH_INTROSPECTION_SECRET: 'fake-secret',
  ZERNIO_API_KEY: 'synthetic-only', UPSTASH_REDIS_REST_URL: 'https://isolated-redis.invalid',
  UPSTASH_REDIS_REST_TOKEN: 'synthetic-only', [workspaceLimit]: '30', [globalLimit]: '30',
};
const claims = who => {
  const now = Math.floor(Date.now()/1000);
  return { active: true, sub: who, iss: issuer, aud: resource, client_id: 'chatgpt-test',
    token_type: 'Bearer', token_use: 'access', scope: 'threads:read', iat: now - 1, exp: now + 300 };
};

function env(t, changes) {
  const prior = Object.fromEntries(Object.keys(changes).map(key => [key, process.env[key]]));
  Object.assign(process.env, changes);
  t.after(() => {
    for (const [key, value] of Object.entries(prior)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

const redisServer = process.env.OHV_TEST_REDIS_SERVER || 'redis-server';
const redisCli = process.env.OHV_TEST_REDIS_CLI || 'redis-cli';
const hasRedis = [redisServer, redisCli].every(bin => spawnSync(bin, ['--version'], { timeout: 2000 }).status === 0);
if (process.env.OHV_REQUIRE_TEST_REDIS === '1' && !hasRedis) {
  throw new Error('Redis integration tests are mandatory in this CI run');
}
const redisOnly = { skip: hasRedis ? false : 'requires local redis-server and redis-cli' };
const run = promisify(execFile);

// The REST wrapper sends commands to a fresh Unix-socket-only Redis process.
// Executing the actual Lua avoids testing a JS reimplementation of its races.
async function isolatedRedis(t, respond) {
  const dir = await mkdtemp(join(tmpdir(), 'ohv-redis-'));
  const socket = join(dir, 'redis.sock');
  const server = spawn(redisServer, [
    '--port', '0', '--unixsocket', socket, '--unixsocketperm', '700',
    '--dir', dir, '--save', '', '--appendonly', 'no',
  ], { stdio: 'ignore' });
  const closed = once(server, 'close');
  t.after(async () => {
    server.kill();
    try { await closed; } finally { await rm(dir, { recursive: true, force: true }); }
  });

  async function redis(...args) {
    const { stdout } = await run(redisCli, ['-s', socket, '--json', '-e', ...args.map(String)], { timeout: 3000 });
    return JSON.parse(stdout);
  }
  for (let attempt = 0; ; attempt++) {
    try { assert.equal(await redis('PING'), 'PONG'); break; }
    catch (error) {
      if (attempt === 49 || server.exitCode !== null) throw error;
      await delay(20);
    }
  }

  env(t, {
    UPSTASH_REDIS_REST_URL: 'https://isolated-redis.invalid', UPSTASH_REDIS_REST_TOKEN: 'synthetic-only',
    [workspaceLimit]: '30', [globalLimit]: '30',
  });
  const failCommands = new Set();
  t.mock.method(global, 'fetch', async (url, init) => {
    if (url !== 'https://isolated-redis.invalid') return respond(url, init);
    assert.equal(url, 'https://isolated-redis.invalid');
    assert.equal(init.headers.Authorization, 'Bearer synthetic-only');
    assert.equal(init.cache, 'no-store');
    const args = JSON.parse(init.body);
    if (failCommands.has(args[0])) return Response.json({ error: 'internal Redis error' }, { status: 503 });
    try { return Response.json({ result: await redis(...args) }); }
    catch { return Response.json({ error: 'local Redis rejected command' }, { status: 503 }); }
  });
  return { redis, failCommands };
}

test('offline preflight requires Zernio credentials and valid callback if onboarding is enabled', () => {
  assert.equal(checkPilotConfiguration(configured).configurationReady, true);
  assert.equal(pilotAnalyticsEnabled(configured), true);
  for (const patch of [
    { ZERNIO_API_KEY: '' }, { ZERNIO_API_KEY: 'change-me' },
    { OHV_MCP_THREADS_ONBOARDING_ENABLED: 'false' },
    { OHV_MCP_THREADS_ONBOARDING_ENABLED: '1', OHV_MCP_THREADS_CALLBACK_URL: '' },
    { OHV_MCP_THREADS_ONBOARDING_ENABLED: '1', OHV_MCP_THREADS_CALLBACK_URL: 'https://ohv.invalid/callback?token=hidden' },
    { OHV_MCP_THREADS_ONBOARDING_ENABLED: '1', OHV_MCP_THREADS_CALLBACK_URL: 'http://ohv.invalid/callback' },
  ]) assert.equal(pilotAnalyticsEnabled({ ...configured, ...patch }), false);
  assert.equal(pilotAnalyticsEnabled({ ...configured, OHV_MCP_THREADS_ONBOARDING_ENABLED: '1',
    OHV_MCP_THREADS_CALLBACK_URL: 'https://ohv.invalid/callback' }), true);
  assert.equal(pilotAnalyticsEnabled({ ...configured, OHV_MCP_ANALYTICS_ENABLED: '0' }), false);
  assert.equal(pilotAnalyticsEnabled({ ...configured, OHV_MCP_OAUTH_ENABLED: '0' }), false);
});

test('disabled or misconfigured tool makes zero external requests; discovery exposes no data or mutation', async t => {
  env(t, configured);
  const calls = [];
  t.mock.method(global, 'fetch', async (url, init) => {
    calls.push(url);
    assert.equal(url, authUrl);
    const who = new URLSearchParams(init.body).get('token');
    return Response.json(claims(who));
  });
  const list = async () => {
    const response = await POST(request());
    assert.equal(response.status, 200);
    return (await response.json()).result.tools;
  };
  process.env.OHV_MCP_ANALYTICS_ENABLED = '0';
  assert.equal((await readPilotAnalytics(request(), {})).code, 'unauthorized');
  assert.equal(calls.length, 0);
  assert.deepEqual((await list()).map(t => t.name), ['ohvatych_get_threads_account']);
  process.env.OHV_MCP_ANALYTICS_ENABLED = '1';
  const tools = await list();
  assert.deepEqual(tools.map(t => t.name), ['ohvatych_get_threads_account', tool]);
  assert.equal(tools[1].annotations.readOnlyHint, true);
  assert.equal(tools[1].annotations.destructiveHint, false);
  assert.deepEqual(Object.keys(tools[1].inputSchema.properties).sort(), ['accountId','fromDate','toDate','workspaceId']);
  process.env.ZERNIO_API_KEY = '';
  assert.deepEqual((await list()).map(t => t.name), ['ohvatych_get_threads_account']);
  const before = calls.length;
  assert.equal((await readPilotAnalytics(request(), {})).code, 'unauthorized');
  assert.equal(calls.length, before);
});

async function setup(t, options = {}) {
  env(t, configured);
  const state = { providerCalls: [], active: true, onVerify: undefined, onRead: undefined };
  const db = await isolatedRedis(t, async (url, init) => {
    if (url === authUrl) {
      const who = new URLSearchParams(init.body).get('token');
      return Response.json(state.active && ['synthetic-alice','synthetic-bob'].includes(who) ? claims(who) : { active: false });
    }
    const target = new URL(url);
    assert.equal(target.origin, 'https://zernio.com');
    assert.equal(init.method, 'GET');
    assert.equal(init.headers.Authorization, 'Bearer synthetic-only');
    assert.equal(init.redirect, 'error');
    state.providerCalls.push(target.pathname);
    if (target.pathname === '/api/v1/accounts') {
      if (state.onVerify) await state.onVerify();
      return Response.json({ accounts: [{ _id: providerAccount, profileId: profile, platform: 'threads',
        platformUserId: native, username: 'test_user', isActive: true, scopeAreas: ['read'] }], hasAnalyticsAccess: true });
    }
    assert.equal(target.pathname, '/api/v1/analytics');
    assert.equal(target.searchParams.get('profileId'), profile);
    assert.equal(target.searchParams.get('accountId'), providerAccount);
    if (state.onRead) await state.onRead();
    const row = { publishedAt: utcDay(5)+'T00:00:00Z', content: 'must-not-leak',
      platformAnalytics: [{ accountId: providerAccount, platform: 'threads', status: 'published',
        platformPostId: '12345', syncStatus: 'synced', analytics: {
          views: 100, likes: 0, comments: 2, shares: 3,
          ...(options.unknownFreshness ? {} : { lastUpdated: utcDay(1)+'T00:00:00Z' }),
        } }] };
    return Response.json({ hasAnalyticsAccess: true, posts: [row],
      pagination: { page: 1, limit: 25, total: 1, pages: 1 } });
  });
  const principal = await authenticateMcp(request());
  const bob = await authenticateMcp(request('bob'));
  const workspaceId = await createWorkspace(principal);
  const bobWorkspace = await createWorkspace(bob);
  if (options.legacyOnly) assert.equal(await bindVerifiedThreadsAccount(principal, workspaceId, native), true);
  else assert.equal(await bindVerifiedProviderAccount(principal, workspaceId, binding), true);
  const args = { workspaceId, accountId: native, fromDate: utcDay(6), toDate: utcDay(1) };
  return { ...db, state, principal, bob, workspaceId, bobWorkspace, args };
}

test('actual OAuth MCP call, exact owner binding and real atomic quota -> sanitized read-only report', redisOnly, async t => {
  const x = await setup(t);
  const res = await POST(request('alice', 'tools/call', { name: tool, arguments: x.args }));
  assert.equal(res.status, 200);
  const result = (await res.json()).result;
  assert.equal(result.isError, undefined);
  const r = result.structuredContent;
  assert.equal(r.ok, true);
  assert.equal(r.report.periods.current.metrics.views.total, 100);
  assert.equal(r.report.periods.current.metrics.likes.total, 0);
  assert.equal(r.report.periods.current.metrics.reposts.total, null);
  assert.equal(r.listedPosts, 1);
  assert.equal(r.unmeasuredPosts, 0);
  assert.equal(r.report.comparison.status, 'not_requested');
  assert.deepEqual(x.state.providerCalls, ['/api/v1/accounts', '/api/v1/analytics']);
  assert.match(await x.redis('GET', 'ohv:mcp:budget:zernio:global'), /^\d+:2$/);
  for (const secret of [profile, providerAccount, 'must-not-leak', 'synthetic-only']) {
    assert.ok(!JSON.stringify(result).includes(secret));
  }
});

test('foreign owner, unauthorized, malformed dates and extra provider IDs spend no Zernio quota', redisOnly, async t => {
  const x = await setup(t);
  for (const [req, args, code] of [
    [request('bob'), x.args, 'account_unavailable'],
    [request('alice'), { ...x.args, workspaceId: x.bobWorkspace }, 'account_unavailable'],
    [request('unknown'), x.args, 'unauthorized'],
    [request('alice'), { ...x.args, profileId: profile }, 'invalid_input'],
    [request('alice'), { ...x.args, fromDate: '2026-02-31' }, 'invalid_input'],
  ]) assert.equal((await readPilotAnalytics(req, args)).code, code);
  assert.equal(x.state.providerCalls.length, 0);
  assert.equal(await x.redis('GET', 'ohv:mcp:budget:zernio:global'), null);
});
test('native-only legacy binding is not sufficient for the new tool', redisOnly, async t => {
  const x = await setup(t, { legacyOnly: true });
  assert.equal((await readPilotAnalytics(request(), x.args)).code, 'account_unavailable');
  const response = await POST(request('alice', 'tools/call', { name: 'ohvatych_get_threads_account',
    arguments: { workspaceId: x.workspaceId, accountId: native } }));
  assert.equal((await response.json()).result.isError, true);
  assert.equal(x.state.providerCalls.length, 0);
});
test('unknown snapshot freshness is never replaced with retrieval time or used as a metric', redisOnly, async t => {
  const x = await setup(t, { unknownFreshness: true });
  const r = await readPilotAnalytics(request(), x.args);
  assert.equal(r.ok, true);
  assert.equal(r.listedPosts, 1);
  assert.equal(r.unmeasuredPosts, 1);
  assert.equal(r.unknownFreshnessPosts, 1);
  assert.equal(r.report.periods.current.metrics.views.total, null);
  assert.equal(r.report.periods.current.observationAgeHours.median, null);
});
for (const kind of ['quota exhausted', 'OAuth revoked', 'binding revoked', 'flag disabled', 'Redis unavailable']) {
  test('second upstream GET blocked: '+kind, redisOnly, async t => {
    const x = await setup(t);
    if (kind === 'quota exhausted') process.env[workspaceLimit] = '1';
    if (kind === 'OAuth revoked') x.state.onVerify = () => { x.state.active = false; };
    if (kind === 'binding revoked') x.state.onVerify = () => revokeProviderBinding(x.principal, x.workspaceId, native);
    if (kind === 'flag disabled') x.state.onVerify = () => { process.env.OHV_MCP_ANALYTICS_ENABLED = '0'; };
    if (kind === 'Redis unavailable') x.state.onVerify = () => { x.failCommands.add('EVAL'); };
    const r = await readPilotAnalytics(request(), x.args);
    assert.equal(r.ok, false);
    assert.deepEqual(x.state.providerCalls, ['/api/v1/accounts']);
    assert.match(await x.redis('GET', 'ohv:mcp:budget:zernio:global'), /^\d+:1$/);
  });
}
test('revocation after analytics request blocks disclosure of its response', redisOnly, async t => {
  const x = await setup(t);
  x.state.onRead = () => revokeProviderBinding(x.principal, x.workspaceId, native);
  assert.deepEqual(await readPilotAnalytics(request(), x.args), { ok: false, code: 'account_unavailable' });
  assert.equal(x.state.providerCalls.length, 2);
});
