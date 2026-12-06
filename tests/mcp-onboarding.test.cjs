const test = require('node:test');
const assert = require('node:assert/strict');
const { execFile, spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const { mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { promisify } = require('node:util');

const { createHash } = require('node:crypto');
const { authenticateMcp, createWorkspace } = require('../.test-build/mcp/lib/mcp-auth');
const { assignVerifiedZernioProfile, bindVerifiedProviderAccount, resolveProviderBinding, revokeProviderBinding } =
  require('../.test-build/mcp/lib/mcp-bindings');
const { beginThreadsConnection, previewThreadsConnection, confirmThreadsConnection } =
  require('../.test-build/mcp/lib/mcp-onboarding');
const { createReserveRequest } = require('../.test-build/mcp/lib/mcp-budget');
const workspaceLimit = 'OHV_MCP_ZERNIO_WORKSPACE_DAILY_LIMIT';
const globalLimit = 'OHV_MCP_ZERNIO_GLOBAL_DAILY_LIMIT';
const native = '90071992547409930001';
const profile = 'a'.repeat(24);
const providerAccount = 'b'.repeat(24);
const otherProfile = 'c'.repeat(24);
const otherAccount = 'd'.repeat(24);
const resource = 'https://ohv.invalid/api/mcp';
const issuer = 'https://auth.invalid';
const authUrl = issuer + '/oauth/introspect';
const request = (who = 'alice') => new Request(resource, { headers: { authorization: 'Bearer synthetic-' + who } });
const hash = value => createHash('sha256').update(value).digest('hex');
const key = intent => 'ohv:mcp:connect:intent:' + hash(intent);
const profileLock = 'ohv:mcp:connect:profile:' + profile;
const ids = { profileId: profile, accountId: providerAccount, platformUserId: native };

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

function configure(t) {
  env(t, {
    OHV_MCP_OAUTH_ENABLED: '1', OHV_MCP_THREADS_ONBOARDING_ENABLED: '1',
    OHV_MCP_OAUTH_RESOURCE: resource, OHV_MCP_OAUTH_ISSUER: issuer,
    OHV_MCP_OAUTH_INTROSPECTION_URL: authUrl, OHV_MCP_OAUTH_CHATGPT_CLIENT_ID: 'chatgpt-test',
    OHV_MCP_OAUTH_INTROSPECTION_CLIENT_ID: 'server', OHV_MCP_OAUTH_INTROSPECTION_SECRET: 'fake-secret',
    ZERNIO_API_KEY: 'synthetic-only', OHV_MCP_THREADS_CALLBACK_URL: 'https://ohv.invalid/connect/callback',
  });
}

async function setup(t) {
  configure(t);
  const state = {
    requests: [], active: true, account: { _id: providerAccount, profileId: profile, platform: 'threads',
      platformUserId: native, username: 'verified_user', isActive: true, scopeAreas: ['read'] },
    analytics: true, onVerify: undefined, intent: undefined,
  };
  const db = await isolatedRedis(t, async (url, init) => {
    if (url === authUrl) {
      const who = new URLSearchParams(init.body).get('token');
      if (!state.active || !['synthetic-alice', 'synthetic-bob'].includes(who)) return Response.json({ active: false });
      const now = Math.floor(Date.now()/1000);
      return Response.json({ active: true, sub: who, iss: issuer, aud: resource, client_id: 'chatgpt-test',
        token_type: 'Bearer', token_use: 'access', scope: 'threads:read', iat: now - 1, exp: now + 300 });
    }
    const target = new URL(url);
    assert.equal(target.origin, 'https://zernio.com');
    assert.equal(init.method, 'GET');
    assert.equal(init.headers.Authorization, 'Bearer synthetic-only');
    assert.equal(init.redirect, 'error');
    state.requests.push(target.pathname);
    if (target.pathname === '/api/v1/connect/threads') {
      assert.equal(target.searchParams.get('profileId'), profile);
      assert.equal(target.searchParams.get('scopes'), 'read');
      const callback = new URL(target.searchParams.get('redirect_url'));
      assert.equal(callback.origin, 'https://ohv.invalid');
      state.intent = callback.searchParams.get('ohv_intent');
      return Response.json({ authUrl: 'https://zernio.com/connect/welcome?ticket=synthetic-ticket' });
    }
    assert.equal(target.pathname, '/api/v1/accounts');
    assert.equal(target.searchParams.get('profileId'), profile);
    if (state.onVerify) await state.onVerify();
    return Response.json({ accounts: [state.account], hasAnalyticsAccess: state.analytics });
  });
  const principal = await authenticateMcp(request());
  const bob = await authenticateMcp(request('bob'));
  const workspaceId = await createWorkspace(principal);
  const bobWorkspace = await createWorkspace(bob);
  assert.equal(await assignVerifiedZernioProfile(principal, workspaceId, profile), true);
  assert.equal(await assignVerifiedZernioProfile(bob, bobWorkspace, otherProfile), true);
  let allocations = 0;
  const options = { resolveAssignedProfile: async () => { allocations++; return profile; } };
  const begin = (actor = request(), input = { workspaceId }) => beginThreadsConnection(actor, input, options);
  const callback = overrides => ({ intent: state.intent, connected: 'threads', profileId: profile,
    accountId: providerAccount, ...overrides });
  const preview = (overrides, actor = request()) => previewThreadsConnection(actor, callback(overrides));
  const confirm = (confirmation, overrides, actor = request()) => confirmThreadsConnection(actor,
    { intent: state.intent, accountId: native, confirmation, ...overrides });
  return { ...db, state, principal, bob, workspaceId, bobWorkspace, begin, preview, confirm,
    allocations: () => allocations };
}

test('disabled onboarding, legacy mode and invalid inputs do not contact auth, storage, allocator or provider', async t => {
  configure(t);
  t.mock.method(global, 'fetch', () => { throw Error('unexpected network call'); });
  const options = { resolveAssignedProfile: () => assert.fail('allocator called') };
  const workspaceId = '00000000-0000-4000-8000-000000000001';
  const valid = { workspaceId };
  process.env.OHV_MCP_THREADS_ONBOARDING_ENABLED = '0';
  assert.equal(await beginThreadsConnection(request(), valid, options), null);
  process.env.OHV_MCP_THREADS_ONBOARDING_ENABLED = '1';
  process.env.OHV_MCP_OAUTH_ENABLED = '0';
  assert.equal(await beginThreadsConnection(request(), valid, options), null);
  process.env.OHV_MCP_OAUTH_ENABLED = '1';
  assert.equal(await beginThreadsConnection(request(), { ...valid, profileId: profile }, options), null);
  assert.equal(await beginThreadsConnection(request(), { workspaceId: 'invalid' }, options), null);
  assert.equal(await previewThreadsConnection(request(), { intent: 'bad' }), null);
  assert.equal(await confirmThreadsConnection(request(), { intent: 'bad' }), null);
  assert.equal(global.fetch.mock.callCount(), 0);
});

test('wrong owner, unallocated profile and invalid OAuth are rejected before Zernio', redisOnly, async t => {
  const x = await setup(t);
  assert.equal(await x.begin(request('bob')), null);
  assert.equal(await x.begin(request('nobody')), null);
  assert.equal(x.allocations(), 0);
  assert.equal(await x.begin(request('bob'), { workspaceId: x.bobWorkspace }), null);
  assert.equal(x.allocations(), 1);
  assert.deepEqual(x.state.requests, []);
});

test('concurrent begin -> exactly one issued link; secret is hashed and TTL is bounded', redisOnly, async t => {
  const x = await setup(t);
  const results = await Promise.all([x.begin(), x.begin(), x.begin()]);
  assert.equal(results.filter(Boolean).length, 1);
  assert.deepEqual(results.find(Boolean), { connectUrl: 'https://zernio.com/connect/welcome?ticket=synthetic-ticket' });
  assert.equal(x.state.requests.length, 1);
  assert.match(x.state.intent, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(await x.redis('GET', profileLock), hash(x.state.intent));
  const record = await x.redis('GET', key(x.state.intent));
  assert.equal(JSON.parse(record).phase, 'issued');
  assert.ok(!record.includes(x.state.intent));
  assert.ok(await x.redis('TTL', key(x.state.intent)) <= 600);
  assert.ok(await x.redis('TTL', key(x.state.intent)) > 0);
});

test('cross-owner callback, wrong profile, untrusted native ID, preview replay and invalid confirmation', redisOnly, async t => {
  const x = await setup(t);
  assert.ok(await x.begin());
  assert.equal(await x.preview({}, request('bob')), null);
  assert.equal(await x.preview({ profileId: otherProfile }), null);
  assert.equal(await x.preview({ platformUserId: native }), null);
  assert.equal(x.state.requests.length, 1);
  const results = await Promise.all([x.preview(), x.preview(), x.preview()]);
  assert.equal(results.filter(Boolean).length, 1);
  const verified = results.find(Boolean);
  assert.equal(verified.accountId, native);
  assert.equal(verified.username, 'verified_user');
  assert.equal(await resolveProviderBinding(x.principal, x.workspaceId, native), null);
  assert.ok(!(await x.redis('GET', key(x.state.intent))).includes(verified.confirmation));
  assert.equal(await x.confirm(verified.confirmation, {}, request('bob')), null);
  assert.equal(await x.confirm('x'.repeat(43)), null);
  assert.equal(await x.confirm(verified.confirmation, { accountId: '42' }), null);
  assert.equal(x.state.requests.length, 2);
  const confirmations = await Promise.all([x.confirm(verified.confirmation), x.confirm(verified.confirmation)]);
  assert.equal(confirmations.filter(Boolean).length, 1);
  assert.deepEqual(confirmations.find(Boolean), { accountId: native, username: 'verified_user' });
  assert.deepEqual(await resolveProviderBinding(x.principal, x.workspaceId, native), ids);
  assert.equal(await x.redis('EXISTS', key(x.state.intent), profileLock), 0);
  assert.equal(await x.preview(), null);
  assert.equal(await x.confirm(verified.confirmation), null);
  assert.equal(x.state.requests.length, 3);
  assert.match(await x.redis('GET', 'ohv:mcp:budget:zernio:global'), /^\d+:3$/);
});

test('forged callback account ID fails exact upstream verification and cannot retry', redisOnly, async t => {
  const x = await setup(t);
  assert.ok(await x.begin());
  assert.equal(await x.preview({ accountId: otherAccount }), null);
  assert.equal(await x.preview(), null);
  assert.equal(await resolveProviderBinding(x.principal, x.workspaceId, native), null);
  assert.equal(x.state.requests.length, 2);
});

for (const kind of ['expired', 'missing lock', 'wrong lock', 'workspace revoked', 'profile reassigned']) {
  test('confirmation rejects ' + kind + ' without spending another request', redisOnly, async t => {
    const x = await setup(t);
    assert.ok(await x.begin());
    const verified = await x.preview();
    assert.ok(verified);
    if (kind === 'expired') await x.redis('PEXPIRE', key(x.state.intent), 0);
    if (kind === 'missing lock') await x.redis('DEL', profileLock);
    if (kind === 'wrong lock') await x.redis('SET', profileLock, 'other', 'EX', 600);
    if (kind === 'workspace revoked') await x.redis('DEL', 'ohv:mcp:workspace:' + x.workspaceId);
    if (kind === 'profile reassigned') await x.redis('SET', 'ohv:mcp:zernio:profile:' + profile, x.bobWorkspace);
    assert.equal(await x.confirm(verified.confirmation), null);
    assert.equal(x.state.requests.length, 2);
    assert.equal(await resolveProviderBinding(x.principal, x.workspaceId, native), null);
  });
}

for (const kind of ['native identity changed', 'username changed', 'write scopes', 'no analytics', 'OAuth revoked', 'Redis failure']) {
  test('confirmation fails closed: ' + kind, redisOnly, async t => {
    const x = await setup(t);
    assert.ok(await x.begin());
    const verified = await x.preview();
    assert.ok(verified);
    if (kind === 'native identity changed') x.state.account.platformUserId = '42';
    if (kind === 'username changed') x.state.account.username = 'changed';
    if (kind === 'write scopes') x.state.account.scopeAreas = ['read', 'publish'];
    if (kind === 'no analytics') x.state.analytics = false;
    if (kind === 'OAuth revoked') x.state.onVerify = () => { x.state.active = false; };
    if (kind === 'Redis failure') x.state.onVerify = () => { x.failCommands.add('EVAL'); };
    assert.equal(await x.confirm(verified.confirmation), null);
    x.failCommands.clear();
    assert.equal(await resolveProviderBinding(x.principal, x.workspaceId, native), null);
    assert.equal(await x.confirm(verified.confirmation), null);
    assert.equal(x.state.requests.length, 3);
  });
}

test('a concurrent native claim by another workspace cannot be overwritten', redisOnly, async t => {
  const x = await setup(t);
  assert.ok(await x.begin());
  const verified = await x.preview();
  const foreign = { ...ids, profileId: otherProfile, accountId: otherAccount };
  x.state.onVerify = async () => assert.equal(await bindVerifiedProviderAccount(x.bob, x.bobWorkspace, foreign), true);
  assert.equal(await x.confirm(verified.confirmation), null);
  assert.deepEqual(await resolveProviderBinding(x.bob, x.bobWorkspace, native), foreign);
  assert.equal(await resolveProviderBinding(x.principal, x.workspaceId, native), null);
});

test('revocation while confirmation verifier is in flight leaves tombstones intact', redisOnly, async t => {
  const x = await setup(t);
  assert.ok(await x.begin());
  const verified = await x.preview();
  x.state.onVerify = async () => {
    assert.equal(await bindVerifiedProviderAccount(x.principal, x.workspaceId, ids), true);
    assert.equal(await revokeProviderBinding(x.principal, x.workspaceId, native), true);
  };
  assert.equal(await x.confirm(verified.confirmation), null);
  assert.equal(await resolveProviderBinding(x.principal, x.workspaceId, native), null);
  assert.equal(JSON.parse(await x.redis('GET', 'ohv:mcp:threads:' + native)).state, 'revoked');
});

test('quota is charged for all external requests, confirmation is blocked at exhaustion', redisOnly, async t => {
  const x = await setup(t);
  process.env[workspaceLimit] = '2';
  assert.ok(await x.begin());
  const verified = await x.preview();
  assert.ok(verified);
  assert.equal(await x.confirm(verified.confirmation), null);
  assert.equal(x.state.requests.length, 2);
  assert.match(await x.redis('GET', 'ohv:mcp:budget:zernio:global'), /^\d+:2$/);
  assert.equal(await resolveProviderBinding(x.principal, x.workspaceId, native), null);
});

test('intent-scoped quota checks live phase and exact account before debit', redisOnly, async t => {
  const x = await setup(t);
  assert.ok(await x.begin());
  const state = JSON.parse(await x.redis('GET', key(x.state.intent)));
  const gate = createReserveRequest(x.principal, x.workspaceId, { kind: 'onboarding', profileId: profile,
    intent: { digest: hash(x.state.intent), state } });
  assert.equal(await gate({ operation: 'verify_account', profileId: profile, accountId: providerAccount }), false);
  assert.ok(await x.preview());
  assert.equal(await gate({ operation: 'connect_url', profileId: profile }), false);
  assert.match(await x.redis('GET', 'ohv:mcp:budget:zernio:global'), /^\d+:2$/);
});
