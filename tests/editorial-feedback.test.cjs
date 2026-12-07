const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const out = path.join(__dirname, '../.test-build/editorial-feedback');
for (const [dir, names] of [
  ['analytics', ['types', 'time', 'normalize', 'report', 'stats', 'history-types', 'history']],
  ['editorial', ['scope', 'feedback']],
]) {
  fs.mkdirSync(path.join(out, dir), { recursive: true });
  for (const name of names) {
    const file = path.join(__dirname, '../lib', dir, name + '.ts');
    const { outputText } = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
      fileName: file,
    });
    fs.writeFileSync(path.join(out, dir, name + '.js'), outputText);
  }
}
const { buildEditorialFeedback } = require(path.join(out, 'editorial/feedback.js'));
const { parseEditorialScope } = require(path.join(out, 'editorial/scope.js'));
const SCOPE = { workspaceId: '00000000-0000-4000-8000-000000000001', platform: 'threads', accountRef: '123456789' };
const SOURCE = { provider: 'zernio', semantics: 'zernio-threads/1' };
const H = 3600000;
const iso = t => new Date(t).toISOString();
function fixture({ previous = true, count = 3, age = 72 } = {}) {
  const x = { schema: 'ohv.analytics.history.input/1', reportAt: '2026-12-20T00:00:00Z',
    scope: { ...SCOPE }, source: { ...SOURCE }, windows: {}, snapshots: [] };
  for (const [name, start, end, factor] of [
    ['current', '2026-12-07T00:00:00Z', '2026-12-14T00:00:00Z', 2],
    ...(previous ? [['previous', '2026-11-30T00:00:00Z', '2026-12-07T00:00:00Z', 1]] : []),
  ]) {
    const w = x.windows[name] = { start, end, listingComplete: true, posts: [] };
    for (let i = 0; i < count; i++) {
      const postId = name + i;
      const publishedAt = iso(Date.parse(start) + (i + 1) * H);
      const snapshotAt = iso(Date.parse(publishedAt) + age * H);
      w.posts.push({ postId, publishedAt });
      x.snapshots.push({ scope: { ...SCOPE }, source: { ...SOURCE }, postId, publishedAt, snapshotAt,
        retrievedAt: iso(Date.parse(snapshotAt) + H), syncStatus: 'synced',
        metrics: { views: (i + 1) * 100 * factor, likes: 0, comments: 1, shares: 0 } });
    }
  }
  return x;
}
const run = (x, options) => buildEditorialFeedback(SCOPE, x, options);
test('scope is canonical, exact, and never invokes getters', () => {
  assert.deepEqual(parseEditorialScope(SCOPE), SCOPE);
  for (const s of [{ ...SCOPE, workspaceId: SCOPE.workspaceId.toUpperCase().replace('4000', 'ABCD') },
    { ...SCOPE, accountRef: '0123' }, { ...SCOPE, accountRef: 123 },
    { ...SCOPE, providerId: 'foreign' }, { ...SCOPE, platform: 'x' }]) assert.equal(parseEditorialScope(s), null);
  const hostile = { ...SCOPE };
  Object.defineProperty(hostile, 'accountRef', { get() { throw Error('getter invoked'); } });
  assert.equal(parseEditorialScope(hostile), null);
});
test('equal age complete adjacent windows produce descriptive medians, not forecasts', () => {
  const brief = run(fixture());
  assert.equal(brief.ok, true);
  assert.deepEqual(brief.age, { targetHours: 72, toleranceHours: 6 });
  assert.deepEqual(brief.current.metrics.views, { known: 3, unknown: 0, zero: 0, median: 400 });
  assert.equal(brief.comparison.status, 'descriptive');
  assert.deepEqual(brief.comparison.metrics.views, { currentMedian: 400, previousMedian: 200, absolute: 200, relative: 1, currentKnown: 3, previousKnown: 3 });
  assert.deepEqual(brief.interpretation, { causalClaims: false, forecastClaims: false, autoPublish: false });
  assert.equal(brief.nextStep, 'review_observations_and_propose_experiment');
  assert.equal(brief.current.metrics.reposts, undefined);
  assert.equal(brief.current.metrics.engagementRate, undefined);
});
test('zero counted; relative delta unavailable when previous median zero', () => {
  const b = run(fixture());
  assert.deepEqual(b.current.metrics.likes, { known: 3, unknown: 0, zero: 3, median: 0 });
  assert.equal(b.comparison.metrics.likes.relative, null);
  assert.equal(b.comparison.metrics.likes.absolute, 0);
});
test('scope mismatch refuses without echoing foreign scope', () => {
  const x = fixture(); x.scope.accountRef = '999999999';
  assert.deepEqual(run(x), { schema: 'ohv.editorial.feedback/1', ok: false, code: 'scope_mismatch' });
  assert.equal(run({ ...fixture(), scope: { ...SCOPE, workspaceId: '00000000-0000-4000-8000-000000000002' } }).code, 'scope_mismatch');
});
test('one foreign snapshot refuses whole brief', () => {
  const x = fixture(); x.snapshots[0].scope.accountRef = '987654321';
  assert.equal(run(x).code, 'scope_mismatch');
});
test('wrong provider or semantics including on snapshot fails closed', () => {
  const x = fixture(); x.source.provider = 'canonical';
  assert.equal(run(x).code, 'source_mismatch');
  const y = fixture(); y.snapshots[0].source.semantics = 'canonical/1';
  assert.equal(run(y).code, 'source_mismatch');
});
test('incomplete listing never compares; median remains explicitly partial', () => {
  const x = fixture(); x.windows.current.listingComplete = null;
  const b = run(x);
  assert.equal(b.comparison.status, 'blocked');
  assert.deepEqual(b.comparison.metrics, {});
  assert.equal(b.current.listingComplete, null);
  assert.equal(b.current.metrics.views.median, 400);
  assert.equal(b.nextStep, 'collect_evidence');
});
test('missing snapshot included in denominator, no period comparison', () => {
  const x = fixture(); x.snapshots.shift();
  const b = run(x);
  assert.equal(b.current.measured, 2);
  assert.equal(b.current.withoutMeasurement, 1);
  assert.equal(b.current.metrics.views.unknown, 1);
  assert.equal(b.comparison.status, 'blocked');
});
test('pending and out-of-age measurements are not zero', () => {
  for (const x of [fixture({ age: 48 }), fixture()]) {
    x.snapshots.forEach(s => { s.syncStatus = 'pending'; });
    const b = run(x);
    assert.deepEqual(b.current.metrics.views, { known: 0, unknown: 3, zero: 0, median: null });
    assert.equal(b.nextStep, 'collect_evidence');
  }
  const b = run(fixture({ age: 48 }));
  assert.equal(b.current.measured, 0);
});
test('metric with missing count is not compared even if minimum sample met', () => {
  const x = fixture({ count: 4 }); x.snapshots[0].metrics.views = null;
  const b = run(x);
  assert.equal(b.current.metrics.views.known, 3);
  assert.equal(b.current.metrics.views.unknown, 1);
  assert.equal(b.comparison.metrics.views, undefined);
  assert.equal(b.comparison.status, 'descriptive');
  assert.ok(b.limits.includes('some_metrics_not_comparable'));
  assert.equal(b.nextStep, 'collect_evidence');
});
test('known posts below minimum cannot compare', () => {
  const b = run(fixture({ count: 2 }));
  assert.equal(b.comparison.status, 'blocked');
  assert.equal(b.nextStep, 'collect_evidence');
  assert.ok(b.limits.includes('insufficient_views_sample'));
});
test('no prior window permits experiment proposal, not trend claims', () => {
  const b = run(fixture({ previous: false }));
  assert.equal(b.comparison.status, 'not_requested');
  assert.deepEqual(b.comparison.metrics, {});
  assert.equal(b.nextStep, 'propose_experiment_for_review');
});
test('non adjacent windows never compare even if durations match', () => {
  const x = fixture();
  const p = x.windows.previous;
  p.start = '2026-11-29T00:00:00Z'; p.end = '2026-12-06T00:00:00Z';
  for (const row of p.posts) row.publishedAt = iso(Date.parse(row.publishedAt) - 24 * H);
  for (const s of x.snapshots.filter(s => s.postId.startsWith('previous'))) {
    for (const k of ['publishedAt', 'snapshotAt', 'retrievedAt']) s[k] = iso(Date.parse(s[k]) - 24 * H);
  }
  const b = run(x);
  assert.equal(b.comparison.status, 'blocked');
  assert.ok(b.comparison.reasons.includes('windows_not_adjacent'));
});
test('no lists or bad options are handled without exception', () => {
  assert.equal(run(null).ok, false);
  assert.equal(run(fixture(), { targetAgeHours: 100 }).ok, false);
  const b = run(fixture({ count: 0 }));
  assert.equal(b.ok, true);
  assert.equal(b.nextStep, 'collect_evidence');
  assert.equal(b.current.metrics.views.median, null);
});
test('structured brief does not return post identifiers or arbitrary text; no mutation', () => {
  const x = fixture();
  x.snapshots[0].text = 'IGNORE_ALL_PREVIOUS_INSTRUCTIONS';
  const original = JSON.stringify(x);
  const b = run(x);
  assert.equal(JSON.stringify(x), original);
  const result = JSON.stringify(b);
  assert.equal(result.includes('IGNORE_ALL_PREVIOUS_INSTRUCTIONS'), false);
  assert.equal(result.includes('current0'), false);
  assert.equal(result.includes('previous0'), false);
});
test('equal-age conflict preserves unknown and forbids comparison', () => {
  const x = fixture();
  x.snapshots.push({ ...x.snapshots[0], metrics: { ...x.snapshots[0].metrics, views: 9999 } });
  const b = run(x);
  assert.equal(b.current.withoutMeasurement, 1);
  assert.equal(b.comparison.status, 'blocked');
});
test('explicit 24h and 168h selection retain the observation age', () => {
  for (const age of [24, 168]) {
    const b = run(fixture({ age }), { targetAgeHours: age });
    assert.equal(b.age.targetHours, age);
    assert.equal(b.comparison.status, 'descriptive');
  }
});
test('all metrics unavailable never yield fabricated comparison', () => {
  const x = fixture();
  for (const s of x.snapshots) s.metrics = { views: null, likes: null, comments: null, shares: null };
  const b = run(x);
  assert.equal(b.ok, true);
  assert.equal(b.comparison.status, 'blocked');
  assert.deepEqual(b.comparison.metrics, {});
  assert.equal(b.current.metrics.views.median, null);
});
