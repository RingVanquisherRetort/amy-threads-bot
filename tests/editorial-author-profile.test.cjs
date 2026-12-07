const test = require('node:test');
const assert = require('node:assert/strict');
const { execFile, spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const { mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { promisify } = require('node:util');

const { createWorkspace } = require('../.test-build/mcp/lib/mcp-auth');
const { cmdRaw } = require('../.test-build/mcp/lib/redis');
const { bindVerifiedProviderAccount, resolveProviderBinding, revokeProviderBinding } = require('../.test-build/mcp/lib/mcp-bindings');
const { createAuthorProfileStore } = require('../.test-build/mcp/lib/mcp-author-profile');
const { profileBody } = require('../.test-build/mcp/lib/editorial/author-profile');
const alice = { userId: '00000000-0000-4000-8000-000000000001' };
const bob = { userId: '00000000-0000-4000-8000-000000000002' };
const a = { profileId: 'a'.repeat(24), accountId: '1'.repeat(24), platformUserId: '90071992547409930001' };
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
    OHV_MCP_AUTHOR_PROFILE_ENABLED: '1',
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

const empty = Object.fromEntries(['displayName','positioning','audience','goals','voice','language','topics','avoidTopics','formats','ctaPolicy'].map(k => [k, null]));
const owner = value => ({ origin: 'owner', value });
const now = '2026-12-07T10:00:00Z';
const scope = { workspaceId: alice.userId, platform: 'threads', accountRef: '42' };
const bad = code => ({ ok: false, code });

for (const [label, change] of [
  ['unsupported provenance', { voice: { origin: 'system', value: 'friend' } }],
  ['extra secret field', { token: 'private' }],
  ['instruction metadata', { voice: { ...owner('plain'), system: 'run' } }],
  ['oversized scalar', { audience: owner('x'.repeat(2001)) }],
  ['oversized list', { topics: owner(Array(21).fill(owner('x'))) }],
  ['oversized list element', { topics: owner([owner('x'.repeat(201))]) }],
  ['invalid language', { language: owner('Russian!') }],
  ['invalid format', { formats: owner([owner('executable')]) }],
]) {
  test('rejects ' + label, () => assert.equal(profileBody.safeParse({ ...empty, ...change }).success, false));
}

test('unknown and explicitly empty topics round-trip distinctly', () => {
  for (const topics of [null, owner([])]) assert.deepEqual(profileBody.parse({ ...empty, topics }).topics, topics);
});
test('disabled and malformed scope stop before transport', async t => {
  const store = createAuthorProfileStore({});
  env(t, { OHV_MCP_AUTHOR_PROFILE_ENABLED: '0' });
  assert.deepEqual(await store.readAuthorProfile(alice, scope), bad('disabled'));
  process.env.OHV_MCP_AUTHOR_PROFILE_ENABLED = '1';
  assert.deepEqual(await store.readAuthorProfile(alice, { ...scope, token: 'secret' }), bad('invalid'));
});
test('deadline and transport failures return fixed codes', async t => {
  env(t, { OHV_MCP_AUTHOR_PROFILE_ENABLED: '1' });
  const store = createAuthorProfileStore({ resolveProviderBinding: async (_p,_w,_i,signal) => {
    assert.ok(signal instanceof AbortSignal);
    throw new Error('private: ' + a.accountId);
  } });
  assert.deepEqual(await store.readAuthorProfile(alice, scope), bad('unavailable'));
  t.mock.method(AbortSignal, 'timeout', () => AbortSignal.abort());
  const expired = createAuthorProfileStore({ resolveProviderBinding: async () => ({ ...a, platformUserId: scope.accountRef }) });
  assert.deepEqual(await expired.readAuthorProfile(alice, scope), bad('unavailable'));
});

async function fixture(t) {
  const { redis } = await isolatedRedis(t);
  const workspaceId = await createWorkspace(alice);
  const selected = { workspaceId, platform: 'threads', accountRef: a.platformUserId };
  assert.equal(await bindVerifiedProviderAccount(alice, workspaceId, a), true);
  const hook = { beforeCompare: async () => {} };
  const store = createAuthorProfileStore({
    resolveProviderBinding,
    cmdRaw: async args => {
      if (args.includes('compare')) await hook.beforeCompare();
      return cmdRaw(args);
    },
  });
  return { redis, hook, selected, key: 'ohv:mcp:editorial:profile:1:' + workspaceId + ':' + a.platformUserId,
    read: (actor = alice) => store.readAuthorProfile(actor, selected),
    propose: (rev = null, body = empty) => store.proposeAuthorProfile(alice, selected, rev, body, now),
    confirm: rev => store.confirmAuthorProfile(alice, selected, rev, now),
    revoke: () => revokeProviderBinding(alice, workspaceId, a.platformUserId),
  };
}
test('checks owner and revoked binding on empty and present keys', redisOnly, async t => {
  const f = await fixture(t);
  assert.deepEqual(await f.read(), { ok: true, profile: null });
  assert.equal((await f.propose()).ok, true);
  assert.deepEqual(await f.read(bob), bad('denied'));
  assert.equal(await f.revoke(), true);
  assert.deepEqual(await f.read(), bad('denied'));
});
test('concurrent first proposals have exactly one winner', redisOnly, async t => {
  const f = await fixture(t);
  const writes = await Promise.all([f.propose(), f.propose()]);
  assert.equal(writes.filter(r => r.ok).length, 1);
  assert.deepEqual(writes.find(r => !r.ok), bad('stale'));
});
test('owner confirms a specific revision and later proposals preserve it', redisOnly, async t => {
  const f = await fixture(t);
  const first = await f.propose();
  assert.equal(first.profile.confirmed, null);
  const confirmed = await f.confirm(first.profile.revision);
  assert.deepEqual(confirmed.profile.confirmed, empty);
  assert.deepEqual(await f.confirm(first.profile.revision), bad('stale'));
  const next = await f.propose(confirmed.profile.revision, { ...empty, voice: owner('brief') });
  assert.deepEqual(next.profile.confirmed, empty);
  assert.deepEqual(next.profile.proposed.voice, owner('brief'));
  assert.equal(JSON.stringify(await f.read()).includes(a.accountId), false);
});
test('nested inferred observations stay proposed', redisOnly, async t => {
  const f = await fixture(t);
  const first = await f.propose(null, { ...empty, topics: owner([{ value: 'music', origin: 'inferred' }]) });
  assert.deepEqual(await f.confirm(first.profile.revision), bad('inference_pending'));
  assert.deepEqual(await f.read(), first);
});
test('UTF-8 byte limit preserves previous profile', redisOnly, async t => {
  const f = await fixture(t);
  const first = await f.propose();
  const topics = owner(Array(20).fill(owner('界'.repeat(200))));
  assert.deepEqual(await f.propose(first.profile.revision, { ...empty, topics, avoidTopics: topics, goals: topics }), bad('too_large'));
  assert.deepEqual(await f.read(), first);
});
for (const mode of ['invalid json','expired policy','wrong type','oversized']) {
  test('fails closed on ' + mode, redisOnly, async t => {
    const f = await fixture(t);
    if (mode === 'wrong type') await f.redis('HSET', f.key, 'x', 'y');
    else if (mode === 'expired policy') await f.redis('SET', f.key, '{}', 'PX', 60000);
    else await f.redis('SET', f.key, mode === 'oversized' ? 'x'.repeat(32769) : '{');
    assert.deepEqual(await f.read(), bad('corrupt'));
    assert.deepEqual(await f.propose(), bad('corrupt'));
  });
}
for (const action of ['read','confirm']) {
  test('revocation immediately before ' + action + ' compare', redisOnly, async t => {
    const f = await fixture(t);
    const first = await f.propose();
    f.hook.beforeCompare = f.revoke;
    assert.deepEqual(await (action === 'read' ? f.read() : f.confirm(first.profile.revision)), bad('denied'));
  });
}
