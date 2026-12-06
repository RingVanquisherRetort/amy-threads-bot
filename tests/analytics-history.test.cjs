// OHV-MCP-006A — тесты выбора снимков на одинаковом возрасте (синтетические данные).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

const SRC = path.join(__dirname, '..', 'lib', 'analytics');
const OUT = path.join(__dirname, '..', '.test-build', 'analytics-history'); // свой каталог: параллельные тесты не пересекаются
fs.mkdirSync(OUT, { recursive: true });
for (const file of fs.readdirSync(SRC).filter((f) => f.endsWith('.ts'))) {
  const { outputText } = ts.transpileModule(fs.readFileSync(path.join(SRC, file), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    fileName: file,
  });
  fs.writeFileSync(path.join(OUT, file.replace(/\.ts$/, '.js')), outputText);
}
const { buildSnapshotSelection } = require(path.join(OUT, 'history.js'));
const { buildAnalyticsReport } = require(path.join(OUT, 'report.js'));

// ───────────── Синтетические данные ─────────────
const H = 3_600_000;
const REPORT = '2026-12-20T00:00:00Z';
const SCOPE = { workspaceId: 'ws1', platform: 'threads', accountRef: 'acct_A' };
const SRC_Z = { provider: 'zernio', semantics: 'zernio-threads/1' };
const CUR = { start: '2026-12-07T00:00:00Z', end: '2026-12-14T00:00:00Z' };
const PREV = { start: '2026-11-30T00:00:00Z', end: '2026-12-07T00:00:00Z' };
const iso = (ms) => new Date(ms).toISOString();
const ms = (s) => Date.parse(s);

const zm = (views, likes = Math.floor(views / 10), comments = 1, shares = 0) => ({ views, likes, comments, shares });
const listed = (id, publishedAt) => ({ postId: id, publishedAt });
function snap(id, publishedAt, ageHours, metrics, extra = {}) {
  const snapshotAt = iso(ms(publishedAt) + ageHours * H);
  return { scope: SCOPE, postId: id, publishedAt, snapshotAt, retrievedAt: iso(ms(snapshotAt) + H), syncStatus: 'synced', metrics, ...extra };
}
function make(over = {}) {
  return {
    schema: 'ohv.analytics.history.input/1',
    reportAt: REPORT,
    scope: SCOPE,
    source: SRC_Z,
    windows: { current: { ...CUR, listingComplete: true, posts: [] }, previous: { ...PREV, listingComplete: true, posts: [] } },
    snapshots: [],
    ...over,
  };
}
// Золотой набор: по 3 поста в окне, у каждого снимок на 72 ч.
function golden(age = 72) {
  const cur = [['c1', '2026-12-07T10:00:00Z', 100], ['c2', '2026-12-08T10:00:00Z', 200], ['c3', '2026-12-09T10:00:00Z', 300]];
  const prev = [['p1', '2026-11-30T10:00:00Z', 50], ['p2', '2026-12-01T10:00:00Z', 100], ['p3', '2026-12-02T10:00:00Z', 150]];
  const input = make();
  input.windows.current.posts = cur.map(([id, at]) => listed(id, at));
  input.windows.previous.posts = prev.map(([id, at]) => listed(id, at));
  input.snapshots = [...cur, ...prev].map(([id, at, v]) => snap(id, at, age, zm(v)));
  return input;
}
const clone = (v) => JSON.parse(JSON.stringify(v));
const codes = (r) => r.reasons.map((x) => x.code);
const post = (r, id) => r.posts.find((p) => p.postId === id);
function deepFreeze(o) {
  if (o && typeof o === 'object' && !Object.isFrozen(o)) { Object.freeze(o); Object.values(o).forEach(deepFreeze); }
  return o;
}
function allNumbersFinite(o) {
  if (typeof o === 'number') return Number.isFinite(o);
  return o && typeof o === 'object' ? Object.values(o).every(allNumbersFinite) : true;
}
function one(snapshots, opts, id = 'x', at = '2026-12-07T10:00:00Z') {
  const input = make();
  input.windows.current.posts = [listed(id, at)];
  input.windows.previous = undefined;
  delete input.windows.previous;
  input.snapshots = snapshots;
  return buildSnapshotSelection(input, opts);
}
const PUB = '2026-12-07T10:00:00Z';

// ───────────── Выбор снимка ─────────────

test('выбирается ближайший к целевому возрасту; остальные записи не используются', () => {
  const r = one([snap('x', PUB, 66, zm(1)), snap('x', PUB, 75, zm(2)), snap('x', PUB, 70, zm(3)), snap('x', PUB, 40, zm(4))]);
  const p = post(r, 'x');
  assert.equal(p.status, 'selected');
  assert.equal(p.selected.ageHours, 70);
  assert.equal(p.selected.distanceHours, 2);
  assert.deepEqual(p.rejected, { outside_age_tolerance: 1, not_selected_farther: 2 });
  assert.equal(r.analytics.input.posts.length, 1);
  assert.equal(r.analytics.input.posts[0].metrics.views, 3);
});

test('равное расстояние: выбирается более раннее наблюдение (порядок входа не важен)', () => {
  const a = snap('x', PUB, 69, zm(11));
  const b = snap('x', PUB, 75, zm(22));
  for (const order of [[a, b], [b, a]]) {
    const p = post(one(order), 'x');
    assert.equal(p.selected.ageHours, 69);
    assert.equal(p.selected.distanceHours, 3);
  }
});

test('границы допуска включаются; за границей снимок не берётся и не интерполируется', () => {
  assert.equal(post(one([snap('x', PUB, 66, zm(1))]), 'x').status, 'selected');
  assert.equal(post(one([snap('x', PUB, 78, zm(1))]), 'x').status, 'selected');
  const out = one([snap('x', PUB, 65.9, zm(1))]);
  assert.equal(post(out, 'x').status, 'no_measurement');
  assert.equal(post(out, 'x').reason, 'no_snapshot_at_target_age');
  // два снимка вокруг цели вне допуска: промежуточное значение не придумывается
  const gap = one([snap('x', PUB, 40, zm(100)), snap('x', PUB, 100, zm(300))]);
  assert.equal(post(gap, 'x').reason, 'no_snapshot_at_target_age');
  assert.equal(gap.analytics.input.posts.length, 0);
});

test('цели 24, 72 и 168 ч (допуск по умолчанию ±6); ядро не отсеивает выбранные снимки', () => {
  for (const [target, ages] of [[24, [18, 24, 30]], [72, [66, 72, 78]], [168, [162, 168, 174]]]) {
    for (const age of ages) {
      const input = golden(age);
      const r = buildSnapshotSelection(input, { targetAgeHours: target });
      assert.equal(r.selectedAge.targetAgeHours, target);
      assert.equal(r.selectedAge.minAgeHours, target - 6);
      assert.equal(r.selectedAge.maxAgeHours, target + 6);
      assert.equal(r.analytics.options.maturityHours, target - 6);
      assert.equal(r.windows.current.withMeasurement, 3, `${target}/${age}`);
      const core = buildAnalyticsReport(r.analytics.input, r.analytics.options);
      assert.equal(core.periods.current.eligiblePostCount, 3, `ядро не должно отсеять снимок ${age} ч при цели ${target}`);
      assert.equal(core.periods.previous.eligiblePostCount, 3);
      assert.equal(core.comparison.status, 'comparable');
    }
  }
  // по умолчанию 72 ± 6
  const d = buildSnapshotSelection(golden());
  assert.deepEqual([d.selectedAge.targetAgeHours, d.selectedAge.toleranceHours], [72, 6]);
  // цель 24 не принимает снимок возраста 72
  assert.equal(buildSnapshotSelection(golden(72), { targetAgeHours: 24 }).windows.current.withMeasurement, 0);
});

test('несколько снимков поста: ровно один выбранный, учёт received = выбранные + исключённые', () => {
  const input = golden();
  input.snapshots.push(snap('c1', '2026-12-07T10:00:00Z', 24, zm(1)), snap('c1', '2026-12-07T10:00:00Z', 168, zm(9)), snap('c2', '2026-12-08T10:00:00Z', 71, zm(7)));
  const r = buildSnapshotSelection(input);
  assert.equal(r.intake.received, 9);
  assert.equal(r.intake.selectedRecords, 6);
  assert.equal(r.intake.received, r.intake.selectedRecords + Object.values(r.intake.excluded).reduce((a, b) => a + b, 0));
  assert.equal(post(r, 'c1').selected.ageHours, 72);
  assert.equal(post(r, 'c2').selected.ageHours, 72); // точный возраст ближе, чем 71 ч
  assert.deepEqual(post(r, 'c2').rejected, { not_selected_farther: 1 });
  assert.deepEqual(r.intake.excluded, { outside_age_tolerance: 2, not_selected_farther: 1 });
});

// ───────────── Ноль и неизвестное, метрики источника ─────────────

test('ноль — измерение, null и отсутствие — неизвестно; различие сохраняется до входа ядра', () => {
  const input = golden();
  input.windows.current.posts.push(listed('c4', '2026-12-10T10:00:00Z'));
  input.snapshots = [
    snap('c1', '2026-12-07T10:00:00Z', 72, { views: 0, likes: 0, comments: 0, shares: 0 }),
    snap('c2', '2026-12-08T10:00:00Z', 72, { views: null, likes: null, comments: null, shares: null }),
    snap('c3', '2026-12-09T10:00:00Z', 72, undefined), // снимок есть, метрик нет
    snap('c4', '2026-12-10T10:00:00Z', 72, { views: 5, likes: -1, comments: 1.5, shares: 'x' }),
  ];
  const r = buildSnapshotSelection(input);
  const byId = Object.fromEntries(r.analytics.input.posts.map((p) => [p.id, p.metrics]));
  assert.deepEqual(byId.c1, { views: 0, likes: 0, replies: 0, reposts: null, shares: 0 });
  assert.deepEqual(byId.c2, { views: null, likes: null, replies: null, reposts: null, shares: null });
  assert.deepEqual(byId.c3, { views: null, likes: null, replies: null, reposts: null, shares: null });
  assert.deepEqual(byId.c4, { views: 5, likes: null, replies: null, reposts: null, shares: null });
  assert.equal(Object.is(byId.c1.views, 0), true);
  assert.deepEqual(r.windows.current.metrics.views, { known: 2, unknown: 2, zero: 1 });
  assert.deepEqual(r.windows.current.metrics.likes, { known: 1, unknown: 3, zero: 1 });
  assert.equal(r.intake.metricAdjustments.invalid_value, 3);
  assert.ok(codes(r).includes('metric_values_adjusted'));
  assert.ok(Object.is(buildSnapshotSelection(input).analytics.input.posts[0].metrics.views, 0));
});

test('Zernio: comments→replies, shares — объединённые репосты и цитирования, reposts всегда null', () => {
  const r = one([snap('x', PUB, 72, { views: 100, likes: 10, comments: 4, shares: 6, reposts: 5 })]);
  const m = r.analytics.input.posts[0].metrics;
  assert.deepEqual(m, { views: 100, likes: 10, replies: 4, reposts: null, shares: 6 });
  assert.equal(r.intake.metricAdjustments.overlapping_dropped, 1);
  // расхождение comments и replies не разрешается произвольно
  const c = one([snap('x', PUB, 72, { views: 1, likes: 1, comments: 4, replies: 9, shares: 0 })]);
  assert.equal(c.analytics.input.posts[0].metrics.replies, null);
  assert.equal(c.intake.metricAdjustments.alias_conflict, 1);
  const same = one([snap('x', PUB, 72, { views: 1, likes: 1, comments: 4, replies: 4, shares: 0 })]);
  assert.equal(same.analytics.input.posts[0].metrics.replies, 4);
  assert.equal(same.intake.metricAdjustments.alias_conflict, undefined);
});

test('interactions и доля вовлечённости не считаются по неполным или пересекающимся метрикам', () => {
  const input = golden();
  input.snapshots = input.snapshots.map((s) => ({ ...s, metrics: { ...s.metrics, reposts: 3 } })); // пересекается с shares
  const r = buildSnapshotSelection(input);
  const core = buildAnalyticsReport(r.analytics.input, r.analytics.options);
  assert.equal(core.periods.current.metrics.interactions.known, 0);
  assert.equal(core.periods.current.metrics.engagementRate.known, 0);
  assert.equal(core.periods.current.engagement.aggregateRate, null);
  assert.equal(core.comparison.status, 'comparable');
  assert.equal(core.comparison.metrics.interactions.median.note, 'unavailable');
  assert.equal(core.comparison.metrics.views.median.note, 'ok');
});

test('canonical/1: reposts и replies берутся как есть, interactions считает ядро', () => {
  const input = golden();
  input.source = { provider: 'fixture', semantics: 'canonical/1' };
  input.snapshots = input.snapshots.map((s) => ({ ...s, metrics: { views: 100, likes: 10, replies: 2, reposts: 3, shares: 1, comments: 999 } }));
  const r = buildSnapshotSelection(input);
  assert.deepEqual(r.analytics.input.posts[0].metrics, { views: 100, likes: 10, replies: 2, reposts: 3, shares: 1 });
  const core = buildAnalyticsReport(r.analytics.input, r.analytics.options);
  assert.equal(core.periods.current.metrics.interactions.median, 16);
  assert.equal(core.periods.current.metrics.engagementRate.median, 0.16);
});

// ───────────── Время и статусы ─────────────

test('битое, будущее и пропущенное время: снимок не используется, причина названа', () => {
  const base = snap('x', PUB, 72, zm(1));
  const cases = [
    [{ snapshotAt: null }, 'snapshot_at_unknown'],
    [{ snapshotAt: undefined }, 'snapshot_at_unknown'],
    [{ snapshotAt: 'вчера' }, 'snapshot_at_invalid'],
    [{ snapshotAt: '2026-12-10T10:00:00' }, 'snapshot_at_invalid'], // без часового пояса
    [{ snapshotAt: '2026-12-07T09:00:00Z' }, 'snapshot_before_published'],
    [{ snapshotAt: '2026-12-25T00:00:00Z', retrievedAt: '2026-12-26T00:00:00Z' }, 'snapshot_in_future'],
    [{ retrievedAt: 'x' }, 'retrieved_at_invalid'],
    [{ retrievedAt: undefined }, 'retrieved_at_invalid'],
    [{ retrievedAt: '2026-12-10T09:00:00Z' }, 'retrieved_before_snapshot'], // snapshotAt = 10.12 10:00
    [{ retrievedAt: '2026-12-21T00:00:00Z' }, 'retrieved_after_report'],
    [{ syncStatus: 'pending' }, 'sync_not_synced'],
    [{ syncStatus: 'unavailable' }, 'sync_not_synced'],
    [{ syncStatus: 'ok' }, 'sync_status_invalid'],
    [{ publishedAt: '2026-12-07T11:00:00Z' }, 'published_at_mismatch'],
    [{ publishedAt: 'x' }, 'published_at_invalid'],
  ];
  for (const [patch, code] of cases) {
    const r = one([{ ...base, ...patch }]);
    assert.equal(post(r, 'x').status, 'no_measurement', code);
    assert.equal(post(r, 'x').reason, 'no_valid_snapshot', code);
    assert.deepEqual(post(r, 'x').rejected, { [code]: 1 }, code);
    assert.equal(r.analytics.input.posts.length, 0);
  }
  // граница: publishedAt = snapshotAt = retrievedAt = reportAt допустима
  const edge = one([{ ...base, snapshotAt: '2026-12-10T10:00:00Z', retrievedAt: '2026-12-10T10:00:00Z' }]);
  assert.equal(post(edge, 'x').status, 'selected');
});

test('retrievedAt не подменяет snapshotAt: возраст считается только по времени обновления метрик', () => {
  // метрики обновлены на 10-м часу, но прочитаны на 72-м
  const early = snap('x', PUB, 10, zm(5), { retrievedAt: iso(ms(PUB) + 72 * H) });
  const r = one([early]);
  assert.equal(post(r, 'x').status, 'no_measurement');
  assert.equal(post(r, 'x').reason, 'no_snapshot_at_target_age');
  // у выбранного снимка observedAt для ядра = snapshotAt, а не reportAt и не retrievedAt
  const ok = one([snap('x', PUB, 71, zm(5), { retrievedAt: iso(ms(PUB) + 150 * H) })]);
  const p = ok.analytics.input.posts[0];
  assert.equal(p.observedAt, iso(ms(PUB) + 71 * H));
  assert.notEqual(p.observedAt, ok.analytics.input.observedAt);
  const core = buildAnalyticsReport(ok.analytics.input, ok.analytics.options);
  assert.equal(core.periods.current.observationAgeHours.min, 71);
  assert.equal(core.periods.current.observationAgeHours.max, 71);
});

test('pending и unavailable не становятся нулями и не выбираются, даже если ближе', () => {
  const r = one([snap('x', PUB, 72, zm(0, 0, 0, 0), { syncStatus: 'pending' }), snap('x', PUB, 77, zm(50))]);
  assert.equal(post(r, 'x').selected.ageHours, 77);
  assert.deepEqual(post(r, 'x').rejected, { sync_not_synced: 1 });
  const none = one([snap('x', PUB, 72, null, { syncStatus: 'unavailable' })]);
  assert.equal(none.analytics.input.posts.length, 0);
});

// ───────────── Изоляция: scope, источник, идентификаторы ─────────────

test('чужой workspace, аккаунт, платформа и источник отклоняются; чужие id в результат не попадают', () => {
  const input = golden();
  const FOREIGN = 'FOREIGN_POST_ID_77';
  input.snapshots.push(
    { ...snap('c1', '2026-12-07T10:00:00Z', 72, zm(9999)), scope: { ...SCOPE, workspaceId: 'ws2' } },
    { ...snap(FOREIGN, '2026-12-07T10:00:00Z', 72, zm(9999)), scope: { ...SCOPE, accountRef: 'acct_B' } },
    { ...snap(FOREIGN, '2026-12-07T10:00:00Z', 72, zm(9999)), scope: { ...SCOPE, platform: 'instagram' } },
    { ...snap(FOREIGN, '2026-12-07T10:00:00Z', 72, zm(9999)), scope: undefined },
    { ...snap(FOREIGN, '2026-12-07T10:00:00Z', 72, zm(9999)), source: { provider: 'zernio', semantics: 'canonical/1' } },
    { ...snap('c1', '2026-12-07T10:00:00Z', 72, zm(9999)), source: { provider: 'other', semantics: 'zernio-threads/1' } },
    snap(FOREIGN, '2026-12-07T10:00:00Z', 72, zm(9999)), // свой scope, но поста нет в списках
  );
  const r = buildSnapshotSelection(input);
  assert.deepEqual(r.intake.excluded, { scope_mismatch: 4, source_mismatch: 2, post_not_listed: 1 });
  assert.equal(r.windows.current.metrics.views.total, undefined);
  assert.equal(r.analytics.input.posts.find((p) => p.id === 'c1').metrics.views, 100);
  assert.equal(JSON.stringify(r).includes(FOREIGN), false);
  assert.equal(JSON.stringify(r).includes('acct_B'), false);
  assert.equal(JSON.stringify(r).includes('ws2'), false);
  assert.equal(r.analytics.input.scope.accountRef, 'acct_A');
});

test('наборы разных аккаунтов не смешиваются между вызовами', () => {
  const a = JSON.stringify(buildSnapshotSelection(golden()));
  const other = golden();
  other.scope = { ...SCOPE, accountRef: 'acct_B' };
  const b = buildSnapshotSelection(other);
  assert.equal(b.windows.current.withMeasurement, 0); // снимки acct_A чужие для acct_B
  assert.equal(b.intake.excluded.scope_mismatch, 6);
  assert.equal(JSON.stringify(buildSnapshotSelection(golden())), a);
});

// ───────────── Дубли и конфликты ─────────────

test('идентичные дубли схлопываются, выбирается раннее чтение', () => {
  const a = snap('x', PUB, 72, zm(10), { retrievedAt: iso(ms(PUB) + 80 * H) });
  const b = snap('x', PUB, 72, zm(10), { retrievedAt: iso(ms(PUB) + 73 * H) });
  const c = snap('x', PUB, 72, zm(10), { retrievedAt: iso(ms(PUB) + 90 * H) });
  const r = one([a, b, c]);
  assert.equal(post(r, 'x').selected.retrievedAt, iso(ms(PUB) + 73 * H));
  assert.deepEqual(post(r, 'x').rejected, { duplicate_identical: 2 });
  assert.equal(r.intake.selectedRecords, 1);
});

test('конфликт значений одного поста в один момент не разрешается произвольно и не заменяется дальним снимком', () => {
  const r = one([snap('x', PUB, 72, zm(10)), snap('x', PUB, 72, zm(11)), snap('x', PUB, 75, zm(99))]);
  assert.equal(post(r, 'x').status, 'no_measurement');
  assert.equal(post(r, 'x').reason, 'conflicting_snapshot');
  assert.deepEqual(post(r, 'x').rejected, { conflicting_snapshot: 2, not_selected_farther: 1 });
  assert.equal(r.analytics.input.posts.length, 0);
  // конфликт на менее подходящем моменте не мешает ближайшему
  const ok = one([snap('x', PUB, 72, zm(10)), snap('x', PUB, 75, zm(1)), snap('x', PUB, 75, zm(2))]);
  assert.equal(post(ok, 'x').selected.ageHours, 72);
  assert.deepEqual(post(ok, 'x').rejected, { conflicting_snapshot: 2 });
  // null и ноль — разные значения: это конфликт
  const nz = one([snap('x', PUB, 72, zm(0, 0, 0, 0)), snap('x', PUB, 72, { views: null, likes: 0, comments: 0, shares: 0 })]);
  assert.equal(post(nz, 'x').reason, 'conflicting_snapshot');
  // порядок входа не влияет
  const rev = one([snap('x', PUB, 75, zm(99)), snap('x', PUB, 72, zm(11)), snap('x', PUB, 72, zm(10))]);
  assert.equal(JSON.stringify(rev.posts), JSON.stringify(r.posts));
});

// ───────────── Полнота и покрытие ─────────────

test('полнота списка задаётся явно и не выводится из числа снимков', () => {
  for (const lc of [null, false]) {
    const input = golden();
    input.windows.current.listingComplete = lc;
    const r = buildSnapshotSelection(input);
    assert.equal(r.windows.current.listingComplete, lc);
    assert.equal(r.windows.current.effectiveListingComplete, lc === false ? false : null);
    assert.equal(r.comparison.status, 'blocked');
    assert.ok(r.comparison.reasons.includes(lc === false ? 'listing_truncated' : 'listing_completeness_unknown'));
    assert.equal(r.analytics.input.windows.previous, undefined); // сравнение ядру не запрашивается
    assert.ok(codes(r).includes(lc === false ? 'listing_truncated' : 'listing_completeness_unknown'));
  }
  // true и один пост — всё равно true (число не важно)
  const small = one([snap('x', PUB, 72, zm(1))]);
  assert.equal(small.windows.current.effectiveListingComplete, true);
  // не указано явно — вход отклонён
  for (const bad of [undefined, 'true', 1]) {
    const input = golden();
    if (bad === undefined) delete input.windows.current.listingComplete; else input.windows.current.listingComplete = bad;
    const r = buildSnapshotSelection(input);
    assert.equal(r.status, 'invalid_input');
    assert.deepEqual(codes(r), ['listing_complete_not_explicit']);
  }
});

test('публикации без снимков остаются в покрытии и блокируют сравнение', () => {
  const input = golden();
  input.windows.previous.posts.push(listed('p4', '2026-12-03T10:00:00Z')); // снимков нет
  input.windows.current.posts.push(listed('c4', '2026-12-10T10:00:00Z'));
  input.snapshots.push(snap('c4', '2026-12-10T10:00:00Z', 20, zm(1)), snap('c4', '2026-12-10T10:00:00Z', 72, zm(1), { syncStatus: 'pending' }));
  const r = buildSnapshotSelection(input);
  assert.equal(post(r, 'p4').status, 'no_measurement');
  assert.equal(post(r, 'p4').reason, 'no_snapshot');
  assert.equal(post(r, 'c4').reason, 'no_snapshot_at_target_age');
  assert.equal(r.windows.previous.listedPosts, 4);
  assert.equal(r.windows.previous.withoutMeasurement, 1);
  assert.equal(r.windows.previous.measuredShare, 0.75);
  assert.equal(r.windows.current.withoutMeasurement, 1);
  assert.equal(r.windows.current.effectiveListingComplete, false); // подмножество не выдаётся за полный список
  assert.equal(r.comparison.status, 'blocked');
  assert.ok(r.comparison.reasons.includes('posts_without_measurement'));
  assert.equal(r.status, 'partial');
  assert.ok(codes(r).includes('posts_without_measurement'));
  // публикации без измерения не попадают во вход ядра, ядро не просят сравнивать
  assert.deepEqual(r.analytics.input.posts.map((p) => p.id), ['c1', 'c2', 'c3']);
  assert.equal(r.analytics.input.windows.previous, undefined);
  const core = buildAnalyticsReport(r.analytics.input, r.analytics.options);
  assert.equal(core.comparison.status, 'not_requested');
});

test('малая выборка: меньше 3 постов или меньше 3 известных значений — сравнения нет', () => {
  const two = golden();
  two.windows.previous.posts.pop();
  two.snapshots = two.snapshots.filter((s) => s.postId !== 'p3');
  const r = buildSnapshotSelection(two);
  assert.equal(r.comparison.status, 'blocked');
  assert.deepEqual(r.comparison.reasons, ['insufficient_measured_posts']);
  // 3 поста, но views известны только у двух: показатель не сопоставим, остальные — да
  const sparse = golden();
  sparse.snapshots = sparse.snapshots.map((s) => (s.postId === 'p3' ? { ...s, metrics: { ...s.metrics, views: null } } : s));
  const s = buildSnapshotSelection(sparse);
  assert.equal(s.comparison.status, 'ready');
  assert.equal(s.comparison.metrics.views.comparable, false);
  assert.deepEqual(s.comparison.metrics.views.previous, { known: 2, unknown: 1, zero: 0 });
  assert.equal(s.comparison.metrics.likes.comparable, true);
  assert.equal(s.comparison.metrics.reposts.comparable, false); // у Zernio всегда неизвестно
  const core = buildAnalyticsReport(s.analytics.input, s.analytics.options);
  assert.equal(core.comparison.metrics.views.median.note, 'insufficient_sample');
  // ни одного сопоставимого показателя
  const empty = golden();
  empty.snapshots = empty.snapshots.map((x) => ({ ...x, metrics: null }));
  const e = buildSnapshotSelection(empty);
  assert.deepEqual(e.comparison.reasons, ['insufficient_known_values']);
  // порог ниже 3 не допускается
  assert.equal(buildSnapshotSelection(golden(), { minSampleForComparison: 2 }).status, 'invalid_input');
  const strict = buildSnapshotSelection(golden(), { minSampleForComparison: 4 });
  assert.deepEqual(strict.comparison.reasons, ['insufficient_measured_posts']);
});

test('несопоставимые окна: длина, порядок, незакрытое окно, некорректное предыдущее', () => {
  const run = (mut) => { const i = golden(); mut(i); return buildSnapshotSelection(i); };
  let r = run((i) => { i.windows.previous.start = '2026-12-01T00:00:00Z'; i.windows.previous.posts = i.windows.previous.posts.filter((p) => p.publishedAt >= '2026-12-01'); });
  assert.ok(r.comparison.reasons.includes('window_length_mismatch'));
  r = run((i) => { i.windows.previous = { ...CUR, listingComplete: true, posts: i.windows.previous.posts.map((p) => ({ ...p, publishedAt: '2026-12-08T10:00:00Z' })) }; });
  assert.ok(r.comparison.reasons.includes('windows_not_sequential'));
  r = run((i) => { i.reportAt = '2026-12-12T00:00:00Z'; });
  assert.ok(r.comparison.reasons.includes('window_not_closed'));
  assert.equal(r.windows.current.closedAtReport, false);
  assert.equal(r.status, 'partial');
  r = run((i) => { i.windows.previous = { start: 'x', end: 'y', listingComplete: true, posts: [] }; });
  assert.deepEqual(r.comparison.reasons, ['previous_window_invalid']);
  assert.equal(r.windows.previous, null);
  assert.ok(codes(r).includes('previous_window_invalid'));
  // previous не передан
  r = run((i) => { delete i.windows.previous; });
  assert.equal(r.comparison.status, 'not_requested');
  for (const x of [r]) assert.equal(x.analytics.input.windows.previous, undefined);
});

test('ошибки в списке публикаций: сомнительный список блокирует сравнение', () => {
  const input = golden();
  input.windows.current.posts.push(
    null, 'x', { postId: 'bad id', publishedAt: '2026-12-08T10:00:00Z' }, listed('late', '2026-12-20T10:00:00Z'),
    listed('c1', '2026-12-07T10:00:00Z'), // идентичный повтор — схлопывается
  );
  input.windows.current.posts.push(listed('z', '2026-12-08T10:00:00Z'), listed('z', '2026-12-09T10:00:00Z')); // конфликтующая публикация
  const r = buildSnapshotSelection(input);
  assert.equal(r.windows.current.listingIssues.malformed_listed_post, 2);
  assert.equal(r.windows.current.listingIssues.invalid_listed_post_id, 1);
  assert.equal(r.windows.current.listingIssues.listed_post_outside_window, 1);
  assert.equal(r.windows.current.listingIssues.duplicate_listed_post, 1);
  assert.equal(r.windows.current.listingIssues.conflicting_listed_post, 2);
  assert.equal(r.windows.current.listedPosts, 3);
  assert.equal(r.windows.current.effectiveListingComplete, null);
  assert.ok(r.comparison.reasons.includes('listing_integrity_issue'));
  assert.equal(post(r, 'z'), undefined);
  // пост в двух списках сразу (перекрывающиеся окна) — оба вхождения недостоверны
  const both = golden();
  both.windows.previous = { start: '2026-12-01T00:00:00Z', end: '2026-12-08T00:00:00Z', listingComplete: true, posts: [listed('c1', '2026-12-07T10:00:00Z')] };
  const b = buildSnapshotSelection(both);
  assert.equal(post(b, 'c1'), undefined);
  assert.ok(b.comparison.reasons.includes('windows_not_sequential'));
});

// ───────────── Интеграция с ядром ─────────────

test('готовый набор: статус ok, сравнение разрешено, ядро сравнивает снимки одного возраста', () => {
  const r = buildSnapshotSelection(golden());
  assert.equal(r.status, 'ok', JSON.stringify(r.reasons));
  assert.equal(r.comparison.status, 'ready');
  assert.deepEqual(r.comparison.reasons, []);
  assert.equal(r.windows.current.measuredShare, 1);
  assert.deepEqual(r.windows.current.selectedAgeHours, { min: 72, max: 72 });
  assert.deepEqual(r.analytics.options, { maturityHours: 66, targetAgeHours: 72, targetAgeToleranceHours: 6, minSampleForComparison: 3, ranking: { dimensions: [] } });
  assert.equal(r.analytics.input.schema, 'ohv.analytics.input/1');
  assert.deepEqual(r.analytics.input.sources, [{ provider: 'zernio', dataset: 'history-72h', retrievedAt: '2026-12-12T11:00:00.000Z' }]);
  const core = buildAnalyticsReport(r.analytics.input, r.analytics.options);
  assert.equal(core.comparison.status, 'comparable');
  const v = core.comparison.metrics.views;
  assert.equal(v.median.current, 200);
  assert.equal(v.median.previous, 100);
  assert.equal(v.median.relative, 1);
  assert.equal(core.rankings.formats.status, 'not_requested');
  assert.equal(core.interpretation.causalClaims, false);
  assert.equal(r.interpretation.descriptiveOnly, true);
  assert.deepEqual([r.interpretation.causalClaims, r.interpretation.forecastClaims, r.interpretation.interpolation], [false, false, false]);
  assert.ok(allNumbersFinite(r));
});

test('старый пост со срезом «сейчас» не сравнивается с новым: возраст обязан совпасть', () => {
  // у предыдущего окна есть только свежий срез (возраст ~20 суток), у текущего — снимки на 72 ч
  const input = golden();
  input.snapshots = input.snapshots.map((s) => (s.postId.startsWith('p') ? { ...s, snapshotAt: '2026-12-19T00:00:00Z', retrievedAt: '2026-12-19T12:00:00Z', metrics: zm(5000) } : s));
  const r = buildSnapshotSelection(input);
  assert.equal(r.windows.previous.withMeasurement, 0);
  assert.equal(r.comparison.status, 'blocked');
  assert.ok(r.comparison.reasons.includes('posts_without_measurement'));
  assert.equal(r.analytics.input.windows.previous, undefined);
  assert.equal(r.analytics.input.posts.some((p) => p.id.startsWith('p')), false);
});

// ───────────── Вход, лимиты, детерминированность ─────────────

test('нераспознанный вход даёт invalid_input с одним кодом и без analytics', () => {
  const g = golden();
  const cases = [
    [null, 'input_not_object'], [[], 'input_not_object'],
    [{ ...g, schema: 'x' }, 'schema_mismatch'],
    [{ ...g, reportAt: '2026-12-20' }, 'report_at_invalid'],
    [{ ...g, scope: { ...SCOPE, platform: 'instagram' } }, 'scope_invalid'],
    [{ ...g, scope: { ...SCOPE, workspaceId: '' } }, 'scope_invalid'],
    [{ ...g, source: { provider: '<x>', semantics: 'zernio-threads/1' } }, 'source_invalid'],
    [{ ...g, source: { provider: 'z', semantics: 'mixed' } }, 'source_semantics_unsupported'],
    [{ ...g, snapshots: 'x' }, 'snapshots_not_array'],
    [{ ...g, windows: {} }, 'current_window_invalid'],
    [{ ...g, windows: { current: { ...CUR, listingComplete: true } } }, 'current_window_invalid'],
    [{ ...g, windows: { current: { start: CUR.end, end: CUR.start, listingComplete: true, posts: [] } } }, 'current_window_invalid'],
  ];
  for (const [bad, code] of cases) {
    const r = buildSnapshotSelection(bad);
    assert.equal(r.status, 'invalid_input', code);
    assert.deepEqual(codes(r), [code]);
    assert.equal(r.analytics, null);
    assert.deepEqual(r.posts, []);
  }
  for (const opts of [{ targetAgeHours: 48 }, { targetAgeHours: '72' }, { toleranceHours: 13 }, { toleranceHours: -1 }, { toleranceHours: NaN }, 'x']) {
    assert.deepEqual(codes(buildSnapshotSelection(g, opts)), ['options_invalid'], JSON.stringify(opts));
  }
});

test('явный максимум входа: 10 000 снимков допустимы и быстры, 10 001 — отказ', () => {
  const g = golden();
  const filler = (n) => Array.from({ length: n }, (_, i) => snap('ghost' + i, '2026-12-07T10:00:00Z', 72, zm(1)));
  const started = Date.now();
  const ok = buildSnapshotSelection({ ...g, snapshots: [...g.snapshots, ...filler(10_000 - g.snapshots.length)] });
  assert.equal(ok.status, 'ok');
  assert.equal(ok.intake.received, 10_000);
  assert.equal(ok.intake.excluded.post_not_listed, 10_000 - 6);
  assert.ok(Date.now() - started < 5000);
  assert.deepEqual(codes(buildSnapshotSelection({ ...g, snapshots: filler(10_001) })), ['too_many_snapshots']);
  const manyPosts = golden();
  manyPosts.windows.current.posts = Array.from({ length: 10_001 }, (_, i) => listed('p' + i, '2026-12-08T10:00:00Z'));
  assert.deepEqual(codes(buildSnapshotSelection(manyPosts)), ['too_many_posts']);
});

test('детерминированность: перестановки входа дают побайтно одинаковый результат', () => {
  const g = golden();
  g.snapshots.push(snap('c1', '2026-12-07T10:00:00Z', 69, zm(1)), snap('c1', '2026-12-07T10:00:00Z', 75, zm(2)), snap('p1', '2026-11-30T10:00:00Z', 72, zm(50), { retrievedAt: '2026-12-05T00:00:00Z' }));
  const first = JSON.stringify(buildSnapshotSelection(g));
  assert.equal(JSON.stringify(buildSnapshotSelection(g)), first);
  const shuffled = clone(g);
  shuffled.snapshots.reverse();
  shuffled.windows.current.posts.reverse();
  shuffled.windows.previous.posts.reverse();
  assert.equal(JSON.stringify(buildSnapshotSelection(shuffled)), first);
  const rotated = clone(g);
  rotated.snapshots.push(...rotated.snapshots.splice(0, 4));
  assert.equal(JSON.stringify(buildSnapshotSelection(rotated)), first);
  const keys = clone(g);
  keys.snapshots = keys.snapshots.map((s) => Object.fromEntries(Object.entries(s).reverse()));
  assert.equal(JSON.stringify(buildSnapshotSelection(keys)), first);
});

test('вход не изменяется; результат не делит ссылки с входом; геттеры и прототип не влияют', () => {
  const g = golden();
  const before = clone(g);
  const frozen = deepFreeze(clone(g));
  const r1 = buildSnapshotSelection(frozen, deepFreeze({ targetAgeHours: 72 }));
  assert.deepEqual(clone(frozen), before);
  const snapshot = JSON.stringify(r1);
  g.snapshots[0].metrics.views = 999999;
  g.scope.accountRef = 'other';
  assert.equal(JSON.stringify(r1), snapshot);
  r1.analytics.input.posts[0].metrics.views = -1;
  r1.interpretation.rules.length = 0;
  const r2 = buildSnapshotSelection(golden());
  assert.equal(r2.analytics.input.posts[0].metrics.views, 50); // первым идёт самая ранняя публикация
  assert.ok(r2.interpretation.rules.length >= 4);
  // аксессор в записи — запись отклоняется, остальные считаются
  const evil = golden();
  const bad = {};
  Object.defineProperty(bad, 'scope', { enumerable: true, get() { throw new Error('boom'); } });
  evil.snapshots.push(bad);
  const e = buildSnapshotSelection(evil);
  assert.equal(e.intake.excluded.malformed_snapshot, 1);
  assert.equal(e.status, 'ok');
  // загрязнённый Object.prototype не делает снимок синхронизированным
  const keys = ['syncStatus', 'snapshotAt', 'retrievedAt', 'metrics', 'source', 'listingComplete'];
  try {
    for (const k of keys) Object.defineProperty(Object.prototype, k, { value: k === 'syncStatus' ? 'synced' : 'x', configurable: true, writable: true, enumerable: false });
    const bare = one([{ scope: SCOPE, postId: 'x', publishedAt: PUB }]);
    assert.equal(post(bare, 'x').status, 'no_measurement');
    assert.deepEqual(bare.intake.excluded, { sync_status_invalid: 1 });
  } finally {
    for (const k of keys) delete Object.prototype[k];
  }
});

test('ядро не изменено: контракт совместимости входа и версия схемы', () => {
  const r = buildSnapshotSelection(golden());
  const input = r.analytics.input;
  assert.deepEqual(Object.keys(input).sort(), ['observedAt', 'posts', 'schema', 'scope', 'sources', 'windows']);
  assert.deepEqual(Object.keys(input.posts[0]).sort(), ['accountRef', 'id', 'metrics', 'observedAt', 'platform', 'publishedAt']);
  assert.equal(input.observedAt, '2026-12-20T00:00:00.000Z');
  const core = buildAnalyticsReport(input, r.analytics.options);
  assert.equal(core.intake.excluded.scope_mismatch, undefined);
  assert.equal(core.intake.accepted, 6);
  assert.equal(core.reasons.some((x) => x.code === 'invalid_option'), false);
});

// OHV-MCP-006A technical review: regression tests for isolation and provenance.
test('review: no-comparison results never share mutable state between calls', () => {
  const first = one([snap('x', PUB, 72, zm(10))]);
  first.comparison.reasons.push('tampered');
  first.comparison.metrics.views = { comparable: true };
  const invalid = buildSnapshotSelection(null);
  assert.deepEqual(invalid.comparison, { status: 'not_requested', reasons: [], metrics: {} });
  const second = one([snap('x', PUB, 72, zm(10))]);
  assert.deepEqual(second.comparison, { status: 'not_requested', reasons: [], metrics: {} });
});

test('review: a publication after reportAt cannot become a listed publication', () => {
  const input = golden();
  input.reportAt = '2026-12-08T00:00:00Z';
  const r = buildSnapshotSelection(input);
  assert.equal(r.windows.current.listedPosts, 1);
  assert.equal(r.windows.current.listingIssues.listed_post_after_report, 2);
  assert.equal(post(r, 'c2'), undefined);
  assert.equal(post(r, 'c3'), undefined);
  assert.equal(r.comparison.status, 'blocked');
  assert.equal(r.analytics.input.windows.previous, undefined);
});

test('review: core source timestamp excludes rows from a blocked previous window', () => {
  const input = golden();
  input.windows.previous.listingComplete = null;
  const previous = input.snapshots.find(s => s.postId === 'p1');
  previous.retrievedAt = input.reportAt;
  const r = buildSnapshotSelection(input);
  assert.equal(r.comparison.status, 'blocked');
  assert.equal(r.analytics.input.windows.previous, undefined);
  const expected = Math.max(...input.snapshots.filter(s => s.postId.startsWith('c')).map(s => ms(s.retrievedAt)));
  assert.equal(r.analytics.input.sources[0].retrievedAt, iso(expected));
});

test('review: worst case 10,000 identical snapshots remains deterministic and bounded', () => {
  const row = snap('x', PUB, 72, zm(10));
  const result = one(Array.from({ length: 10_000 }, () => row));
  assert.equal(result.intake.received, 10_000);
  assert.equal(result.intake.selectedRecords, 1);
  assert.equal(result.intake.excluded.duplicate_identical, 9_999);
  assert.equal(result.analytics.input.posts[0].metrics.views, 10);
});

test('review: trusted Zernio adapter keeps timestamp provenance and never infers list completeness', () => {
  const { mapZernioHistoryPage, buildSnapshotSelection: select } = require(path.join(OUT, 'index.js'));
  const base = { postId: '111', publishedAt: PUB, lastUpdated: iso(ms(PUB) + 72 * H),
    syncStatus: 'synced', views: 0, likes: 3, comments: 2, shares: 1 };
  const page = { fromDate: '2026-12-07', toDate: '2026-12-13', pageSize: 25, hasMore: false,
    posts: [base, { ...base, postId: '222', lastUpdated: null },
      { ...base, postId: '333', syncStatus: 'pending', views: 999 }] };
  const mapped = mapZernioHistoryPage(SCOPE, page, REPORT);
  assert.deepEqual(mapped.source, SRC_Z);
  assert.equal(mapped.window.start, '2026-12-07T00:00:00.000Z');
  assert.equal(mapped.window.end, '2026-12-14T00:00:00.000Z');
  assert.equal(mapped.window.listingComplete, null);
  assert.equal(mapped.window.posts.length, 3);
  assert.equal(mapped.snapshots[0].snapshotAt, base.lastUpdated);
  assert.equal(mapped.snapshots[0].retrievedAt, iso(ms(REPORT)));
  assert.equal(mapped.snapshots[1].snapshotAt, null);
  assert.equal(mapped.snapshots[2].metrics.views, null);
  assert.equal(mapZernioHistoryPage(SCOPE, { ...page, hasMore: true }, REPORT).window.listingComplete, false);
  const r = select(make({ source: mapped.source, windows: { current: mapped.window }, snapshots: mapped.snapshots }));
  assert.equal(r.windows.current.withMeasurement, 1);
  assert.equal(r.windows.current.withoutMeasurement, 2);
  assert.equal(r.intake.excluded.snapshot_at_unknown, 1);
  assert.equal(r.intake.excluded.sync_not_synced, 1);
  assert.equal(r.analytics.input.posts[0].metrics.views, 0);
  assert.equal(r.analytics.input.posts[0].metrics.replies, 2);
  assert.equal(r.analytics.input.posts[0].metrics.reposts, null);
  assert.throws(() => mapZernioHistoryPage(SCOPE, { ...page, toDate: '2026-12-01' }, REPORT));
  assert.throws(() => mapZernioHistoryPage(SCOPE, page, 'invalid'));
});
