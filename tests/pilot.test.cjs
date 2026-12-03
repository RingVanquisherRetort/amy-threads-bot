const test = require('node:test');
const assert = require('node:assert/strict');
const { telegramProfile, editorialPath } = require('../.test-build/profiles');
const { pilotCommand, pilotReply } = require('../.test-build/pilot');
const { analyticsLines, legacyAnalytics } = require('../.test-build/zernio');
const { radarCandidates } = require('../.test-build/radar-candidates');
const { loadTemplate } = require('../.test-build/load-template');

test('legacy routing and private pilot routing', () => {
  assert.equal(telegramProfile(-15, 2, '-15', '3'), 'zumer');
  assert.equal(telegramProfile(3, 3, '-15', '3'), 'ivan');
  for (const [chat, actor, old, pilot] of [[3, 2, '-15', '3'], [-3, -3, '1', '-3'], [2, 2, '2', '2'], [4, 4, '1', '3']])
    assert.equal(telegramProfile(chat, actor, old, pilot), null);
});

test('editorial bundles have distinct paths, substitutions and cache entries', async t => {
  process.env.GITHUB_TOKEN = 'fixture';
  const paths = [];
  t.mock.method(global, 'fetch', async url => {
    paths.push(decodeURIComponent(url));
    return Response.json({ content: Buffer.from('{{BRAND_NAME}}').toString('base64') });
  });
  assert.equal(await loadTemplate('brand-voice.md'), 'ЗУМЕР');
  assert.equal(await loadTemplate('brand-voice.md', 'ivan'), 'Голова Ивана');
  assert.match(paths[1], /profiles\/ivan\/editorial\/v1\/brand-voice.md/);
  assert.throws(() => editorialPath('ivan', '../prompts/brand-voice.md'));
});

test('approval binds to revision, amendment revokes approval, cancellation is terminal', () => {
  const created = pilotCommand({ version: 0, drafts: [] }, '/draft Один', 12).next;
  assert.equal(pilotCommand(created, '/draft Один', 12).next, undefined);
  const approved = pilotCommand(created, '/approve 12 1', 13).next;
  assert.equal(approved.drafts[0].status, 'approved');
  assert.equal(pilotCommand(approved, '/edit 12 1 Два', 14).next, undefined);
  const edited = pilotCommand(approved, '/edit 12 2 Два', 15).next;
  assert.equal(edited.drafts[0].status, 'draft');
  const cancelled = pilotCommand(edited, '/cancel 12 3', 16).next;
  assert.equal(pilotCommand(cancelled, '/approve 12 4', 17).next, undefined);
  assert.equal(pilotCommand(created, '/publish-test', 19).next, undefined);
});

test('concurrent deliveries preserve both drafts in the private queue', async t => {
  process.env.UPSTASH_REDIS_REST_URL = 'https://redis.invalid';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'fixture';
  let queue;
  t.mock.method(global, 'fetch', async (url, opts) => {
    const [cmd, ...args] = JSON.parse(opts.body);
    assert.equal(url, 'https://redis.invalid');
    if (cmd === 'GET') {
      assert.equal(args[0], 'ohv:v1:ivan:queue');
      return Response.json({ result: queue ?? null });
    }
    assert.equal(cmd, 'EVAL');
    assert.equal(args[2], 'ohv:v1:ivan:queue');
    if ((queue?.version ?? 0) !== args[3]) return Response.json({ result: 0 });
    queue = JSON.parse(args[4]);
    return Response.json({ result: 1 });
  });
  await Promise.all([pilotReply('/draft Один', 11), pilotReply('/draft Два', 12)]);
  assert.deepEqual(queue.drafts.map(d => d.id).sort(), [11, 12]);
});

test('analytics scopes platform and account and preserves unknown metrics', async t => {
  t.mock.method(global, 'fetch', () => assert.fail('Unexpected provider request'));
  delete process.env.OHV_ANALYTICS_ENABLED;
  assert.match(await legacyAnalytics(), /выключен/);
  const entry = { platform: 'threads', accountId: 'owner', platformPostId: '100', syncStatus: 'synced', analytics: { views: 0 } };
  const lines = analyticsLines([{ platformAnalytics: [entry, { ...entry, accountId: 'another' }, { ...entry, platform: 'instagram' }] }], 'owner');
  assert.equal(lines.length, 1);
  assert.match(lines[0], /просмотры 0, лайки —/);
});

test('radar rejects stale, duplicate, future and unlisted posts', () => {
  const now = Date.now();
  const post = { id: '1', text: 'пример', url: 'https://threads.net/@ivan/post/x', createdAt: new Date(now).toISOString(), author: {username:'ivan'} };
  const rows = radarCandidates([post, post, { ...post, id:'2', createdAt: new Date(now-1_200_000).toISOString() },
    {...post,id:'3',createdAt:new Date(now+1).toISOString()}, {...post,id:'4',author:{username:'other'}}], ['@Ivan'], 'own', now);
  assert.deepEqual(rows.map(row => row.id), ['1']);
});
