const assert = require('node:assert/strict');
const fs = require('node:fs');
const { test } = require('node:test');
const ts = require('typescript');

// Load the two small modules with the repo's TS compiler. No service credentials or requests.
function load(file, dependencies = {}) {
  const { outputText } = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  });
  const result = { exports: {} };
  const requireStub = name => {
    assert.ok(Object.hasOwn(dependencies, name), `Unexpected import: ${name}`);
    return dependencies[name];
  };
  new Function('require', 'module', 'exports', outputText)(requireStub, result, result.exports);
  return result.exports;
}
const logic = load('lib/early-threads.ts');
const { detectEarlyThreads, runEarlyThreads } = logic;
const minute = 60_000;
const now = Date.parse('2026-12-02T18:00:00Z');
const post = (id, fields = {}) => ({
  id, url: `https://www.threads.com/@author/post/${id}`, text: 'Работа курьером: как изменилась доставка?',
  createdAt: new Date(now - 12 * minute).toISOString(), replyCount: 1,
  author: { username: 'author' }, ...fields,
});

test('detects measured growth rather than flat counters; ranks it above initial signals', () => {
  const baseline = detectEarlyThreads([post('growth'), post('flat', { replyCount: 3 })], {}, now, 'amy');
  assert.equal(baseline.candidates.length, 0);
  const later = now + 8 * minute;
  const { candidates } = detectEarlyThreads([
    post('burst', { replyCount: 4 }),
    post('growth', { replyCount: 5 }),
    post('flat', { replyCount: 3 }),
  ], baseline.state, later, 'amy');
  assert.deepEqual(candidates.map(x => x.id), ['growth', 'burst']);
  assert.deepEqual(candidates[0].growth, { replies: 4, minutes: 8 });
  assert.equal(candidates[1].growth, null);
});

test('rejects own posts, ads, irrelevant content, missing metrics, stale posts and unsafe links', () => {
  const { candidates, state } = detectEarlyThreads([
    post('own', { author: { username: '@AMY' }, replyCount: 8 }),
    post('ad', { text: 'Ищем курьеров', replyCount: 8 }),
    post('irrelevant', { text: 'Новости бокса', replyCount: 8 }),
    post('missing', { replyCount: undefined }),
    post('deceptive', { url: 'https://threads.com.attacker.test/@author/post/a', replyCount: 8 }),
    post('stale', { createdAt: new Date(now - 61 * minute).toISOString(), replyCount: 8 }),
    post('future', { createdAt: new Date(now + minute).toISOString(), replyCount: 8 }),
  ], {}, now, 'amy');
  assert.deepEqual(candidates, []);
  assert.equal(Object.keys(state).length, 0);
});

test('preserves the baseline for short intervals, resets after counter decreases', () => {
  const baseline = detectEarlyThreads([post('x', { replyCount: 2 })], {}, now, 'amy');
  const short = detectEarlyThreads([post('x', { replyCount: 5 })], baseline.state, now + 2 * minute, 'amy');
  assert.equal(short.candidates.length, 0);
  assert.equal(short.state.x.sample.at, now);
  const reset = detectEarlyThreads([post('x', { replyCount: 1 })], short.state, now + 5 * minute, 'amy');
  assert.equal(reset.candidates.length, 0);
  assert.equal(reset.state.x.sample.replies, 1);
});

test('sends at most two alerts per run and does not send duplicates on the next run', async () => {
  let state;
  const alerts = [];
  const deps = {
    search: async () => [post('a', { replyCount: 8 }), post('b', { replyCount: 7 }), post('c', { replyCount: 6 })],
    readState: async () => state, writeState: async value => { state = value; }, now: () => now,
    draft: async () => 'Вот что упускают в споре о доставке.',
    alert: async p => { alerts.push(p.id); },
  };
  assert.equal((await runEarlyThreads(deps, 'amy')).sent, 2);
  assert.equal((await runEarlyThreads(deps, 'amy')).sent, 1);
  assert.equal((await runEarlyThreads(deps, 'amy')).sent, 0);
  assert.deepEqual(alerts, ['a', 'b', 'c']);
});

test('retries an unsuccessful Telegram alert and skips an unsuitable editorial draft', async () => {
  let state;
  let fail = true;
  const deps = {
    search: async () => [post('a', { replyCount: 8 }), post('b', { replyCount: 7 })],
    readState: async () => state, writeState: async value => { state = value; }, now: () => now,
    draft: async p => p.id === 'a' ? 'Ответ' : null,
    alert: async () => { if (fail) throw new Error('test delivery failed'); },
  };
  await assert.rejects(runEarlyThreads(deps, 'amy'), /delivery failed/);
  fail = false;
  assert.deepEqual(await runEarlyThreads(deps, 'amy'), { fetched: 2, candidates: 2, sent: 1, skipped: 1 });
  assert.equal((await runEarlyThreads(deps, 'amy')).sent, 0);
});

test('cron entry point gates usage and builds safe Telegram cards with a manual-only link', async () => {
  const keys = ['CRON_SECRET', 'THREADS_EARLY_MONITOR_ENABLED', 'THREADS_USERNAME'];
  const original = Object.fromEntries(keys.map(k => [k, process.env[k]]));
  let searchCalls = 0;
  let lock = true;
  let state = null;
  const alerts = [];
  const route = load('app/api/cron/early-threads/route.ts', {
    'next/server': { NextResponse: Response },
    '@/lib/early-threads': { ...logic, runEarlyThreads: (deps, own) => runEarlyThreads({ ...deps, now: () => now }, own) },
    '@/lib/apify-threads': { searchEarlyThreadsPosts: async () => {
      searchCalls++;
      return [post('a', { replyCount: 8, text: 'Курьер <b>текст</b> & вопрос' })];
    } },
    '@/lib/outreach-generator': { generateOutreachReply: async () =>
      ({ recommendation: 'reply', comment: '<i>черновик</i>' }) },
    '@/lib/redis': { acquireLock: async () => lock, get: async () => state, setWithTtl: async (_, s) => { state = s; } },
    '@/lib/telegram': { sendTelegram: async (...args) => { alerts.push(args); } },
  });
  try {
    process.env.CRON_SECRET = 'fixture';
    process.env.THREADS_USERNAME = 'amy';
    process.env.THREADS_EARLY_MONITOR_ENABLED = '0';
    const req = new Request('https://example.test/api/cron/early-threads', { headers: { authorization: 'Bearer fixture' } });
    assert.equal((await route.GET(new Request(req.url))).status, 401);
    assert.deepEqual(await (await route.GET(req)).json(), { ok: true, disabled: true });
    assert.equal(searchCalls, 0);
    process.env.THREADS_EARLY_MONITOR_ENABLED = '1';
    lock = false;
    assert.deepEqual(await (await route.GET(req)).json(), { ok: true, busy: true });
    assert.equal(searchCalls, 0);
    lock = true;
    assert.equal((await (await route.GET(req)).json()).sent, 1);
    assert.match(alerts[0][0], /&lt;b&gt;текст&lt;\/b&gt; &amp; вопрос/);
    assert.match(alerts[0][0], /&lt;i&gt;черновик&lt;\/i&gt;/);
    assert.deepEqual(alerts[0][1].inlineKeyboard, [[{
      text: 'Открыть и ответить вручную', url: 'https://www.threads.com/@author/post/a',
    }]]);
    assert.equal((await (await route.GET(req)).json()).sent, 0);
    assert.equal(alerts.length, 1);
  } finally {
    for (const k of keys) {
      if (original[k] === undefined) delete process.env[k]; else process.env[k] = original[k];
    }
  }
});

test('Apify adapter keeps absent counters distinct from a measured zero in the new mode', async () => {
  const { searchEarlyThreadsPosts, searchThreadsPosts } = load('lib/apify-threads.ts');
  const originalFetch = global.fetch;
  const originalToken = process.env.APIFY_API_TOKEN;
  const bodies = [];
  process.env.APIFY_API_TOKEN = 'fixture';
  global.fetch = async (_, options) => {
    bodies.push(JSON.parse(options.body));
    return Response.json([
      { ...post('missing'), replyCount: null },
      { ...post('zero'), replyCount: '0' },
      { ...post('string'), replyCount: '7' },
    ]);
  };
  try {
    assert.deepEqual((await searchEarlyThreadsPosts()).map(x => x.replyCount), [undefined, 0, 7]);
    assert.deepEqual((await searchThreadsPosts()).map(x => x.replyCount), [0, 0, 7]);
    assert.equal(bodies[0].searchSort, 'recent');
    assert.equal(bodies[0].maxItems, 40);
    assert.ok(bodies[0].searchQueries.includes('Ставрополь'));
    assert.equal(bodies[1].maxItems, 80);
  } finally {
    global.fetch = originalFetch;
    if (originalToken === undefined) delete process.env.APIFY_API_TOKEN;
    else process.env.APIFY_API_TOKEN = originalToken;
  }
});
