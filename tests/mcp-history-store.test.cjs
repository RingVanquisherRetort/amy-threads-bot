const test = require('node:test');
const assert = require('node:assert/strict');
const { execFile, spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const { mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { promisify } = require('node:util');
const { createWorkspace, workspaceKey, threadsBindingKey } = require('../.test-build/mcp/lib/mcp-auth');
const {
  bindVerifiedProviderAccount, revokeProviderBinding, zernioAccountKey, zernioProfileKey,
} = require('../.test-build/mcp/lib/mcp-bindings');
const { MAX_HISTORY_BYTES, readThreadsHistory, updateThreadsHistory } =
  require('../.test-build/mcp/lib/mcp-history-store');

const flag = 'OHV_MCP_HISTORY_REDIS_ENABLED';
const owner = { userId: '00000000-0000-4000-8000-000000000001' };
const other = { userId: '00000000-0000-4000-8000-000000000002' };
const binding = { profileId: 'a'.repeat(24), accountId: '1'.repeat(24), platformUserId: '90071992547409930001' };
const policy = { reportAt: '2026-12-06T12:00:00Z', cutoffAt: '2026-12-01T00:00:00Z', maxBytes: MAX_HISTORY_BYTES, maxRecords: 10000 };
const reportAt = '2026-12-07T12:00:00Z';
const cutoffAt = '2026-12-04T00:00:00Z';
const scopeFor = workspaceId => ({ workspaceId, platform: 'threads', accountRef: binding.platformUserId });
const failure = code => ({ ok: false, code });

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

function row(workspaceId, postId = '123', views = 0) {
  return {
    scope: scopeFor(workspaceId), source: { provider: 'zernio', semantics: 'zernio-threads/1' }, postId,
    publishedAt: '2026-12-01T00:00:00.000Z', snapshotAt: '2026-12-03T00:00:00.000Z',
    retrievedAt: '2026-12-05T00:00:00.000Z', syncStatus: 'synced',
    metrics: { views, likes: null, comments: 2, shares: 0 },
  };
}

test('disabled by default and ignores non-exact flag values without Redis', async t => {
  env(t, { [flag]: '0' });
  const fetch = t.mock.method(global, 'fetch', () => assert.fail('Unexpected Redis request'));
  for (const value of [undefined, '0', 'true', '']) {
    if (value === undefined) delete process.env[flag];
    else process.env[flag] = value;
    assert.deepEqual(await readThreadsHistory(owner, owner.userId, binding.platformUserId, policy), failure('disabled'));
    assert.deepEqual(await updateThreadsHistory(owner, owner.userId, binding.platformUserId, policy, '[]'), failure('disabled'));
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test('rejects invalid scope, policy and JSON before storage access', async t => {
  env(t, { [flag]: '1' });
  const fetch = t.mock.method(global, 'fetch', () => assert.fail('Unexpected Redis request'));
  for (const input of [
    [null, owner.userId, binding.platformUserId, policy],
    [owner, 'arbitrary:key', binding.platformUserId, policy],
    [owner, 'AAAAAAAA-0000-4000-8000-000000000001', binding.platformUserId, policy],
    [owner, owner.userId, '0012', policy],
    [owner, owner.userId, binding.platformUserId, { ...policy, maxBytes: MAX_HISTORY_BYTES + 1 }],
    [owner, owner.userId, binding.platformUserId, { ...policy, maxRecords: 0 }],
    [owner, owner.userId, binding.platformUserId, { ...policy, cutoffAt: reportAt }],
    [owner, owner.userId, binding.platformUserId, undefined],
  ]) assert.deepEqual(await readThreadsHistory(...input), failure('invalid_input'));

  for (const input of [undefined, '{}', '[', JSON.stringify(Array(26).fill(null))]) {
    assert.deepEqual(await updateThreadsHistory(owner, owner.userId, binding.platformUserId, policy, input), failure('invalid_input'));
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test('bounds incoming UTF-8 bytes before decoding or accessing Redis', async t => {
  env(t, { [flag]: '1' });
  const fetch = t.mock.method(global, 'fetch', () => assert.fail('Unexpected Redis request'));
  const input = JSON.stringify(['💡'.repeat(20)]);
  assert.ok(input.length < 60 && Buffer.byteLength(input) > 60);
  assert.deepEqual(await updateThreadsHistory(owner, owner.userId, binding.platformUserId,
    { ...policy, maxBytes: 60 }, input), failure('limit_exceeded'));
  assert.equal(fetch.mock.callCount(), 0);
});

test('handles Redis errors and deadlines with a fixed result', async t => {
  env(t, { [flag]: '1', UPSTASH_REDIS_REST_URL: 'https://redis.invalid', UPSTASH_REDIS_REST_TOKEN: 'synthetic-only' });
  const fetch = t.mock.method(global, 'fetch', async (_url, init) => {
    assert.ok(init.signal instanceof AbortSignal);
    init.signal.throwIfAborted();
    return new Response('synthetic-secret-error', { status: 503 });
  });
  const read = () => readThreadsHistory(owner, owner.userId, binding.platformUserId, policy);
  assert.deepEqual(await read(), failure('unavailable'));
  const timeout = t.mock.method(AbortSignal, 'timeout', () => AbortSignal.abort(new DOMException('secret detail', 'TimeoutError')));
  assert.deepEqual(await read(), failure('unavailable'));
  assert.equal(timeout.mock.callCount(), 1);
  assert.equal(fetch.mock.callCount(), 2);
});

const serverBin = process.env.OHV_TEST_REDIS_SERVER || 'redis-server';
const cliBin = process.env.OHV_TEST_REDIS_CLI || 'redis-cli';
const hasRedis = [serverBin, cliBin].every(bin => spawnSync(bin, ['--version'], { timeout: 2000 }).status === 0);
if (process.env.OHV_REQUIRE_TEST_REDIS === '1' && !hasRedis) throw new Error('Required local Redis binaries missing');
const integration = { skip: hasRedis ? false : 'requires local redis-server and redis-cli' };
const run = promisify(execFile);

// Production scripts run unchanged in a disposable Unix-socket-only Redis.
// Only the REST wrapper is replaced; no requests can leave the process.
async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'ohv-hist-'));
  const socket = join(dir, 'redis.sock');
  const server = spawn(serverBin, [
    '--port', '0', '--unixsocket', socket, '--unixsocketperm', '700',
    '--dir', dir, '--save', '', '--appendonly', 'no',
  ], { stdio: 'ignore' });
  const stopped = once(server, 'close');
  t.after(async () => {
    server.kill();
    try { await stopped; } finally { await rm(dir, { recursive: true, force: true }); }
  });
  async function redis(...args) {
    const { stdout } = await run(cliBin, ['-s', socket, '--json', '-e', ...args.map(String)], {
      timeout: 3000, maxBuffer: 2 * 1024 * 1024,
    });
    return JSON.parse(stdout);
  }
  for (let attempt = 0; ; attempt++) {
    try { assert.equal(await redis('PING'), 'PONG'); break; }
    catch (error) {
      if (attempt === 49 || server.exitCode !== null) throw error;
      await delay(20);
    }
  }
  env(t, { [flag]: '1', UPSTASH_REDIS_REST_URL: 'https://redis.invalid', UPSTASH_REDIS_REST_TOKEN: 'synthetic-only' });
  const hooks = { before: async () => {}, after: async () => {} };
  const phases = [];
  t.mock.method(global, 'fetch', async (url, init) => {
    assert.equal(url, 'https://redis.invalid');
    assert.equal(init.cache, 'no-store');
    const args = JSON.parse(init.body);
    assert.ok(['GET', 'SET', 'EVAL'].includes(args[0]));
    const phase = args[0] !== 'EVAL' || args[2] !== 5 ? 'binding' :
      args[1].includes("raw ~= ARGV[6]") ? 'compare' : 'read';
    phases.push(phase);
    await hooks.before(phase);
    let result;
    try { result = await redis(...args); }
    catch { return Response.json({ error: 'synthetic Redis failure' }, { status: 503 }); }
    await hooks.after(phase, result);
    return Response.json({ result });
  });
  const workspaceId = await createWorkspace(owner);
  assert.equal(await bindVerifiedProviderAccount(owner, workspaceId, binding), true);
  const key = `ohv:mcp:history:zernio:1:${workspaceId}:${binding.platformUserId}`;
  return {
    redis, workspaceId, key, hooks, phases,
    raw: () => redis('GET', key),
    read: (p = policy, actor = owner) => readThreadsHistory(actor, workspaceId, binding.platformUserId, p),
    write: (records = [row(workspaceId)], p = policy, actor = owner) =>
      updateThreadsHistory(actor, workspaceId, binding.platformUserId, p, JSON.stringify(records)),
  };
}

test('empty read is distinct from an invalid stored value', integration, async t => {
  const f = await fixture(t);
  assert.deepEqual(await f.read(), { ok: true, revision: null, records: [], listing: { completenessProven: false } });
  for (const raw of ['', 'null', '{broken', '{"schema":"different/1"}']) {
    await f.redis('SET', f.key, raw);
    assert.deepEqual(await f.read(), failure('corrupt'));
    assert.deepEqual(await f.write(), failure('corrupt'));
    assert.equal(await f.raw(), raw);
  }
});

test('denies foreign, missing and revoked bindings', integration, async t => {
  const f = await fixture(t);
  assert.equal((await f.write()).ok, true);
  const old = await f.raw();
  assert.deepEqual(await f.read(policy, other), failure('account_unavailable'));
  assert.deepEqual(await f.write([], policy, other), failure('account_unavailable'));
  assert.deepEqual(await readThreadsHistory(owner, f.workspaceId, '42', policy), failure('account_unavailable'));
  assert.equal(await revokeProviderBinding(owner, f.workspaceId, binding.platformUserId), true);
  assert.deepEqual(await f.read(), failure('account_unavailable'));
  assert.deepEqual(await f.write(), failure('account_unavailable'));
  assert.equal(await f.raw(), old);
});

test('rejects a foreign record inside a canonical owner envelope', integration, async t => {
  const f = await fixture(t);
  assert.equal((await f.write()).ok, true);
  const foreign = JSON.parse(await f.raw());
  foreign.records[0].scope.accountRef = '42';
  const corrupt = JSON.stringify(foreign);
  await f.redis('SET', f.key, corrupt);
  assert.deepEqual(await f.read(), failure('corrupt'));
  assert.deepEqual(await f.write(), failure('corrupt'));
  assert.equal(await f.raw(), corrupt);
});

test('stores 0 and null, never refreshes a repeated observation or claims completeness', integration, async t => {
  const f = await fixture(t);
  const created = await f.write();
  const raw = await f.raw();
  assert.equal(created.changed, true);
  assert.match(created.revision, /^[a-f0-9-]{36}$/);
  assert.equal(await f.redis('PTTL', f.key), -1);
  const same = row(f.workspaceId);
  same.retrievedAt = '2026-12-06T00:00:00Z';
  assert.deepEqual(await f.write([same]), { ...created, changed: false });
  const read = await f.read();
  assert.equal(read.revision, created.revision);
  assert.deepEqual(read.records, [row(f.workspaceId)]);
  assert.deepEqual(read.listing, { completenessProven: false });
  assert.equal(await f.raw(), raw);
});

test('parallel creation retries on the winner and preserves both records', integration, async t => {
  const f = await fixture(t);
  let paired = 0;
  let release;
  const barrier = new Promise(resolve => { release = resolve; });
  f.hooks.after = async (phase, result) => {
    if (phase !== 'read' || result[0] !== 'empty') return;
    if (++paired === 2) release();
    await barrier;
  };
  const results = await Promise.all(['123', '456'].map(id => f.write([row(f.workspaceId, id)])));
  assert.equal(paired, 2);
  assert.ok(results.every(result => result.ok && result.changed));
  assert.notEqual(results[0].revision, results[1].revision);
  assert.deepEqual((await f.read()).records.map(record => record.postId), ['123', '456']);
});

test('parallel writes preserve distinct variants of the same snapshot', integration, async t => {
  const f = await fixture(t);
  assert.equal((await f.write([])).ok, true);
  const writes = await Promise.all([0, 57].map(views => f.write([row(f.workspaceId, '123', views)])));
  assert.ok(writes.every(result => result.ok));
  const read = await f.read();
  assert.deepEqual(read.records.map(record => record.metrics.views), [0, 57]);
  assert.equal(read.listing.completenessProven, false);
});

test('detects an ABA value change even when observations are identical', integration, async t => {
  const f = await fixture(t);
  const created = await f.write();
  const original = JSON.parse(await f.raw());
  const changed = { ...original, revision: '00000000-0000-4000-8000-000000000005' };
  let steps = 0;
  f.hooks.before = async phase => {
    if (phase === 'compare' && steps++ === 0) await f.redis('SET', f.key, JSON.stringify(changed));
  };
  const result = await f.write();
  assert.equal(steps, 2);
  assert.equal(result.changed, false);
  assert.notEqual(result.revision, created.revision);
  assert.equal(result.revision, changed.revision);
});

test('exhausts exactly three CAS attempts without overwriting a concurrent winner', integration, async t => {
  const f = await fixture(t);
  assert.equal((await f.write()).ok, true);
  let steps = 0;
  let winner;
  f.hooks.before = async phase => {
    if (phase !== 'compare') return;
    const record = JSON.parse(await f.raw());
    record.revision = '00000000-0000-4000-8000-00000000000' + ++steps;
    winner = JSON.stringify(record);
    await f.redis('SET', f.key, winner);
  };
  assert.deepEqual(await f.write([row(f.workspaceId, '444')]), failure('conflict'));
  assert.equal(steps, 3);
  assert.equal(await f.raw(), winner);
});

test('rechecks all four authorization keys atomically when reading Redis', integration, async t => {
  const f = await fixture(t);
  assert.equal((await f.write()).ok, true);
  for (const key of [workspaceKey(f.workspaceId), threadsBindingKey(binding.platformUserId),
    zernioAccountKey(binding.accountId), zernioProfileKey(binding.profileId)]) {
    const backup = await f.redis('GET', key);
    f.hooks.before = async phase => {
      if (phase === 'read') await f.redis('SET', key, 'mismatched');
    };
    assert.deepEqual(await f.read(), failure('account_unavailable'));
    await f.redis('SET', key, backup);
  }
});

test('revocation after read but before CAS stops the write', integration, async t => {
  const f = await fixture(t);
  const old = await f.raw();
  f.hooks.before = async phase => {
    if (phase === 'compare') assert.equal(await revokeProviderBinding(owner, f.workspaceId, binding.platformUserId), true);
  };
  assert.deepEqual(await f.write(), failure('account_unavailable'));
  assert.equal(await f.raw(), old);
});

test('a changed provider binding blocks returning the read result', integration, async t => {
  const f = await fixture(t);
  assert.equal((await f.write()).ok, true);
  f.hooks.before = async phase => {
    if (phase !== 'compare') return;
    const nativeKey = threadsBindingKey(binding.platformUserId);
    const record = JSON.parse(await f.redis('GET', nativeKey));
    await f.redis('SET', nativeKey, JSON.stringify({ ...record, profileId: 'b'.repeat(24) }));
  };
  assert.deepEqual(await f.read(), failure('account_unavailable'));
});

test('new cutoff filters read without mutation and update persists the watermark', integration, async t => {
  const f = await fixture(t);
  const first = await f.write();
  const old = await f.raw();
  const nextPolicy = { ...policy, reportAt, cutoffAt };
  const transient = await f.read(nextPolicy);
  assert.deepEqual(transient.records, []);
  assert.equal(transient.revision, first.revision);
  assert.equal(await f.raw(), old);
  const pruned = await f.write([], nextPolicy);
  assert.equal(pruned.changed, true);
  assert.notEqual(pruned.revision, first.revision);
  assert.equal(await f.redis('PTTL', f.key), -1);
  assert.deepEqual(await f.write(), failure('policy_regression'));
  assert.deepEqual(await f.read({ ...nextPolicy, cutoffAt: policy.cutoffAt }), failure('policy_regression'));
  assert.deepEqual(await f.write([row(f.workspaceId)], nextPolicy), { ...pruned, changed: false });
  assert.deepEqual((await f.read(nextPolicy)).records, []);
});

test('rejects a backwards report time independently of cutoff', integration, async t => {
  const f = await fixture(t);
  const first = await f.write();
  assert.equal((await f.write([], { ...policy, reportAt })).changed, true);
  assert.deepEqual(await f.write([], policy), failure('policy_regression'));
  const current = await f.read({ ...policy, reportAt });
  assert.notEqual(first.revision, current.revision);
  assert.equal(current.records.length, 1);
});

test('refuses record and outgoing byte caps without changing previous state', integration, async t => {
  const f = await fixture(t);
  assert.equal((await f.write()).ok, true);
  const old = await f.raw();
  const extra = row(f.workspaceId, '999');
  assert.deepEqual(await f.write([extra], { ...policy, maxRecords: 1 }), failure('limit_exceeded'));
  assert.deepEqual(await f.write([extra], { ...policy, maxBytes: Buffer.byteLength(old) }), failure('limit_exceeded'));
  assert.equal(await f.raw(), old);
});

test('Redis bounds in-place UTF-8 size before returning a stored value', integration, async t => {
  const f = await fixture(t);
  const unicode = 'é'.repeat(100);
  await f.redis('SET', f.key, unicode);
  f.hooks.after = async (phase, result) => {
    if (phase === 'read') assert.deepEqual(result, ['limit_exceeded']);
  };
  const small = { ...policy, maxBytes: 150 };
  assert.deepEqual(await f.read(small), failure('limit_exceeded'));
  assert.deepEqual(await f.write([], small), failure('limit_exceeded'));
  assert.equal(await f.raw(), unicode);
});

test('existing TTL or non-string history is corrupt, including a TTL added before CAS', integration, async t => {
  const f = await fixture(t);
  await f.redis('HSET', f.key, 'field', 'value');
  assert.deepEqual(await f.read(), failure('corrupt'));
  await f.redis('SET', f.key, 'bad', 'PX', 60000);
  assert.deepEqual(await f.write(), failure('corrupt'));

  const g = await fixture(t);
  assert.equal((await g.write()).ok, true);
  const old = await g.raw();
  g.hooks.before = async phase => {
    if (phase === 'compare') await g.redis('PEXPIRE', g.key, 60000);
  };
  assert.deepEqual(await g.write([row(g.workspaceId, '444')]), failure('corrupt'));
  assert.equal(await g.raw(), old);
});
