const test = require('node:test');
const assert = require('node:assert/strict');
const { createZernioThreadsProvider, ZernioThreadsError } =
  require('../.test-build/mcp/lib/providers/zernio-threads.js');

const binding = { profileId: '0123456789abcdef01234567', accountId: 'fedcba9876543210fedcba98' };
const analyticsBinding = { ...binding, platformUserId: '12345678901234567' };
const foreign = '111111111111111111111111';
const intent = 'abc123'.repeat(8);
const from = '2026-11-07', to = '2026-12-06';
function json(data, status = 200) { return Response.json(data, { status }); }
function account(overrides = {}, analytics = true) {
  return { hasAnalyticsAccess: analytics, accounts: [{
    _id: binding.accountId, profileId: { _id: binding.profileId },
    platform: 'threads', username: 'test_author', platformUserId: '12345678901234567', isActive: true,
    scopeAreas: ['analytics', 'comments_read', 'messaging_read'],
    ...overrides,
  }] };
}
function entry(overrides = {}) {
  return { platform: 'threads', accountId: binding.accountId, status: 'published',
    platformPostId: '1234567890987654321', syncStatus: 'synced',
    analytics: { views: 120, likes: 0, comments: null, shares: 4, lastUpdated: '2026-12-06T09:00:00Z' },
    ...overrides };
}
function row(entries = [entry()]) {
  return { publishedAt: '2026-12-01T10:00:00Z', content: 'must not leak',
    analytics: { views: 9999 }, postId: 'provider-wide-id', platformAnalytics: entries };
}
function page(posts = [row()], total = posts.length) {
  return { hasAnalyticsAccess: true, posts, pagination: { page: 1, limit: 25, total, pages: Math.ceil(total / 25) },
    overview: { views: 9999 }, accounts: [{ secret: 'private' }] };
}
function fixture(replies = [], options = {}) {
  const calls = [], reservations = [];
  const provider = createZernioThreadsProvider({
    enabled: true, apiKey: 'fake-key-only', callbackUrl: 'https://example.test/ohv/callback',
    reserveRequest: request => (reservations.push(request), true),
    fetch: async (url, init) => {
      calls.push({ url: new URL(url), init });
      const response = replies.shift();
      if (typeof response === 'function') return response(url, init);
      if (!response) assert.fail('Unexpected provider request');
      return response;
    },
    ...options,
  });
  return { provider, calls, reservations };
}
function error(code) {
  return e => e instanceof ZernioThreadsError && e.code === code && e.message === code;
}

test('disabled and missing quota gate cannot make any external calls', async () => {
  for (const options of [{ enabled: false }, { apiKey: '' }, { reserveRequest: undefined }]) {
    const { provider, calls, reservations } = fixture([], options);
    await assert.rejects(provider.verifyAccount(binding), error('disabled'));
    assert.equal(calls.length, 0);
    assert.equal(reservations.length, 0);
  }
});
test('rejects invalid scope and dates before reserving budget', async () => {
  const { provider, calls, reservations } = fixture();
  for (const bad of [{ ...binding, profileId: 'all' }, { ...binding, accountId: 'x&platform=all' }])
    await assert.rejects(provider.verifyAccount(bad), error('invalid_input'));
  await assert.rejects(provider.readAnalytics(binding, from, to), error('invalid_input'));
  for (const dates of [['2026-11-06', to], ['2026-02-30', to], [to, from], ['2026-12-1', to]])
    await assert.rejects(provider.readAnalytics(analyticsBinding, ...dates), error('invalid_input'));
  assert.equal(calls.length, 0);
  assert.equal(reservations.length, 0);
});
test('owner quota denial and failure stop before fetch', async () => {
  for (const reserveRequest of [() => false, () => { throw Error('private quota error'); }]) {
    const { provider, calls } = fixture([], { reserveRequest });
    await assert.rejects(provider.verifyAccount(binding), error('budget_denied'));
    assert.equal(calls.length, 0);
  }
});
test('OAuth link uses trusted callback, one intent and read-only hosted welcome', async () => {
  const { provider, calls, reservations } = fixture([json({ authUrl: 'https://zernio.com/connect/welcome?ticket=opaque', state: 'not-returned' })]);
  assert.equal(await provider.getConnectUrl({ profileId: binding.profileId, intent }),
    'https://zernio.com/connect/welcome?ticket=opaque');
  const { url, init } = calls[0];
  assert.equal(url.origin, 'https://zernio.com');
  assert.equal(url.pathname, '/api/v1/connect/threads');
  assert.equal(url.searchParams.get('profileId'), binding.profileId);
  assert.equal(url.searchParams.get('scopes'), 'read');
  assert.equal(url.searchParams.get('welcome'), 'true');
  assert.equal(url.searchParams.get('redirect_url'), 'https://example.test/ohv/callback?ohv_intent=' + intent);
  assert.equal(init.redirect, 'error');
  assert.equal(init.cache, 'no-store');
  assert.equal(init.headers.Authorization, 'Bearer fake-key-only');
  assert.equal(init.method, 'GET');
  assert.ok(init.signal instanceof AbortSignal);
  assert.deepEqual(reservations, [{ operation: 'connect_url', profileId: binding.profileId }]);
});
test('rejects untrusted redirect destinations, callback query and invalid intent', async () => {
  for (const authUrl of ['https://evil.test/connect/welcome?ticket=opaque',
    'https://zernio.com.evil.test/connect/welcome?ticket=opaque', 'https://evil.test@zernio.com/connect/welcome?ticket=opaque',
    'https://zernio.com/other?ticket=opaque', 'https://zernio.com/connect/welcome',
    'http://zernio.com/connect/welcome?ticket=opaque']) {
    const { provider, calls } = fixture([json({ authUrl })]);
    await assert.rejects(provider.getConnectUrl({ profileId: binding.profileId, intent }), error('provider_schema'));
    assert.equal(calls.length, 1);
  }
  for (const callbackUrl of ['http://example.test/callback', 'https://example.test/callback?x=1']) {
    const { provider, calls } = fixture([], { callbackUrl });
    await assert.rejects(provider.getConnectUrl({ profileId: binding.profileId, intent }), error('invalid_input'));
    assert.equal(calls.length, 0);
  }
  const { provider, calls } = fixture();
  await assert.rejects(provider.getConnectUrl({ profileId: binding.profileId, intent: 'short' }), error('invalid_input'));
  assert.equal(calls.length, 0);
});
test('matches account, profile and platform; only whitelisted account fields escape', async () => {
  const { provider, calls } = fixture([json(account({ accessToken: 'do-not-return' }))]);
  assert.deepEqual(await provider.verifyAccount(binding), { ...binding, username: 'test_author', platformUserId: '12345678901234567', analyticsAccess: true });
  assert.equal(calls.length, 1);
  const { url } = calls[0];
  assert.equal(url.pathname, '/api/v1/accounts');
  assert.equal(url.searchParams.get('profileId'), binding.profileId);
  assert.equal(url.searchParams.get('platform'), 'threads');
  assert.equal(url.searchParams.get('search'), binding.accountId);
  assert.equal(url.searchParams.get('page'), '1');
  assert.equal(url.searchParams.get('limit'), '2');
});
test('rejects unmatched, duplicate, write-scoped or inactive account before analytics', async () => {
  for (const [data, code] of [
    [account({ _id: foreign }), 'scope_mismatch'],
    [account({ profileId: { _id: foreign } }), 'scope_mismatch'],
    [account({ platform: 'instagram' }), 'scope_mismatch'],
    [account({ isActive: false }), 'not_connected'],
    [account({ needsReconnection: true }), 'not_connected'],
    [account({ enabled: false }), 'not_connected'],
    [account({ scopeAreas: ['posting', 'analytics'] }), 'scope_mismatch'],
    [account({ scopeAreas: ['analytics'] }), 'scope_mismatch'],
    [account({ scopeAreas: null }), 'scope_mismatch'],
    [account({ platformUserId: 'bad' }), 'provider_schema'],
    [account({ platformUserId: '1234' }), 'scope_mismatch'],
    [account({}, false), 'analytics_unavailable'],
    [{ ...account(), accounts: [] }, 'not_connected'],
    [{ ...account(), accounts: [...account().accounts, ...account().accounts] }, 'scope_mismatch'],
  ]) {
    const { provider, calls } = fixture([json(data)]);
    await assert.rejects(provider.readAnalytics(analyticsBinding, from, to), error(code));
    assert.equal(calls.length, 1);
  }
});
test('analytics scopes each row, never leaks other accounts or aggregate numbers, preserves 0/null', async () => {
  const mixed = row([entry({ accountId: foreign, analytics: { views: 7777 } }), entry()]);
  const pending = row([entry({ platformPostId: '2', syncStatus: 'pending', analytics: { views: 999 } })]);
  const unknown = row([entry({ platformPostId: '3', syncStatus: 'unavailable', analytics: null })]);
  const { provider, calls, reservations } = fixture([json(account({ scopeAreas: ['read'] })), json(page([mixed, pending, unknown]))]);
  const result = await provider.readAnalytics(analyticsBinding, from, to);
  assert.deepEqual(result, { fromDate: from, toDate: to, pageSize: 25, hasMore: false, posts: [
    { postId: '1234567890987654321', publishedAt: '2026-12-01T10:00:00.000Z',
      lastUpdated: '2026-12-06T09:00:00.000Z', syncStatus: 'synced', views: 120, likes: 0, comments: null, shares: 4 },
    { postId: '2', publishedAt: '2026-12-01T10:00:00.000Z', lastUpdated: null, syncStatus: 'pending', views: null, likes: null, comments: null, shares: null },
    { postId: '3', publishedAt: '2026-12-01T10:00:00.000Z', lastUpdated: null, syncStatus: 'unavailable', views: null, likes: null, comments: null, shares: null },
  ] });
  assert.equal(calls.length, 2);
  assert.equal(calls[1].url.pathname, '/api/v1/analytics');
  for (const [key, value] of Object.entries({ ...binding, platform: 'threads', fromDate: from, toDate: to, limit: '25', page: '1', view: 'full' }))
    assert.equal(calls[1].url.searchParams.get(key), value);
  assert.deepEqual(reservations, [{ ...binding, operation: 'verify_account' }, { ...binding, operation: 'read_analytics' }]);
});
test('refuses leaked or malformed rows, duplicates, out-of-range timestamps and lost access', async () => {
  for (const [data, code] of [
    [page([row([entry({ accountId: foreign })])]), 'scope_mismatch'],
    [page([row([entry({ platform: 'instagram' })])]), 'scope_mismatch'],
    [page([row([entry(), entry()])]), 'scope_mismatch'],
    [page([row(), row()]), 'provider_schema'],
    [page([row([entry({ analytics: { views: -1 } })])]), 'provider_schema'],
    [page([row([entry({ analytics: { likes: '2' } })])]), 'provider_schema'],
    [page([{ ...row(), publishedAt: '2026-11-06T23:59:59Z' }]), 'scope_mismatch'],
    [page([row([entry({ platformPostId: null })])]), 'provider_schema'],
    [{ ...page(), pagination: {} }, 'provider_schema'],
    [{ ...page(), hasAnalyticsAccess: false }, 'analytics_unavailable'],
  ]) {
    const { provider, calls } = fixture([json(account()), json(data)]);
    await assert.rejects(provider.readAnalytics(analyticsBinding, from, to), error(code));
    assert.equal(calls.length, 2);
  }
});
test('one page maximum, explicit truncation, legitimate empty result', async () => {
  const rows = Array.from({ length: 25 }, (_, i) => row([entry({ platformPostId: String(i + 1) })]));
  const { provider, calls } = fixture([json(account()), json(page(rows, 26))]);
  const result = await provider.readAnalytics(analyticsBinding, from, to);
  assert.equal(result.posts.length, 25);
  assert.equal(result.hasMore, true);
  assert.equal(calls.length, 2);
  const empty = fixture([json(account()), json(page([]))]);
  assert.deepEqual(await empty.provider.readAnalytics(analyticsBinding, from, to),
    { fromDate: from, toDate: to, posts: [], pageSize: 25, hasMore: false });
});
test('quota is reserved for each GET, second denial stops analytics', async () => {
  let n = 0;
  const { provider, calls } = fixture([json(account())], { reserveRequest: () => ++n === 1 });
  await assert.rejects(provider.readAnalytics(analyticsBinding, from, to), error('budget_denied'));
  assert.equal(n, 2);
  assert.equal(calls.length, 1);
});
test('provider failures are sanitized and never retried', async () => {
  for (const [status, code] of [[429, 'rate_limited'], [403, 'provider_auth'], [401, 'provider_auth'],
    [402, 'analytics_unavailable'], [404, 'not_connected'], [409, 'not_connected'],
    [503, 'provider_unavailable'], [302, 'provider_unavailable']]) {
    const { provider, calls } = fixture([json({ error: 'secret-key, private-account, raw-provider-message' }, status)]);
    await assert.rejects(provider.verifyAccount(binding), error(code));
    assert.equal(calls.length, 1);
  }
  const network = fixture([() => { throw new Error('private token'); }]);
  await assert.rejects(network.provider.verifyAccount(binding), error('provider_unavailable'));
  assert.equal(network.calls.length, 1);
  const malformed = fixture([new Response('not json')]);
  await assert.rejects(malformed.provider.verifyAccount(binding), error('provider_schema'));
  const oversized = fixture([new Response('a'.repeat(2 * 1024 * 1024 + 1))]);
  await assert.rejects(oversized.provider.verifyAccount(binding), error('provider_schema'));
});
test('in-flight scope cannot be swapped via caller object mutation', async () => {
  const mutable = { ...analyticsBinding };
  const { provider, calls } = fixture([() => { mutable.accountId = foreign; return json(account()); }, json(page())]);
  const result = await provider.readAnalytics(mutable, from, to);
  assert.equal(result.posts.length, 1);
  assert.equal(calls[1].url.searchParams.get('accountId'), binding.accountId);
});
test('expired transport deadline is reported without retry', async t => {
  t.mock.method(AbortSignal, 'timeout', () => AbortSignal.abort());
  const { provider, calls } = fixture([(_url, init) => {
    assert.equal(init.signal.aborted, true);
    throw new Error('private request details');
  }]);
  await assert.rejects(provider.verifyAccount(binding), error('timeout'));
  assert.equal(calls.length, 1);
});
