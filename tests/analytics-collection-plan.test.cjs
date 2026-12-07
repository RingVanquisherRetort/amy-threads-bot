// OHV-MCP-006D — тесты планировщика сбора снимков (синтетические данные, без сети и Redis).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

const SRC = path.join(__dirname, '..', 'lib', 'analytics');
const OUT = path.join(__dirname, '..', '.test-build', 'analytics-collection-plan'); // свой каталог для параллельных запусков
fs.mkdirSync(OUT, { recursive: true });
for (const file of fs.readdirSync(SRC).filter((f) => f.endsWith('.ts'))) {
  const { outputText } = ts.transpileModule(fs.readFileSync(path.join(SRC, file), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    fileName: file,
  });
  fs.writeFileSync(path.join(OUT, file.replace(/\.ts$/, '.js')), outputText);
}
const { buildSnapshotCollectionPlan } = require(path.join(OUT, 'collection-plan.js'));
const { buildHistoryStorageUpdate } = require(path.join(OUT, 'history-storage.js'));
const { mapZernioHistoryPage } = require(path.join(OUT, 'zernio-history.js'));

// ───────────── Синтетические данные ─────────────
const H = 3_600_000;
const REPORT = '2026-12-20T12:00:00Z';
const SCOPE = { workspaceId: 'ws1', platform: 'threads', accountRef: 'acct_A' };
const SRC_Z = { provider: 'zernio', semantics: 'zernio-threads/1' };
const iso = (ms) => new Date(ms).toISOString();
const ms = (s) => Date.parse(s);
const lp = (postId, publishedAt) => ({ postId, publishedAt });
const m4 = (views, likes = Math.floor(views / 10), comments = 1, shares = 0) => ({ views, likes, comments, shares });
function rec(postId, publishedAt, ageHours, metrics = m4(100), extra = {}) {
  const snapshotAt = iso(ms(publishedAt) + ageHours * H);
  return { scope: SCOPE, source: SRC_Z, postId, publishedAt, snapshotAt, retrievedAt: iso(ms(snapshotAt) + H), syncStatus: 'synced', metrics, ...extra };
}
function input(over = {}) {
  return {
    schema: 'ohv.analytics.collection.plan.input/1', reportAt: REPORT, cutoffAt: '2026-11-01T00:00:00Z', maxRecords: 1000,
    targetAgeHours: 72, toleranceHours: 6, maxPages: 5, remainingRequests: 10, cooldownMinutes: 60, scope: SCOPE, source: SRC_Z,
    window: { start: '2026-12-01T00:00:00Z', end: '2026-12-21T00:00:00Z', listingComplete: true, posts: [] },
    history: [], lastAttempts: [], ...over,
  };
}
const withPosts = (posts, over = {}) => input({ window: { start: '2026-12-01T00:00:00Z', end: '2026-12-21T00:00:00Z', listingComplete: true, posts }, ...over });
const plan = (over) => buildSnapshotCollectionPlan(input(over));
const codes = (r) => r.reasons.map((x) => x.code);
const clone = (v) => JSON.parse(JSON.stringify(v));
function deepFreeze(o) {
  if (o && typeof o === 'object' && !Object.isFrozen(o)) { Object.freeze(o); Object.values(o).forEach(deepFreeze); }
  return o;
}
// Базовый набор при REPORT = 20.12 12:00 (цель 72 ± 6): due — публикации 17.12 06:00…18:00
const DUE_AT = '2026-12-17T10:00:00Z'; // окно допуска 20.12 04:00 … 16:00
const EARLY_AT = '2026-12-17T20:00:00Z'; // допуск начинается 20.12 14:00
const MISSED_AT = '2026-12-17T00:00:00Z'; // допуск закончился 20.12 06:00
const postsByState = (r) => r.counts.posts;

// ───────────── Границы допуска ─────────────

test('границы допуска включительны для всех целевых возрастов, в том числе при допуске 0', () => {
  const P = '2026-12-10T10:00:00Z';
  for (const target of [24, 72, 168]) {
    for (const tol of [6, 0, 12]) {
      const lo = ms(P) + (target - tol) * H;
      const hi = ms(P) + (target + tol) * H;
      const state = (reportMs) => {
        const r = buildSnapshotCollectionPlan(withPosts([lp('x', P)], { reportAt: iso(reportMs), targetAgeHours: target, toleranceHours: tol }));
        assert.equal(r.status, 'ok');
        const c = r.counts.posts;
        return c.early ? 'early' : c.due ? 'due' : c.missed ? 'missed' : 'covered';
      };
      assert.equal(state(lo - 1), 'early', `${target}/${tol}`);
      assert.equal(state(lo), 'due', `${target}/${tol}`);
      assert.equal(state(hi), 'due', `${target}/${tol}`);
      assert.equal(state(hi + 1), 'missed', `${target}/${tol}`);
      if (tol === 0) assert.equal(lo, hi);
    }
  }
  // крайний момент задания — край допуска самого срочного поста
  const r = plan({ window: { start: '2026-12-01T00:00:00Z', end: '2026-12-21T00:00:00Z', listingComplete: true, posts: [lp('x', DUE_AT)] } });
  assert.equal(r.jobs[0].earliestDeadline, '2026-12-20T16:00:00.000Z');
});

// ───────────── Состояния и покрытие ─────────────

test('covered / early / missed / due: покрытие остаётся и после срока, счётчики образуют разбиение', () => {
  const posts = [lp('cov', '2026-12-17T08:00:00Z'), lp('covLate', '2026-12-16T00:00:00Z'), lp('early', EARLY_AT), lp('missed', MISSED_AT), lp('due', DUE_AT)];
  const history = [rec('cov', '2026-12-17T08:00:00Z', 72), rec('covLate', '2026-12-16T00:00:00Z', 72)]; // covLate: допуск давно закончился
  const r = buildSnapshotCollectionPlan(withPosts(posts, { history }));
  assert.equal(r.status, 'ok');
  const c = postsByState(r);
  assert.deepEqual([c.listed, c.covered, c.early, c.missed, c.due], [5, 2, 1, 1, 1]);
  assert.equal(c.listed, c.covered + c.early + c.missed + c.due);
  assert.equal(c.due, c.dueInJobs + c.dueInCooldown + c.dueInDeferredBudget);
  assert.equal(r.jobs.length, 1);
  assert.deepEqual(r.jobs[0].expectedPostIds, ['due']); // покрытые и early/missed в подсказку не попадают
  assert.equal(r.counts.days.dueDays, r.counts.days.cooldown + r.counts.days.deferred_budget + r.counts.days.planned);
  assert.deepEqual(r.listing, { completenessProven: false, declaredComplete: true });
});

test('снимок вне допуска покрытием не считается: по времени пост early/due/missed', () => {
  const r = buildSnapshotCollectionPlan(withPosts([lp('x', DUE_AT)], { history: [rec('x', DUE_AT, 40), rec('x', DUE_AT, 60)] })); // оба раньше начала допуска (66 ч)
  assert.equal(r.status, 'ok');
  assert.equal(postsByState(r).covered, 0);
  assert.equal(postsByState(r).due, 1);
  assert.equal(r.counts.history.retained, 2);
});

test('конфликт ближайшего момента не считается покрытием и не заменяется дальним снимком; допустима попытка до края', () => {
  const near1 = rec('x', DUE_AT, 72, m4(100));
  const near2 = rec('x', DUE_AT, 72, m4(111)); // тот же момент, другие значения
  const far = rec('x', DUE_AT, 70, m4(90)); // валидный, но дальний
  const r = buildSnapshotCollectionPlan(withPosts([lp('x', DUE_AT)], { history: [far, near1, near2] }));
  assert.equal(postsByState(r).covered, 0);
  assert.equal(postsByState(r).due, 1);
  assert.equal(postsByState(r).withNearestConflict, 1);
  assert.equal(r.jobs.length, 1);
  assert.equal(r.counts.history.conflictedKeys, 1);
  // конфликт публикации: тот же момент, те же числа, но разное publishedAt
  const a = rec('y', '2026-12-17T10:30:00Z', 72, m4(5));
  const b = { ...rec('y', '2026-12-17T10:30:00Z', 72, m4(5)), publishedAt: '2026-12-17T09:30:00Z' };
  const p = buildSnapshotCollectionPlan(withPosts([lp('y', '2026-12-17T10:30:00Z')], { history: [a, b] }));
  assert.equal(postsByState(p).covered, 0);
  assert.equal(postsByState(p).due, 1);
  assert.equal(p.jobs.length, 1);
  // единичная запись с чужим publishedAt измерением не становится
  const lone = buildSnapshotCollectionPlan(withPosts([lp('y', '2026-12-17T10:30:00Z')], { history: [b] }));
  assert.equal(postsByState(lone).covered, 0);
  // конфликт после края допуска — пост missed, не covered и без задания
  const late = buildSnapshotCollectionPlan(withPosts([lp('m', MISSED_AT)], { history: [rec('m', MISSED_AT, 72, m4(1)), rec('m', MISSED_AT, 72, m4(2))] }));
  assert.deepEqual([postsByState(late).missed, postsByState(late).withNearestConflict, late.jobs.length], [1, 1, 0]);
});

test('валидный снимок с неизвестными метриками остаётся покрытием; null не заменяется нулём', () => {
  const posts = ['k1', 'k2', 'k3', 'k4'].map((id) => lp(id, '2026-12-17T08:00:00Z'));
  const history = [
    rec('k1', '2026-12-17T08:00:00Z', 72, { views: null, likes: 5, comments: null, shares: 0 }),
    rec('k2', '2026-12-17T08:00:00Z', 72, { views: 0, likes: 0, comments: 0, shares: 0 }), // нули — известны
    rec('k3', '2026-12-17T08:00:00Z', 72, { views: null, likes: null, comments: null, shares: null }),
    rec('k4', '2026-12-17T08:00:00Z', 72, m4(50)),
  ];
  const r = buildSnapshotCollectionPlan(withPosts(posts, { history }));
  assert.equal(postsByState(r).covered, 4);
  assert.equal(postsByState(r).coveredWithUnknownMetrics, 2);
  assert.deepEqual(r.jobs, []); // покрытым новый запрос не тратится
  assert.equal(r.reasons.some((x) => x.code === 'budget_exhausted'), false);
  assert.deepEqual(codes(r), ['no_due_posts']);
});

// ───────────── UTC-дни и задания ─────────────

test('задание одно на UTC-дату публикации: часовые пояса приводятся к UTC, fromDate = toDate', () => {
  const posts = [
    lp('a', '2026-12-10T20:00:00-08:00'), // = 11.12 04:00Z
    lp('b', '2026-12-11T01:30:00+05:00'), // = 10.12 20:30Z
    lp('c', '2026-12-10T23:59:59.999Z'),
    lp('d', '2026-12-11T00:00:00Z'),
  ];
  const r = buildSnapshotCollectionPlan(withPosts(posts, { reportAt: '2026-12-12T00:00:00Z', targetAgeHours: 24, toleranceHours: 12, maxPages: 5, remainingRequests: 10 }));
  assert.equal(r.counts.posts.due, 4);
  assert.deepEqual(r.jobs.map((j) => [j.publicationDate, j.fromDate, j.toDate, j.duePostCount]), [['2026-12-10', '2026-12-10', '2026-12-10', 2], ['2026-12-11', '2026-12-11', '2026-12-11', 2]]);
  assert.deepEqual(r.jobs[0].expectedPostIds, ['b', 'c']); // по крайнему моменту, затем id
  assert.deepEqual(r.jobs.map((j) => j.estimatedMaxRequests), [2, 2]);
  assert.equal(r.counts.estimatedMaxRequests, 4);
  // группировка идёт по дате публикации, а не по времени вызова
  const later = buildSnapshotCollectionPlan(withPosts(posts.slice(0, 1), { reportAt: '2026-12-12T00:00:00Z', targetAgeHours: 24, toleranceHours: 12 }));
  assert.equal(later.jobs[0].publicationDate, '2026-12-11');
});

test('дедупликация по дню и ранний дедлайн считается только по due-публикациям дня', () => {
  const rep = '2026-12-20T00:00:00Z';
  const base = { reportAt: rep, toleranceHours: 12 }; // due: публикации 16.12 12:00 … 17.12 12:00
  const posts = [lp('A', '2026-12-16T12:00:00Z'), lp('B', '2026-12-16T20:00:00Z'), lp('C', '2026-12-17T11:00:00Z'), lp('D', '2026-12-17T08:00:00Z')];
  const history = [rec('A', '2026-12-16T12:00:00Z', 72)]; // A покрыт: его край не влияет на дедлайн дня
  const r = buildSnapshotCollectionPlan(withPosts(posts, { ...base, history }));
  assert.equal(r.jobs.length, 2);
  assert.deepEqual(r.jobs.map((j) => j.publicationDate), ['2026-12-16', '2026-12-17']);
  assert.equal(r.jobs[0].earliestDeadline, '2026-12-20T08:00:00.000Z'); // B: 16.12 20:00 + 84 ч
  assert.equal(r.jobs[0].duePostCount, 1);
  assert.equal(r.jobs[0].listedPostsOnDate, 2); // A и B на дате
  assert.deepEqual(r.jobs[1].expectedPostIds, ['D', 'C']);
  assert.deepEqual(r.jobs.map((j) => j.order), [1, 2]);
  assert.equal(r.counts.days.planned, 2);
});

test('риск неполного получения: список, покрытие дня, открытый день и более 25 известных постов', () => {
  const flagsOf = (r) => r.jobs[0].riskFlags;
  // ничего не мешает → без флагов, но и без обещаний
  const clean = buildSnapshotCollectionPlan(withPosts([lp('x', DUE_AT)]));
  assert.deepEqual([clean.jobs[0].partialOrCapacityRisk, flagsOf(clean)], [false, []]);
  assert.equal(clean.interpretation.deliveryPromised, false);
  // полнота списка независима от истории и задаётся явно
  for (const [lc, flag] of [[false, 'listing_incomplete'], [null, 'listing_completeness_unknown']]) {
    const r = buildSnapshotCollectionPlan(input({ window: { start: '2026-12-01T00:00:00Z', end: '2026-12-21T00:00:00Z', listingComplete: lc, posts: [lp('x', DUE_AT)] } }));
    assert.deepEqual(flagsOf(r), ['partial_or_capacity_risk', flag]);
    assert.equal(r.listing.declaredComplete, lc);
    assert.equal(r.listing.completenessProven, false);
  }
  // окно не покрывает весь UTC-день
  const part = buildSnapshotCollectionPlan(input({ window: { start: '2026-12-17T12:00:00Z', end: '2026-12-21T00:00:00Z', listingComplete: true, posts: [lp('x', '2026-12-17T13:00:00Z')] } }));
  assert.deepEqual(flagsOf(part), ['partial_or_capacity_risk', 'window_does_not_cover_day']);
  const partEnd = buildSnapshotCollectionPlan(input({ window: { start: '2026-12-01T00:00:00Z', end: '2026-12-17T20:00:00Z', listingComplete: true, posts: [lp('x', DUE_AT)] } }));
  assert.ok(flagsOf(partEnd).includes('window_does_not_cover_day'));
  // день ещё не закончился к reportAt
  const open = buildSnapshotCollectionPlan(withPosts([lp('x', '2026-12-10T05:00:00Z')], { reportAt: '2026-12-10T20:00:00Z', targetAgeHours: 24, toleranceHours: 12 }));
  assert.deepEqual(flagsOf(open), ['partial_or_capacity_risk', 'day_not_closed']);
  // >25 публикаций за дату: ровно 25 — без флага, 26 — флаг; подсказка не длиннее страницы
  const many = (n) => Array.from({ length: n }, (_, i) => lp('p' + String(i).padStart(2, '0'), iso(ms(DUE_AT) + i * 60_000)));
  assert.deepEqual(flagsOf(buildSnapshotCollectionPlan(withPosts(many(25)))), []);
  const big = buildSnapshotCollectionPlan(withPosts(many(26)));
  assert.deepEqual(flagsOf(big), ['partial_or_capacity_risk', 'known_posts_exceed_page']);
  assert.equal(big.jobs[0].expectedPostIds.length, 25);
  assert.equal(big.jobs[0].expectedPostIdsTruncated, true);
  assert.equal(big.jobs[0].duePostCount, 26);
  assert.ok(codes(big).includes('partial_or_capacity_risk'));
});

// ───────────── Cooldown, бюджет, nextEligibleAt ─────────────

test('cooldown: на границе пауза закончилась, за миллисекунду до — нет; соседняя дата не страдает', () => {
  const attempt = { publicationDate: '2026-12-17', attemptedAt: '2026-12-20T11:00:00Z' }; // пауза 60 мин → 12:00
  const at = (reportAt) => buildSnapshotCollectionPlan(withPosts([lp('x', DUE_AT)], { reportAt, lastAttempts: [attempt] }));
  const onBoundary = at('2026-12-20T12:00:00Z');
  assert.equal(onBoundary.jobs.length, 1);
  assert.equal(onBoundary.counts.days.cooldown, 0);
  const before = at('2026-12-20T11:59:59.999Z');
  assert.equal(before.jobs.length, 0);
  assert.deepEqual([before.counts.days.cooldown, before.counts.posts.dueInCooldown, before.counts.posts.dueInDeferredBudget], [1, 1, 0]);
  assert.deepEqual(before.skipped, [{ publicationDate: '2026-12-17', reason: 'cooldown', earliestDeadline: '2026-12-20T16:00:00.000Z', duePostCount: 1, cooldownEndsAt: '2026-12-20T12:00:00.000Z', cooldownEndsBeforeDeadline: true }]);
  assert.deepEqual([before.nextEligibleAt, before.nextEligibleBasis], ['2026-12-20T12:00:00.000Z', 'cooldown_end']);
  assert.ok(codes(before).includes('jobs_in_cooldown'));
  // пауза дольше допуска: граница известна, но после дедлайна — не обещается
  const long = buildSnapshotCollectionPlan(withPosts([lp('x', DUE_AT)], { cooldownMinutes: 1440, lastAttempts: [attempt] }));
  assert.equal(long.skipped[0].cooldownEndsBeforeDeadline, false);
  assert.deepEqual([long.nextEligibleAt, long.nextEligibleBasis], [null, null]);
  // попытка по дате без due-постов задания не создаёт и план не меняет
  const other = buildSnapshotCollectionPlan(withPosts([lp('x', DUE_AT)], { lastAttempts: [{ publicationDate: '2026-12-05', attemptedAt: '2026-12-20T11:59:00Z' }] }));
  assert.equal(other.jobs.length, 1);
});

test('бюджет 0/1/2/3/4 и maxPages: maxJobs = min(maxPages, floor(remaining/2)); отсечение по крайнему моменту', () => {
  const rep = { reportAt: '2026-12-20T00:00:00Z', toleranceHours: 12 };
  const posts = [lp('d1', '2026-12-16T13:00:00Z'), lp('d2', '2026-12-17T11:00:00Z')]; // две даты, д1 срочнее
  const run = (remainingRequests, maxPages = 10) => buildSnapshotCollectionPlan(withPosts(posts, { ...rep, remainingRequests, maxPages }));
  for (const [remaining, expectedJobs] of [[0, 0], [1, 0], [2, 1], [3, 1], [4, 2], [99, 2]]) {
    const r = run(remaining);
    assert.equal(r.jobs.length, expectedJobs, `remaining=${remaining}`);
    assert.equal(r.counts.maxJobs, Math.min(10, Math.floor(remaining / 2))); // ёмкость бюджета, а не число заданий
    assert.ok(r.counts.estimatedMaxRequests <= remaining);
    assert.equal(r.counts.estimatedMaxRequests, expectedJobs * 2);
    assert.equal(r.counts.days.dueDays, r.counts.days.planned + r.counts.days.deferred_budget + r.counts.days.cooldown);
    assert.equal(r.counts.days.deferred_budget, 2 - expectedJobs);
    if (expectedJobs === 1) assert.equal(r.jobs[0].publicationDate, '2026-12-16'); // остаётся самый срочный
    if (expectedJobs === 0) assert.ok(codes(r).includes('budget_exhausted'));
  }
  assert.equal(run(99, 1).jobs.length, 1);
  assert.equal(run(99, 0).jobs.length, 0);
  const cut = run(2);
  assert.deepEqual(cut.skipped.map((s) => [s.publicationDate, s.reason]), [['2026-12-17', 'deferred_budget']]);
  assert.equal(cut.nextEligibleAt, null); // сброс квоты не предсказывается
  // cooldown не расходует бюджет
  const cd = buildSnapshotCollectionPlan(withPosts(posts, { ...rep, remainingRequests: 2, lastAttempts: [{ publicationDate: '2026-12-16', attemptedAt: '2026-12-19T23:50:00Z' }] }));
  assert.deepEqual(cd.jobs.map((j) => j.publicationDate), ['2026-12-17']);
  assert.deepEqual(cd.skipped.map((s) => s.reason), ['cooldown']);
});

test('nextEligibleAt — только известная будущая граница: начало допуска early-поста или конец cooldown', () => {
  const early = buildSnapshotCollectionPlan(withPosts([lp('e', EARLY_AT)]));
  assert.deepEqual([early.nextEligibleAt, early.nextEligibleBasis], ['2026-12-20T14:00:00.000Z', 'early_window_start']);
  // из нескольких границ берётся ближайшая
  const mixed = buildSnapshotCollectionPlan(withPosts([lp('e', EARLY_AT), lp('x', DUE_AT)], { lastAttempts: [{ publicationDate: '2026-12-17', attemptedAt: '2026-12-20T11:30:00Z' }] }));
  assert.deepEqual([mixed.nextEligibleAt, mixed.nextEligibleBasis], ['2026-12-20T12:30:00.000Z', 'cooldown_end']);
  // нет известных будущих границ → null (missed/covered/due без паузы)
  const none = buildSnapshotCollectionPlan(withPosts([lp('m', MISSED_AT), lp('x', DUE_AT)]));
  assert.equal(none.nextEligibleAt, null);
});

// ───────────── Недопустимый вход ─────────────

test('параметры явные: каждое отсутствующее или недопустимое значение — invalid_input с одним кодом', () => {
  const cases = [
    [{ schema: 'x' }, 'schema_mismatch'], [{ reportAt: '2026-12-20' }, 'report_at_invalid'], [{ reportAt: undefined }, 'report_at_invalid'],
    [{ cutoffAt: '2026-12-21T00:00:00Z' }, 'cutoff_at_invalid'], [{ cutoffAt: undefined }, 'cutoff_at_invalid'],
    [{ maxRecords: 0 }, 'max_records_invalid'], [{ maxRecords: 10_001 }, 'max_records_invalid'], [{ maxRecords: 1.5 }, 'max_records_invalid'], [{ maxRecords: undefined }, 'max_records_invalid'],
    [{ targetAgeHours: 48 }, 'target_age_invalid'], [{ targetAgeHours: '72' }, 'target_age_invalid'], [{ targetAgeHours: undefined }, 'target_age_invalid'],
    [{ toleranceHours: 13 }, 'tolerance_invalid'], [{ toleranceHours: -1 }, 'tolerance_invalid'], [{ toleranceHours: NaN }, 'tolerance_invalid'], [{ toleranceHours: 0.33333333 }, 'tolerance_invalid'], [{ toleranceHours: undefined }, 'tolerance_invalid'],
    [{ maxPages: 11 }, 'max_pages_invalid'], [{ maxPages: -1 }, 'max_pages_invalid'], [{ maxPages: 1.5 }, 'max_pages_invalid'], [{ maxPages: undefined }, 'max_pages_invalid'],
    [{ remainingRequests: -1 }, 'remaining_requests_invalid'], [{ remainingRequests: 1.5 }, 'remaining_requests_invalid'], [{ remainingRequests: '5' }, 'remaining_requests_invalid'], [{ remainingRequests: undefined }, 'remaining_requests_invalid'],
    [{ cooldownMinutes: 0 }, 'cooldown_invalid'], [{ cooldownMinutes: 1441 }, 'cooldown_invalid'], [{ cooldownMinutes: 1.5 }, 'cooldown_invalid'], [{ cooldownMinutes: undefined }, 'cooldown_invalid'],
    [{ scope: { ...SCOPE, platform: 'instagram' } }, 'scope_invalid'], [{ scope: { ...SCOPE, workspaceId: 'a b' } }, 'scope_invalid'], [{ scope: undefined }, 'scope_invalid'],
    [{ source: { provider: 'zernio', semantics: 'canonical/1' } }, 'source_unsupported'], [{ source: undefined }, 'source_unsupported'],
    [{ window: undefined }, 'window_invalid'], [{ window: { start: '2026-12-21T00:00:00Z', end: '2026-12-01T00:00:00Z', listingComplete: true, posts: [] } }, 'window_invalid'],
    [{ window: { start: '2026-12-01T00:00:00Z', end: '2026-12-21T00:00:00Z', posts: [] } }, 'window_invalid'], // listingComplete не задан явно
    [{ window: { start: '2026-12-01T00:00:00Z', end: '2026-12-21T00:00:00Z', listingComplete: 'true', posts: [] } }, 'window_invalid'],
    [{ window: { start: '2026-12-01T00:00:00Z', end: '2026-12-21T00:00:00Z', listingComplete: true, posts: 'x' } }, 'window_invalid'],
    [{ history: 'x' }, 'history_not_array'], [{ lastAttempts: {} }, 'attempts_not_array'],
  ];
  for (const [patch, code] of cases) {
    const r = plan(patch);
    assert.equal(r.status, 'invalid_input', code + JSON.stringify(patch));
    assert.deepEqual(codes(r), [code], JSON.stringify(patch));
    assert.deepEqual([r.jobs, r.skipped, r.counts], [[], [], null]);
    assert.equal(r.listing.completenessProven, false);
  }
  for (const bad of [null, [], 'x', 5]) assert.deepEqual(codes(buildSnapshotCollectionPlan(bad)), ['input_not_object']);
  // допустимые границы параметров
  assert.equal(plan({ maxPages: 0, remainingRequests: 0, cooldownMinutes: 1, toleranceHours: 0, maxRecords: 1, cutoffAt: REPORT }).status, 'ok');
  assert.equal(plan({ maxPages: 10, cooldownMinutes: 1440, toleranceHours: 12, maxRecords: 10_000 }).status, 'ok');
});

test('список публикаций и попытки: будущее, формат, противоречия — отказ без плана и без идентификаторов', () => {
  const MARK = 'LEAKED_ID_MARKER';
  const ok = lp('x', DUE_AT);
  const listingCases = [
    [lp(MARK, '2026-12-21T00:00:00Z'), { listed_post_in_future: 1 }],
    [lp(MARK, '2026-11-30T23:59:59Z'), { listed_post_outside_window: 1 }],
    [lp(MARK, '2026-12-21T00:00:00Z'), { listed_post_in_future: 1 }],
    [lp(MARK, 'вчера'), { invalid_listed_published_at: 1 }],
    [lp(MARK, '2026-12-10T10:00:00'), { invalid_listed_published_at: 1 }],
    [lp(MARK + ' bad', DUE_AT), { invalid_listed_post_id: 1 }],
    [null, { malformed_listed_post: 1 }], ['x', { malformed_listed_post: 1 }],
  ];
  for (const [bad, details] of listingCases) {
    const r = buildSnapshotCollectionPlan(withPosts([ok, bad]));
    assert.equal(r.status, 'invalid_input');
    assert.deepEqual(codes(r), ['listing_invalid']);
    assert.deepEqual(r.details, details);
    assert.equal(r.jobs.length, 0);
    assert.equal(JSON.stringify(r).includes(MARK), false);
  }
  // дубль с противоречием — отказ; идентичный дубль схлопывается
  const conflict = buildSnapshotCollectionPlan(withPosts([lp('x', DUE_AT), lp('x', '2026-12-17T11:00:00Z')]));
  assert.deepEqual([conflict.status, conflict.details], ['invalid_input', { conflicting_listed_post: 1 }]);
  const same = buildSnapshotCollectionPlan(withPosts([lp('x', DUE_AT), lp('x', DUE_AT), lp('x', '2026-12-17T10:00:00.000Z')]));
  assert.equal(same.status, 'ok');
  assert.deepEqual([same.counts.posts.listed, same.counts.listing.identicalDuplicatesCollapsed], [1, 2]);
  // журнал попыток
  const att = (a) => buildSnapshotCollectionPlan(withPosts([ok], { lastAttempts: a }));
  const attemptCases = [
    [[{ publicationDate: '2026-02-30', attemptedAt: '2026-12-20T10:00:00Z' }], { attempt_date_invalid: 1 }],
    [[{ publicationDate: '17.12.2026', attemptedAt: '2026-12-20T10:00:00Z' }], { attempt_date_invalid: 1 }],
    [[{ publicationDate: '2026-12-17', attemptedAt: '2026-12-20T10:00:00' }], { attempted_at_invalid: 1 }],
    [[{ publicationDate: '2026-12-17', attemptedAt: '2026-12-20T12:00:00.001Z' }], { attempted_at_in_future: 1 }],
    [[{ publicationDate: '2026-12-21', attemptedAt: '2026-12-21T00:00:00Z' }], { attempt_date_in_future: 1 }],
    [[{ publicationDate: '2026-12-17', attemptedAt: '2026-12-16T23:59:59Z' }], { attempt_before_publication_date: 1 }],
    [[{ publicationDate: '2026-12-17', attemptedAt: '2026-12-20T10:00:00Z', scope: { workspaceId: MARK } }], { malformed_attempt: 1 }],
    [[null], { malformed_attempt: 1 }],
    [[{ publicationDate: '2026-12-17', attemptedAt: '2026-12-20T10:00:00Z' }, { publicationDate: '2026-12-17', attemptedAt: '2026-12-20T11:00:00Z' }], { conflicting_attempt: 1 }],
  ];
  for (const [a, details] of attemptCases) {
    const r = att(a);
    assert.equal(r.status, 'invalid_input');
    assert.deepEqual(codes(r), ['attempts_invalid']);
    assert.deepEqual(r.details, details);
    assert.equal(JSON.stringify(r).includes(MARK), false);
  }
  const dup = att([{ publicationDate: '2026-12-17', attemptedAt: '2026-12-20T10:00:00Z' }, { publicationDate: '2026-12-17', attemptedAt: '2026-12-20T10:00:00.000Z' }]);
  assert.deepEqual([dup.status, dup.counts.attempts.identicalCollapsed], ['ok', 1]);
  assert.equal(att([{ publicationDate: '2026-12-20', attemptedAt: '2026-12-20T12:00:00Z' }]).status, 'ok'); // граница: attemptedAt == reportAt
});

test('чужой scope/source и повреждённая история — отказ без плана, идентификаторы не раскрываются', () => {
  const MARK = 'FOREIGN_POST_MARKER';
  const good = rec('x', DUE_AT, 72);
  const cases = [
    [{ ...rec(MARK, DUE_AT, 72), scope: { ...SCOPE, accountRef: 'acct_other' } }, { scope_mismatch: 1 }],
    [{ ...rec(MARK, DUE_AT, 72), scope: { ...SCOPE, workspaceId: 'ws_other' } }, { scope_mismatch: 1 }],
    [{ ...rec(MARK, DUE_AT, 72), source: { provider: 'zernio', semantics: 'canonical/1' } }, { source_mismatch: 1 }],
    [{ ...rec(MARK, DUE_AT, 72), retrievedAt: 'x' }, { retrieved_at_invalid: 1 }],
    [rec(MARK, DUE_AT, 72, m4(1), { syncStatus: 'pending' }), { sync_not_synced: 1 }],
    [{ ...rec(MARK, DUE_AT, 72), retrievedAt: '2026-12-21T00:00:00Z' }, { retrieved_after_report: 1 }],
    [{ ...rec(MARK, DUE_AT, 72), metrics: { views: -1 } }, { metrics_invalid: 1 }],
  ];
  for (const [bad, details] of cases) {
    const r = buildSnapshotCollectionPlan(withPosts([lp('x', DUE_AT)], { history: [good, bad] }));
    assert.equal(r.status, 'refused');
    assert.deepEqual(codes(r), ['history_invalid']);
    assert.deepEqual(r.details, details);
    assert.deepEqual([r.jobs, r.skipped, r.counts], [[], [], null]);
    const text = JSON.stringify(r);
    for (const leak of [MARK, 'acct_other', 'ws_other']) assert.equal(text.includes(leak), false, leak);
  }
  // три разных варианта одного ключа — повреждение; превышение maxRecords — отказ
  const three = [100, 200, 300].map((n) => rec('x', DUE_AT, 72, m4(n)));
  assert.deepEqual(buildSnapshotCollectionPlan(withPosts([lp('x', DUE_AT)], { history: three })).details, { variant_limit_exceeded: 1 });
  const over = buildSnapshotCollectionPlan(withPosts([lp('x', DUE_AT)], { maxRecords: 2, history: ['a', 'b', 'c'].map((id) => rec(id, DUE_AT, 72)) }));
  assert.deepEqual([over.status, codes(over)], ['refused', ['history_over_limit']]);
  // просроченные по cutoff записи не считаются покрытием
  const expired = buildSnapshotCollectionPlan(withPosts([lp('x', DUE_AT)], { cutoffAt: '2026-12-20T10:00:01Z', history: [rec('x', DUE_AT, 72)] }));
  assert.deepEqual([expired.counts.history.expiredByCutoff, expired.counts.posts.covered, expired.counts.posts.due], [1, 0, 1]);
});

// ───────────── Объём, изоляция, детерминированность ─────────────

test('ограничение объёма: по 10 000 каждого списка допустимо и быстро, 10 001 — отказ', () => {
  const id = (i) => 'post' + i;
  const pubOf = (i) => iso(ms('2026-12-01T00:00:00Z') + i * 120_000); // 10 000 публикаций за ~14 суток
  const posts = Array.from({ length: 10_000 }, (_, i) => lp(id(i), pubOf(i)));
  const history = posts.map((p) => rec(p.postId, p.publishedAt, 72));
  const attempts = Array.from({ length: 10_000 }, (_, i) => ({ publicationDate: iso(ms('2026-12-01T00:00:00Z') + 0).slice(0, 10), attemptedAt: '2026-12-01T00:00:00Z' })).slice(0, 1);
  const started = Date.now();
  const full = buildSnapshotCollectionPlan(withPosts(posts, { maxRecords: 10_000, history, lastAttempts: attempts }));
  assert.equal(full.status, 'ok');
  assert.deepEqual([full.counts.posts.listed, full.counts.posts.covered, full.jobs.length], [10_000, 10_000, 0]);
  assert.ok(Date.now() - started < 8000, 'слишком медленно');
  const manyAttempts = Array.from({ length: 10_000 }, () => ({ publicationDate: '2026-12-01', attemptedAt: '2026-12-01T00:00:00Z' }));
  assert.equal(buildSnapshotCollectionPlan(withPosts([lp('x', DUE_AT)], { lastAttempts: manyAttempts })).counts.attempts.identicalCollapsed, 9_999);
  assert.deepEqual(codes(buildSnapshotCollectionPlan(withPosts([...posts, lp('extra', DUE_AT)]))), ['too_many_posts']);
  assert.deepEqual(codes(plan({ history: [...history, history[0]] })), ['too_many_history']);
  assert.deepEqual(codes(plan({ lastAttempts: [...manyAttempts, manyAttempts[0]] })), ['too_many_attempts']);
  // тысячи due-публикаций за одну дату: одно задание, подсказка ограничена страницей
  const dueMany = Array.from({ length: 5_000 }, (_, i) => lp('d' + i, iso(ms('2026-12-17T06:00:00Z') + i * 8_000)));
  const r = buildSnapshotCollectionPlan(withPosts(dueMany));
  assert.deepEqual([r.jobs.length, r.jobs[0].duePostCount, r.jobs[0].expectedPostIds.length, r.jobs[0].expectedPostIdsTruncated], [1, 5_000, 25, true]);
  assert.ok(r.jobs[0].riskFlags.includes('known_posts_exceed_page'));
});

test('перестановка входа даёт побайтно одинаковый план', () => {
  const posts = [lp('A', '2026-12-16T12:00:00Z'), lp('B', '2026-12-16T20:00:00Z'), lp('C', '2026-12-17T11:00:00Z'), lp('D', '2026-12-17T08:00:00Z'), lp('E', '2026-12-17T20:00:00Z')];
  const history = [rec('A', '2026-12-16T12:00:00Z', 72), rec('C', '2026-12-17T11:00:00Z', 72, m4(1)), rec('C', '2026-12-17T11:00:00Z', 72, m4(2))];
  const attempts = [{ publicationDate: '2026-12-16', attemptedAt: '2026-12-19T23:50:00Z' }, { publicationDate: '2026-12-17', attemptedAt: '2026-12-19T22:00:00Z' }];
  const base = { reportAt: '2026-12-20T00:00:00Z', toleranceHours: 12 };
  const first = JSON.stringify(buildSnapshotCollectionPlan(withPosts(posts, { ...base, history, lastAttempts: attempts })));
  const flip = (arr) => [...arr].reverse();
  const rot = (arr) => [...arr.slice(2), ...arr.slice(0, 2)];
  for (const [p, h, a] of [[flip(posts), flip(history), flip(attempts)], [rot(posts), rot(history), attempts], [posts, rot(history), flip(attempts)]]) {
    assert.equal(JSON.stringify(buildSnapshotCollectionPlan(withPosts(p, { ...base, history: h, lastAttempts: a }))), first);
  }
  const keys = withPosts(posts, { ...base, history, lastAttempts: attempts });
  keys.window.posts = keys.window.posts.map((x) => Object.fromEntries(Object.entries(x).reverse()));
  assert.equal(JSON.stringify(buildSnapshotCollectionPlan(keys)), first);
});

test('вход не изменяется, результат не делит ссылки; геттеры и загрязнённый прототип не влияют', () => {
  const g = withPosts([lp('x', DUE_AT), lp('e', EARLY_AT)], { history: [rec('x', DUE_AT, 72, m4(1)), rec('x', DUE_AT, 72, m4(2))], lastAttempts: [{ publicationDate: '2026-12-05', attemptedAt: '2026-12-20T11:30:00Z' }] });
  const before = clone(g);
  const frozenResult = buildSnapshotCollectionPlan(deepFreeze(clone(g)));
  assert.equal(frozenResult.status, 'ok');
  const r1 = buildSnapshotCollectionPlan(g);
  assert.deepEqual(clone(g), before);
  const snapshot = JSON.stringify(r1);
  g.window.posts[0].postId = 'hacked';
  g.scope.accountRef = 'other';
  assert.equal(JSON.stringify(r1), snapshot);
  r1.jobs[0].expectedPostIds.push('x');
  r1.interpretation.rules.length = 0;
  r1.parameters.maxPages = 99;
  const r2 = buildSnapshotCollectionPlan(clone(before));
  assert.equal(JSON.stringify(r2), snapshot);
  // аксессор в записи → запись недопустима, исключения нет
  const evil = {};
  Object.defineProperty(evil, 'postId', { enumerable: true, get() { throw new Error('boom'); } });
  const e = buildSnapshotCollectionPlan(withPosts([lp('x', DUE_AT), evil]));
  assert.deepEqual([e.status, e.details], ['invalid_input', { malformed_listed_post: 1 }]);
  // унаследованные поля не принимаются за собственные
  const keys = ['listingComplete', 'postId', 'publishedAt', 'window', 'attemptedAt'];
  try {
    for (const k of keys) Object.defineProperty(Object.prototype, k, { value: k === 'listingComplete' ? true : 'x', configurable: true, writable: true, enumerable: false });
    const noOwn = { ...clone(before), window: { start: '2026-12-01T00:00:00Z', end: '2026-12-21T00:00:00Z', posts: [{}] } };
    assert.deepEqual(codes(buildSnapshotCollectionPlan(noOwn)), ['window_invalid']);
    const noPosts = withPosts([{}]);
    assert.deepEqual(buildSnapshotCollectionPlan(noPosts).details, { invalid_listed_post_id: 1 });
  } finally {
    for (const k of keys) delete Object.prototype[k];
  }
  assert.equal(Object.keys(Object.prototype).length, 0);
});

// ───────────── Интеграция через принятые 006A / 006B ─────────────

test('цепочка 006B → 006A → план: сбор меняет покрытие, конфликт остаётся к повторной попытке, план не подтверждает выполнение', () => {
  const posts = [lp('p1', '2026-12-17T08:00:00Z'), lp('p2', DUE_AT), lp('p3', '2026-12-17T11:00:00Z')];
  const apply = (existing, zpage, retrievedAt) => {
    const mapped = mapZernioHistoryPage(SCOPE, zpage, retrievedAt);
    const u = buildHistoryStorageUpdate({ schema: 'ohv.analytics.history.storage.input/1', reportAt: REPORT, cutoffAt: '2026-11-01T00:00:00Z', maxRecords: 1000, scope: SCOPE, source: SRC_Z, existing, incoming: mapped.snapshots });
    assert.equal(u.status, 'ok');
    return u;
  };
  const row = (postId, publishedAt, lastUpdated, over = {}) => ({ postId, publishedAt, lastUpdated, syncStatus: 'synced', views: 100, likes: 10, comments: 2, shares: 1, ...over });
  const page = (rows) => ({ fromDate: '2026-12-17', toDate: '2026-12-17', hasMore: false, posts: rows });

  // 1) первая страница: p1 с реальным snapshotAt, p2 без snapshotAt, p3 pending
  const s1 = apply([], page([row('p1', '2026-12-17T08:00:00Z', '2026-12-20T08:30:00Z'), row('p2', DUE_AT, null), row('p3', '2026-12-17T11:00:00Z', null, { syncStatus: 'pending', views: null, likes: null, comments: null, shares: null })]), '2026-12-20T11:00:00Z');
  assert.equal(s1.records.length, 1);
  const first = buildSnapshotCollectionPlan(withPosts(posts, { history: s1.records }));
  assert.deepEqual([first.counts.posts.covered, first.counts.posts.due], [1, 2]);
  assert.deepEqual(first.jobs[0].expectedPostIds, ['p2', 'p3']);
  assert.equal(first.jobs[0].partialOrCapacityRisk, false);
  assert.equal(JSON.stringify(buildSnapshotCollectionPlan(withPosts(posts, { history: s1.records }))), JSON.stringify(first)); // план — не действие
  assert.equal(first.counts.attempts.received, 0); // план попытку не фиксирует

  // 2) после выполнения задания сервером: p2 получает реальный snapshotAt и перестаёт быть due
  const s2 = apply(s1.records, page([row('p2', DUE_AT, '2026-12-20T11:30:00Z', { views: 7 })]), '2026-12-20T11:40:00Z');
  const second = buildSnapshotCollectionPlan(withPosts(posts, { history: s2.records, lastAttempts: [{ publicationDate: '2026-12-17', attemptedAt: '2026-12-20T11:40:00Z' }] }));
  assert.deepEqual([second.counts.posts.covered, second.counts.posts.due], [2, 1]);
  assert.deepEqual([second.jobs.length, second.skipped.map((s) => s.reason)], [0, ['cooldown']]);
  assert.deepEqual([second.nextEligibleAt, second.nextEligibleBasis], ['2026-12-20T12:40:00.000Z', 'cooldown_end']);

  // 3) источник отдал другие числа под тем же snapshotAt: 006B сохраняет оба варианта, план не считает p3 покрытым
  const s3a = apply(s2.records, page([row('p3', '2026-12-17T11:00:00Z', '2026-12-20T11:45:00Z', { views: 10 })]), '2026-12-20T11:50:00Z');
  const s3b = apply(s3a.records, page([row('p3', '2026-12-17T11:00:00Z', '2026-12-20T11:45:00Z', { views: 99 })]), '2026-12-20T11:55:00Z');
  assert.equal(s3b.counts.conflicts.keysConflicted, 1);
  const third = buildSnapshotCollectionPlan(withPosts(posts, { history: s3b.records }));
  assert.deepEqual([third.counts.posts.covered, third.counts.posts.withNearestConflict, third.counts.posts.due], [2, 1, 1]);
  assert.deepEqual(third.jobs[0].expectedPostIds, ['p3']);
  assert.equal(third.jobs[0].estimatedMaxRequests, 2);
  assert.equal(third.interpretation.deliveryPromised, false);
  assert.equal(third.interpretation.autoRetry, false);
  assert.ok(third.interpretation.rules.some((x) => x.includes('не подтверждение')));
});

test('интеграция: миллисекундная граница 006A/006D и ядро согласованы на всех целевых возрастах', () => {
  const { buildSnapshotSelection } = require(path.join(OUT, 'history.js'));
  const { buildAnalyticsReport } = require(path.join(OUT, 'report.js'));
  for (const target of [24, 72, 168]) {
    for (const toleranceMs of [1, 2, 7, 1001, 3600001]) {
      const tolerance = toleranceMs / H;
      const publication = '2026-12-10T10:00:00Z';
      for (const offset of [-toleranceMs - 1, -toleranceMs, toleranceMs, toleranceMs + 1]) {
        const snapshotAt = iso(ms(publication) + target * H + offset);
        const snapshot = rec('fractional-boundary', publication, target, m4(123), { snapshotAt, retrievedAt: snapshotAt });
        const post = lp('fractional-boundary', publication);
        const x = withPosts([post], { targetAgeHours: target, toleranceHours: tolerance, history: [snapshot] });
        const plan = buildSnapshotCollectionPlan(x);
        const inWindow = Math.abs(offset) <= toleranceMs;
        assert.equal(plan.status, 'ok');
        assert.equal(plan.counts.posts.covered, inWindow ? 1 : 0);
        const sel = buildSnapshotSelection({ schema: 'ohv.analytics.history.input/1', reportAt: x.reportAt,
          scope: SCOPE, source: SRC_Z, windows: { current: x.window }, snapshots: [snapshot] },
          { targetAgeHours: target, toleranceHours: tolerance });
        assert.equal(sel.windows.current.withMeasurement, inWindow ? 1 : 0);
        const core = buildAnalyticsReport(sel.analytics.input, sel.analytics.options);
        assert.equal(core.periods.current.eligiblePostCount, inWindow ? 1 : 0);
      }
    }
  }
});

test('интеграция: строка чужого списка с дополнительным scope не превращается в ожидаемый postId', () => {
  const x = withPosts([{ ...lp('foreign-post-secret', DUE_AT), scope: { ...SCOPE, accountRef: 'foreign-acct' } }]);
  const result = buildSnapshotCollectionPlan(x);
  assert.equal(result.status, 'invalid_input');
  assert.deepEqual(result.jobs, []);
  assert.equal(JSON.stringify(result).includes('foreign-post-secret'), false);
  assert.equal(JSON.stringify(result).includes('foreign-acct'), false);
});
