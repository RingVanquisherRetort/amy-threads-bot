const test = require('node:test');
const assert = require('node:assert/strict');
const { execFile, spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const { mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { promisify } = require('node:util');

const { bindVerifiedThreadsAccount, createWorkspace, getOwnedThreadsAccount, issueMcpSession } =
  require('../.test-build/mcp/lib/mcp-auth');
const { assignVerifiedZernioProfile, bindVerifiedProviderAccount, resolveProviderBinding, revokeProviderBinding } =
  require('../.test-build/mcp/lib/mcp-bindings');
const { createReserveRequest } = require('../.test-build/mcp/lib/mcp-budget');
const { readOwnedThreadsAnalytics } = require('../.test-build/mcp/lib/mcp-analytics');
const { createZernioThreadsProvider } = require('../.test-build/mcp/lib/providers/zernio-threads');

const alice = { userId: '00000000-0000-4000-8000-000000000001' };
const bob = { userId: '00000000-0000-4000-8000-000000000002' };
const a = { profileId: 'a'.repeat(24), accountId: '1'.repeat(24), platformUserId: '90071992547409930001' };
const b = { profileId: 'b'.repeat(24), accountId: '2'.repeat(24), platformUserId: '90071992547409930002' };
const workspaceLimit = 'OHV_MCP_ZERNIO_WORKSPACE_DAILY_LIMIT';
const globalLimit = 'OHV_MCP_ZERNIO_GLOBAL_DAILY_LIMIT';
const globalKey = 'ohv:mcp:budget:zernio:global';
const budgetKey = workspace => 'ohv:mcp:budget:zernio:workspace:' + workspace;
const nativeKey = nativeId => 'ohv:mcp:threads:' + nativeId;
const requestFor = ({ profileId, accountId }, operation = 'read_analytics') => ({ operation, profileId, accountId });
const gateFor = (actor, workspace, binding) => createReserveRequest(actor, workspace, { kind: 'bound', binding });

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
async function isolatedRedis(t) {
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
    [workspaceLimit]: '2', [globalLimit]: '3',
  });
  const failCommands = new Set();
  t.mock.method(global, 'fetch', async (url, init) => {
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

test('invalid or absent quotas deny before storage or upstream', async t => {
  env(t, { [workspaceLimit]: '2', [globalLimit]: '3' });
  let calls = 0;
  t.mock.method(global, 'fetch', () => { calls++; throw Error('unexpected Redis request'); });
  const gate = gateFor(alice, alice.userId, a);
  const provider = createZernioThreadsProvider({
    enabled: true, apiKey: 'synthetic-only', reserveRequest: gate,
    fetch: async () => { calls++; throw Error('unexpected provider request'); },
  });
  for (const [key, value] of [
    [globalLimit, undefined], [workspaceLimit, ''], [workspaceLimit, '0'],
    [globalLimit, '2.5'], [globalLimit, '2147483648'], [workspaceLimit, ' 2'],
  ]) {
    process.env[workspaceLimit] = '2';
    process.env[globalLimit] = '3';
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
    await assert.rejects(() => provider.verifyAccount(a), { code: 'budget_denied' });
  }
  assert.equal(calls, 0);
});

test('native ID, provider account and profile ownership survive concurrent claims', redisOnly, async t => {
  const { redis } = await isolatedRedis(t);
  const [aws, bws, another] = await Promise.all([createWorkspace(alice), createWorkspace(bob), createWorkspace(alice)]);
  assert.equal(await bindVerifiedProviderAccount(bob, aws, a), false);
  assert.deepEqual(await Promise.all([
    assignVerifiedZernioProfile(alice, aws, a.profileId),
    assignVerifiedZernioProfile(bob, bws, b.profileId),
  ]), [true, true]);
  const actors = [[alice, aws, a], [bob, bws, { ...b, platformUserId: a.platformUserId }]];
  const results = await Promise.all(actors.map(args => bindVerifiedProviderAccount(...args)));
  assert.equal(results.filter(Boolean).length, 1);
  for (const [index, [actor, workspace, binding]] of actors.entries()) {
    assert.equal(await bindVerifiedProviderAccount(actor, workspace, binding), results[index]);
    assert.deepEqual(await resolveProviderBinding(actor, workspace, a.platformUserId), results[index] ? binding : null);
  }

  const otherAccount = { ...a, accountId: '3'.repeat(24), platformUserId: '43' };
  const duplicateProvider = { ...b, accountId: otherAccount.accountId, platformUserId: '44' };
  const providerRace = await Promise.all([
    bindVerifiedProviderAccount(alice, aws, otherAccount),
    bindVerifiedProviderAccount(bob, bws, duplicateProvider),
  ]);
  assert.equal(providerRace.filter(Boolean).length, 1);
  const rejected = providerRace[0] ? duplicateProvider : otherAccount;
  assert.equal(await redis('EXISTS', nativeKey(rejected.platformUserId)), 0);
  assert.equal(await assignVerifiedZernioProfile(alice, another, a.profileId), false);
  assert.equal(await bindVerifiedProviderAccount(bob, bws, { ...otherAccount, platformUserId: '45' }), false);
  assert.equal(await resolveProviderBinding(alice, another, a.platformUserId), null);
  assert.equal(await redis('TTL', nativeKey(a.platformUserId)), -1);
});

test('revocation survives legacy writes, old provider IDs and same-owner retries', redisOnly, async t => {
  const { redis } = await isolatedRedis(t);
  const [aws, bws] = await Promise.all([createWorkspace(alice), createWorkspace(bob)]);
  assert.equal(await bindVerifiedThreadsAccount(alice, aws, a.platformUserId), true);
  const oldNative = await redis('GET', nativeKey(a.platformUserId));
  assert.equal(await resolveProviderBinding(alice, aws, a.platformUserId), null);
  assert.equal(await bindVerifiedProviderAccount(bob, bws, a), false);
  assert.equal(await bindVerifiedProviderAccount(alice, aws, { ...a, username: 'verified_by_provider' }), true);
  const oldActive = await redis('GET', nativeKey(a.platformUserId));
  assert.equal(await revokeProviderBinding(bob, aws, a.platformUserId), false);
  const gate = gateFor(alice, aws, a);
  assert.equal(await gate(requestFor(a)), true);
  const [revoked] = await Promise.all([
    revokeProviderBinding(alice, aws, a.platformUserId),
    bindVerifiedProviderAccount(alice, aws, a),
  ]);
  assert.equal(revoked, true);
  assert.equal(await revokeProviderBinding(alice, aws, a.platformUserId), true);
  assert.equal(await bindVerifiedThreadsAccount(alice, aws, a.platformUserId), false);
  assert.equal(await bindVerifiedProviderAccount(alice, aws, a), false);
  assert.equal(await bindVerifiedProviderAccount(bob, bws, { ...b, accountId: a.accountId }), false);
  assert.equal(await bindVerifiedProviderAccount(bob, bws, { ...b, platformUserId: a.platformUserId }), false);
  assert.equal(await getOwnedThreadsAccount(alice, aws, a.platformUserId), null);
  assert.equal(await resolveProviderBinding(alice, aws, a.platformUserId), null);
  assert.equal(await gate(requestFor(a)), false);
  assert.equal(await redis('TTL', nativeKey(a.platformUserId)), -1);

  // The permanent reverse index still denies analytics if a stale native row is replayed.
  for (const oldValue of [oldNative, oldActive]) {
    await redis('SET', nativeKey(a.platformUserId), oldValue);
    assert.equal(await resolveProviderBinding(alice, aws, a.platformUserId), null);
    assert.equal(await gate(requestFor(a)), false);
  }
});

test('parallel reservations never overdraw workspace or global quota and roll over in UTC', redisOnly, async t => {
  const { redis } = await isolatedRedis(t);
  const [aws, bws] = await Promise.all([createWorkspace(alice), createWorkspace(bob)]);
  assert.equal(await bindVerifiedProviderAccount(alice, aws, a), true);
  assert.equal(await bindVerifiedProviderAccount(bob, bws, b), true);
  const gateA = gateFor(alice, aws, a);
  const gateB = gateFor(bob, bws, b);
  assert.equal(await gateFor(bob, aws, a)(requestFor(a)), false);
  assert.equal(await gateA(requestFor(b)), false);
  assert.equal(await redis('GET', globalKey), null);
  const race = gate => Promise.all(Array.from({ length: 10 }, gate));
  assert.equal((await race(() => gateA(requestFor(a)))).filter(Boolean).length, 2);
  assert.equal((await race(() => gateB(requestFor(b)))).filter(Boolean).length, 1);
  const [seconds] = await redis('TIME');
  const day = Math.floor(Number(seconds) / 86400);
  assert.equal(await redis('GET', budgetKey(aws)), day + ':2');
  assert.equal(await redis('GET', budgetKey(bws)), day + ':1');
  assert.equal(await redis('GET', globalKey), day + ':3');

  await redis('MSET', budgetKey(aws), (day - 1) + ':2', globalKey, (day - 1) + ':3');
  assert.equal(await gateA(requestFor(a)), true);
  assert.equal(await redis('GET', globalKey), day + ':1');
  await redis('SET', budgetKey(aws), (day + 1) + ':2');
  assert.equal(await gateA(requestFor(a)), false);
  await redis('SET', budgetKey(aws), 'invalid');
  assert.equal(await gateA(requestFor(a)), false);
  assert.equal(await redis('GET', globalKey), day + ':1');
});

test('mixed-workspace race exhausts global quota without partial debits', redisOnly, async t => {
  const { redis } = await isolatedRedis(t);
  const [aws, bws] = await Promise.all([createWorkspace(alice), createWorkspace(bob)]);
  assert.equal(await bindVerifiedProviderAccount(alice, aws, a), true);
  assert.equal(await bindVerifiedProviderAccount(bob, bws, b), true);
  const gateA = gateFor(alice, aws, a);
  const gateB = gateFor(bob, bws, b);
  const outcomes = await Promise.all(Array.from({ length: 10 }, () => [
    gateA(requestFor(a)), gateB(requestFor(b)),
  ]).flat());
  const usedA = outcomes.filter((ok, i) => ok && i % 2 === 0).length;
  const usedB = outcomes.filter((ok, i) => ok && i % 2 === 1).length;
  assert.equal(usedA + usedB, 3);
  assert.ok(usedA <= 2 && usedB <= 2);
  const [seconds] = await redis('TIME');
  const day = Math.floor(Number(seconds) / 86400);
  assert.equal(await redis('GET', budgetKey(aws)), day + ':' + usedA);
  assert.equal(await redis('GET', budgetKey(bws)), day + ':' + usedB);
  assert.equal(await redis('GET', globalKey), day + ':3');

  await redis('SET', globalKey, 'invalid');
  process.env[workspaceLimit] = '10';
  assert.equal(await gateA(requestFor(a)), false);
  assert.equal(await redis('GET', budgetKey(aws)), day + ':' + usedA);
  assert.equal(await redis('GET', globalKey), 'invalid');
});

test('onboarding reserves only for an allocated profile and an unclaimed verification account', redisOnly, async t => {
  await isolatedRedis(t);
  const [aws, bws] = await Promise.all([createWorkspace(alice), createWorkspace(bob)]);
  const connect = createReserveRequest(alice, aws, { kind: 'onboarding', profileId: a.profileId });
  const other = createReserveRequest(bob, bws, { kind: 'onboarding', profileId: a.profileId });
  const verify = createReserveRequest(alice, aws, {
    kind: 'onboarding', profileId: a.profileId, verificationAccountId: a.accountId,
  });
  const connectOp = { operation: 'connect_url', profileId: a.profileId };
  const verifyOp = requestFor(a, 'verify_account');
  assert.equal(await connect(connectOp), false);
  const assignments = await Promise.all([
    assignVerifiedZernioProfile(alice, aws, a.profileId),
    assignVerifiedZernioProfile(bob, aws, a.profileId),
  ]);
  assert.deepEqual(assignments, [true, false]);
  assert.equal(await other(connectOp), false);
  assert.equal(await verify(requestFor(a)), false);
  assert.equal(await verify(requestFor({ ...a, accountId: b.accountId }, 'verify_account')), false);
  assert.equal(await connect(connectOp), true);
  assert.equal(await verify(verifyOp), true);
  assert.equal(await bindVerifiedProviderAccount(alice, aws, a), true);
  process.env[workspaceLimit] = '10';
  assert.equal(await verify(verifyOp), false);
  assert.equal(await revokeProviderBinding(alice, aws, a.platformUserId), true);
  assert.equal(await verify(verifyOp), false);
});

test('failed storage or exhausted quota stops Zernio before the blocked request', redisOnly, async t => {
  const { failCommands } = await isolatedRedis(t);
  const workspaceId = await createWorkspace(alice);
  assert.equal(await bindVerifiedProviderAccount(alice, workspaceId, a), true);
  const providerCalls = [];
  const provider = createZernioThreadsProvider({
    enabled: true, apiKey: 'synthetic-only', reserveRequest: gateFor(alice, workspaceId, a),
    fetch: async url => {
      providerCalls.push(url.pathname);
      return Response.json({ accounts: [{
        _id: a.accountId, profileId: a.profileId, platform: 'threads', platformUserId: a.platformUserId,
        username: 'fixture', isActive: true, scopeAreas: ['read'],
      }], hasAnalyticsAccess: true });
    },
  });
  failCommands.add('EVAL');
  await assert.rejects(() => provider.verifyAccount(a), { code: 'budget_denied' });
  assert.deepEqual(providerCalls, []);
  failCommands.clear();
  process.env[workspaceLimit] = '1';
  await assert.rejects(() => provider.readAnalytics(a, '2026-12-01', '2026-12-05'), { code: 'budget_denied' });
  assert.deepEqual(providerCalls, ['/api/v1/accounts']);
});

test('analytics discards results when a binding is revoked during an in-flight call', redisOnly, async t => {
  const { redis } = await isolatedRedis(t);
  const workspaceId = await createWorkspace(alice);
  const token = await issueMcpSession(alice.userId);
  assert.equal(await bindVerifiedProviderAccount(alice, workspaceId, a), true);
  const oldActive = await redis('GET', nativeKey(a.platformUserId));
  const result = await readOwnedThreadsAnalytics(
    new Request('https://mcp.invalid', { headers: { authorization: 'Bearer ' + token } }),
    { workspaceId, accountId: a.platformUserId, fromDate: '2026-12-01', toDate: '2026-12-05' },
    {
      resolveProviderBinding,
      now: () => Date.parse('2026-12-06T12:00:00Z'),
      provider: { async readAnalytics(binding, fromDate, toDate) {
        assert.deepEqual(binding, a);
        assert.equal(await revokeProviderBinding(alice, workspaceId, a.platformUserId), true);
        // Model a stale native record while the authoritative index is already revoked.
        await redis('SET', nativeKey(a.platformUserId), oldActive);
        return { fromDate, toDate, posts: [], hasMore: false, pageSize: 25 };
      } },
    },
  );
  assert.deepEqual(result, { ok: false, code: 'account_unavailable' });
});
