const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { issueMcpSession, createWorkspace, bindVerifiedThreadsAccount } = require('../.test-build/mcp/lib/mcp-auth.js');
const { readOwnedThreadsAnalytics } = require('../.test-build/mcp/lib/mcp-analytics.js');
const { createZernioThreadsProvider } = require('../.test-build/mcp/lib/providers/zernio-threads.js');
const alice = { userId: '00000000-0000-4000-8000-000000000001' };
const bob = { userId: '00000000-0000-4000-8000-000000000002' };
const ids = { profileId: '0123456789abcdef01234567', accountId: 'fedcba9876543210fedcba98', platformUserId: '90071992547409930001' };
const now = Date.parse('2026-12-06T12:00:00Z');
const fromDate = '2026-11-29', toDate = '2026-12-05';

async function setup(t, config = {}) {
  const prior = { ...process.env };
  process.env.UPSTASH_REDIS_REST_URL = 'https://mock-redis.invalid';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'fake-only';
  t.after(() => {
    for (const key of ['UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN']) {
      if (prior[key] === undefined) delete process.env[key];
      else process.env[key] = prior[key];
    }
  });
  const records = new Map(), providerCalls = [], resolutions = [], reservations = [];
  t.mock.method(global, 'fetch', async (url, init) => {
    assert.equal(url, 'https://mock-redis.invalid');
    const [cmd, key, value, option] = JSON.parse(init.body);
    if (cmd === 'GET') return Response.json({ result: records.get(key) ?? null });
    assert.equal(cmd, 'SET');
    if (option === 'NX' && records.has(key)) return Response.json({ result: null });
    records.set(key, JSON.parse(value));
    return Response.json({ result: 'OK' });
  });
  const workspaceId = await createWorkspace(alice);
  const bobWorkspace = await createWorkspace(bob);
  assert.equal(await bindVerifiedThreadsAccount(alice, workspaceId, ids.platformUserId), true);
  const token = await issueMcpSession(alice.userId), bobToken = await issueMcpSession(bob.userId);
  const req = tok => new Request('https://mcp.invalid/api/mcp', { method: 'POST', headers: tok ? { authorization: 'Bearer ' + tok } : {} });
  const args = { workspaceId, accountId: ids.platformUserId, fromDate, toDate };
  const mkRow = (overrides = {}) => ({
    publishedAt: '2026-12-01T10:00:00Z',
    content: 'private post body',
    platformAnalytics: [{ accountId: '111111111111111111111111', platform: 'threads', analytics: { views: 9999 } },
      { platform: 'threads', accountId: ids.accountId, status: 'published', platformPostId: '12345',
        syncStatus: 'synced', analytics: { views: 100, likes: 0, comments: 2, shares: 3, lastUpdated: '2026-12-05T10:00:00Z' }, ...overrides }],
  });
  const provider = createZernioThreadsProvider({
    enabled: true, apiKey: 'fake-provider-key',
    reserveRequest: op => { reservations.push(op); return !config.denyBudget; },
    fetch: async (url) => {
      providerCalls.push(url.pathname);
      if (url.pathname.endsWith('/accounts')) return Response.json({ hasAnalyticsAccess: true, accounts: [{
        _id: ids.accountId, profileId: { _id: ids.profileId }, platform: 'threads', username: 'test_author',
        platformUserId: ids.platformUserId, isActive: true, scopeAreas: ['read'],
      }] });
      if (url.pathname.endsWith('/analytics')) {
        if (config.revoke) records.delete('ohv:mcp:threads:' + ids.platformUserId);
        if (config.revokeSession) records.delete('ohv:mcp:session:' + createHash('sha256').update(token).digest('hex'));
        const rows = config.rows ? config.rows(mkRow) : [mkRow()];
        const total = config.total ?? rows.length;
        return Response.json({ hasAnalyticsAccess: true, posts: rows,
          pagination: { page: 1, limit: 25, total, pages: Math.ceil(total / 25) } });
      }
      assert.fail('Unexpected provider request');
    },
  });
  const deps = {
    resolveProviderBinding: async (principal, ws, account) => {
      resolutions.push([principal.userId, ws, account]);
      return config.binding === undefined ? ids : config.binding;
    },
    provider, now: () => now,
  };
  return { req, token, bobToken, args, bobWorkspace, deps, providerCalls, resolutions, reservations };
}

test('authorized synthetic report connects authentication, Zernio and analytics without double counting', async t => {
  const s = await setup(t);
  const r = await readOwnedThreadsAnalytics(s.req(s.token), s.args, s.deps);
  assert.equal(r.ok, true);
  assert.equal(r.report.observation.scope.accountRef, ids.platformUserId);
  const m = r.report.periods.current.metrics;
  assert.equal(m.views.total, 100);
  assert.equal(m.likes.total, 0);
  assert.equal(m.replies.total, 2);
  assert.equal(m.shares.total, 3);
  assert.equal(m.reposts.total, null);
  assert.equal(m.interactions.total, null);
  assert.equal(m.engagementRate.total, null);
  assert.equal(r.report.periods.current.window.listingComplete, null);
  assert.equal(r.report.comparison.status, 'not_requested');
  assert.equal(r.report.rankings.formats.status, 'not_requested');
  assert.equal(r.report.rankings.topics.status, 'not_requested');
  assert.equal(r.unknownFreshnessPosts, 0);
  assert.equal(r.report.periods.current.observationAgeHours.median, 96);
  assert.equal(s.providerCalls.length, 2);
  assert.equal(s.reservations.length, 2);
  const output = JSON.stringify(r);
  for (const sensitive of [ids.profileId, ids.accountId, 'private post body', '9999', 'fake-provider-key']) assert.ok(!output.includes(sensitive));
});
test('foreign users, unverified identities, extra provider IDs and invalid dates cannot reach provider selection or budget', async t => {
  const s = await setup(t);
  for (const [req, args, code] of [
    [s.req(null), s.args, 'unauthorized'],
    [s.req('A'.repeat(43)), s.args, 'unauthorized'],
    [s.req(s.bobToken), s.args, 'account_unavailable'],
    [s.req(s.token), { ...s.args, workspaceId: s.bobWorkspace }, 'account_unavailable'],
    [s.req(s.token), { ...s.args, zernioAccountId: ids.accountId }, 'invalid_input'],
    [s.req(s.token), { ...s.args, fromDate: '2026-02-31' }, 'invalid_input'],
    [s.req(s.token), { ...s.args, toDate: '2026-12-07' }, 'invalid_input'],
  ]) assert.deepEqual(await readOwnedThreadsAnalytics(req, args, s.deps), { ok: false, code });
  assert.equal(s.resolutions.length, 0);
  assert.equal(s.reservations.length, 0);
  assert.equal(s.providerCalls.length, 0);
});
test('wrong native/provider mapping is denied before network', async t => {
  const s = await setup(t, { binding: { ...ids, platformUserId: '42' } });
  assert.deepEqual(await readOwnedThreadsAnalytics(s.req(s.token), s.args, s.deps), { ok: false, code: 'account_unavailable' });
  assert.equal(s.providerCalls.length, 0);
});
test('quota denial prevents upstream HTTP calls', async t => {
  const s = await setup(t, { denyBudget: true });
  assert.deepEqual(await readOwnedThreadsAnalytics(s.req(s.token), s.args, s.deps), { ok: false, code: 'budget_denied' });
  assert.equal(s.providerCalls.length, 0);
  assert.equal(s.reservations.length, 1);
});
test('revocation during provider read blocks returning data', async t => {
  const s = await setup(t, { revoke: true });
  assert.deepEqual(await readOwnedThreadsAnalytics(s.req(s.token), s.args, s.deps), { ok: false, code: 'account_unavailable' });
  assert.equal(s.providerCalls.length, 2);
});
test('unsynced observations stay unknown; truncated lists do not claim completeness', async t => {
  const s = await setup(t, { rows: mk => Array.from({ length: 25 }, (_, i) =>
    mk({ platformPostId: String(i + 1), syncStatus: 'pending', analytics: { views: 999 } })), total: 26 });
  const r = await readOwnedThreadsAnalytics(s.req(s.token), s.args, s.deps);
  assert.equal(r.ok, true);
  assert.equal(r.report.periods.current.window.listingComplete, false);
  assert.equal(r.report.periods.current.metrics.views.total, null);
  assert.equal(r.report.periods.current.metrics.views.unknown, 0);
  assert.equal(r.listedPosts, 25);
  assert.equal(r.unmeasuredPosts, 25);
  assert.equal(r.unknownFreshnessPosts, 25);
  assert.equal(s.providerCalls.length, 2);
});
test('impossible provider timestamp fails closed', async t => {
  const s = await setup(t, { rows: mk => [mk({ analytics: { views: 1, lastUpdated: '2026-12-07T10:00:00Z' } })] });
  assert.deepEqual(await readOwnedThreadsAnalytics(s.req(s.token), s.args, s.deps), { ok: false, code: 'provider_unavailable' });
});

test('session revoked during provider read blocks returning data', async t => {
  const s = await setup(t, { revokeSession: true });
  assert.deepEqual(await readOwnedThreadsAnalytics(s.req(s.token), s.args, s.deps), { ok: false, code: 'unauthorized' });
  assert.equal(s.providerCalls.length, 2);
});

test('synced metrics with no provider observation time must not yield a mature measurement', async t => {
  const s = await setup(t, { rows: mk => [mk({ analytics: { views: 100, likes: 0, comments: 2, shares: 3 } })] });
  const result = await readOwnedThreadsAnalytics(s.req(s.token), s.args, s.deps);
  assert.equal(result.ok, true);
  assert.equal(result.listedPosts, 1);
  assert.equal(result.unknownFreshnessPosts, 1);
  assert.equal(result.unmeasuredPosts, 1);
  assert.equal(result.report.periods.current.metrics.views.total, null);
  assert.equal(result.report.periods.current.observationAgeHours.median, null);
});
