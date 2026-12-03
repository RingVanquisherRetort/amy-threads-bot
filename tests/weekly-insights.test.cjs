const test = require('node:test');
const assert = require('node:assert/strict');
const { fetchInsights } = require('../.test-build/weekly-insights');

test('partial observations distinguish a measured zero from unavailable counts', async t => {
  t.mock.method(global, 'fetch', async (url, options) => {
    assert.equal(url.searchParams.has('access_token'), false);
    assert.equal(options.headers.Authorization, 'Bearer fixture');
    return Response.json({ data: [null, { name: 'views', values: [{ value: 0 }] },
      { name: 'likes', values: [{ value: 4 }] }, { name: 'shares', values: [{ value: -1 }] }] });
  });
  process.env.THREADS_ACCESS_TOKEN = 'fixture';
  assert.deepEqual(await fetchInsights('123'), { views: 0, likes: 4, replies: null, reposts: null, shares: null });
});

test('missing token, HTTP errors, malformed payloads and transport failures yield no observations', async t => {
  delete process.env.THREADS_ACCESS_TOKEN;
  const unavailable = { views: null, likes: null, replies: null, reposts: null, shares: null };
  const mock = t.mock.method(global, 'fetch', () => new Response(null, {status: 429}));
  assert.deepEqual(await fetchInsights('123'), unavailable);
  assert.equal(mock.mock.callCount(), 0);
  process.env.THREADS_ACCESS_TOKEN = 'fixture';
  assert.deepEqual(await fetchInsights('123'), unavailable);
  mock.mock.mockImplementation(() => new Response('invalid'));
  assert.deepEqual(await fetchInsights('123'), unavailable);
  mock.mock.mockImplementation(() => { throw new Error('offline'); });
  assert.deepEqual(await fetchInsights('123'), unavailable);
});
