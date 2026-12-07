// OHV-MCP-006B — тесты подготовки истории к хранению (синтетические данные, без сети и Redis).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

const SRC = path.join(__dirname, '..', 'lib', 'analytics');
const OUT = path.join(__dirname, '..', '.test-build', 'analytics-history-storage'); // свой каталог для параллельных запусков
fs.mkdirSync(OUT, { recursive: true });
for (const file of fs.readdirSync(SRC).filter((f) => f.endsWith('.ts'))) {
  const { outputText } = ts.transpileModule(fs.readFileSync(path.join(SRC, file), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    fileName: file,
  });
  fs.writeFileSync(path.join(OUT, file.replace(/\.ts$/, '.js')), outputText);
}
const { buildHistoryStorageUpdate, historyRecordKey } = require(path.join(OUT, 'history-storage.js'));
const { buildSnapshotSelection } = require(path.join(OUT, 'history.js'));
const { buildAnalyticsReport } = require(path.join(OUT, 'report.js'));
const { mapZernioHistoryPage } = require(path.join(OUT, 'zernio-history.js'));

// ───────────── Синтетические данные ─────────────
const H = 3_600_000;
const REPORT = '2026-12-20T00:00:00Z';
const CUTOFF = '2026-11-01T00:00:00Z';
const SCOPE = { workspaceId: 'ws1', platform: 'threads', accountRef: 'acct_A' };
const SRC_Z = { provider: 'zernio', semantics: 'zernio-threads/1' };
const iso = (ms) => new Date(ms).toISOString();
const ms = (s) => Date.parse(s);
const PUB = '2026-12-07T10:00:00Z';
const m4 = (views, likes = Math.floor(views / 10), comments = 1, shares = 0) => ({ views, likes, comments, shares });
function snap(postId, publishedAt, ageHours, metrics, extra = {}) {
  const snapshotAt = iso(ms(publishedAt) + ageHours * H);
  return { scope: SCOPE, source: SRC_Z, postId, publishedAt, snapshotAt, retrievedAt: iso(ms(snapshotAt) + H), syncStatus: 'synced', metrics, ...extra };
}
function input(over = {}) {
  return { schema: 'ohv.analytics.history.storage.input/1', reportAt: REPORT, cutoffAt: CUTOFF, maxRecords: 1000, scope: SCOPE, source: SRC_Z, existing: [], incoming: [], ...over };
}
const run = (over) => buildHistoryStorageUpdate(input(over));
const clone = (v) => JSON.parse(JSON.stringify(v));
const codes = (r) => r.reasons.map((x) => x.code);
function deepFreeze(o) {
  if (o && typeof o === 'object' && !Object.isFrozen(o)) { Object.freeze(o); Object.values(o).forEach(deepFreeze); }
  return o;
}
const sum = (o) => Object.values(o).reduce((a, b) => a + b, 0);
function partition(c) { // каждая входящая запись попадает ровно в одну категорию
  const i = c.incoming;
  return i.accepted + i.duplicate + i.conflicting + i.unusable + i.expired + i.rejected;
}
const POSTS = [['a', '2026-12-07T10:00:00Z', 100], ['b', '2026-12-08T10:00:00Z', 200], ['c', '2026-12-09T10:00:00Z', 300]];
const page = () => POSTS.map(([id, at, v]) => snap(id, at, 72, m4(v)));

// ───────────── Нормализация ─────────────

test('новая страница сохраняется в каноническом виде, совместимом с 006A', () => {
  const r = run({ incoming: page() });
  assert.equal(r.status, 'ok');
  assert.equal(r.changed, true);
  assert.equal(r.records.length, 3);
  assert.deepEqual(r.counts.incoming, { received: 3, accepted: 3, duplicate: 0, conflicting: 0, unusable: 0, expired: 0, rejected: 0, unusableReasons: {}, rejectedReasons: {} });
  assert.deepEqual(r.records[0], {
    scope: SCOPE, source: SRC_Z, postId: 'a', publishedAt: '2026-12-07T10:00:00.000Z', snapshotAt: '2026-12-10T10:00:00.000Z',
    retrievedAt: '2026-12-10T11:00:00.000Z', syncStatus: 'synced', metrics: { views: 100, likes: 10, comments: 1, shares: 0 },
  });
  assert.deepEqual(r.listing, { completenessProven: false });
  assert.equal(partition(r.counts), 3);
});

test('известный ноль сохраняется, неизвестное — null; отсутствие поля равно null', () => {
  const r = run({ incoming: [
    snap('z', PUB, 72, { views: 0, likes: 0, comments: 0, shares: 0 }),
    snap('n', PUB, 72, { views: null, likes: null, comments: null, shares: null }),
    snap('m', PUB, 72, { views: 5 }), // остальные поля отсутствуют
  ] });
  const by = Object.fromEntries(r.records.map((x) => [x.postId, x.metrics]));
  assert.deepEqual(by.z, { views: 0, likes: 0, comments: 0, shares: 0 });
  assert.ok(Object.is(by.z.views, 0));
  assert.deepEqual(by.n, { views: null, likes: null, comments: null, shares: null });
  assert.deepEqual(by.m, { views: 5, likes: null, comments: null, shares: null });
  // -0 нормализуется
  assert.ok(Object.is(run({ incoming: [snap('q', PUB, 72, { views: -0 })] }).records[0].metrics.views, 0));
});

test('некорректные метрики отвергают запись целиком, а не превращаются молча в null', () => {
  const bad = [-1, 1.5, NaN, Infinity, '5', true, {}, [], Number.MAX_SAFE_INTEGER + 2];
  const r = run({ incoming: [
    ...bad.map((v, i) => snap('b' + i, PUB, 72, { views: v })),
    snap('x1', PUB, 72, { views: 1, reposts: 3 }), // reposts — не семантика zernio-threads/1
    snap('x2', PUB, 72, { views: 1, replies: 3 }),
    snap('x3', PUB, 72, null),
    snap('x4', PUB, 72, 'метрики'),
  ] });
  assert.equal(r.records.length, 0);
  assert.equal(r.counts.incoming.rejectedReasons.metrics_invalid, bad.length + 4);
  assert.equal(r.changed, false);
});

test('составной ключ: однозначен и строится только из проверенных полей', () => {
  const base = snap('p1', PUB, 72, m4(1));
  const k = historyRecordKey(base);
  assert.equal(typeof k, 'string');
  const variants = [
    { ...base, scope: { ...SCOPE, workspaceId: 'ws2' } }, { ...base, scope: { ...SCOPE, accountRef: 'acct_B' } },
    { ...base, postId: 'p2' }, { ...base, snapshotAt: iso(ms(base.snapshotAt) + 1) },
    { ...base, source: { provider: 'zernio', semantics: 'canonical/1' } }, { ...base, source: { provider: 'other', semantics: 'zernio-threads/1' } },
    { ...base, scope: { ...SCOPE, workspaceId: 'ws1:acct_A', accountRef: 'x' } },
  ];
  const keys = variants.map(historyRecordKey).filter(Boolean);
  assert.equal(new Set([k, ...keys]).size, 1 + keys.length); // все различны (источники вне zernio ключа не получают)
  assert.equal(historyRecordKey(variants[4]), null);
  assert.equal(historyRecordKey(variants[5]), null);
  // ключи не склеиваются на разделителях
  const a = historyRecordKey({ ...base, scope: { ...SCOPE, workspaceId: 'a', accountRef: 'b:c' } });
  const b = historyRecordKey({ ...base, scope: { ...SCOPE, workspaceId: 'a:1', accountRef: 'b' } });
  assert.notEqual(a, b);
  // непроверенный ввод ключа не получает
  for (const bad of [null, 'x', {}, { ...base, postId: 'a|b' }, { ...base, postId: '' }, { ...base, snapshotAt: null }, { ...base, snapshotAt: 'вчера' }, { ...base, scope: { ...SCOPE, platform: 'instagram' } }]) {
    assert.equal(historyRecordKey(bad), null);
  }
  // ключ не зависит от метрик и от retrievedAt
  assert.equal(historyRecordKey({ ...base, metrics: m4(999), retrievedAt: '2026-12-19T00:00:00Z' }), k);
});

// ───────────── Непригодные записи и время ─────────────

test('pending, unavailable и неизвестный snapshotAt не хранятся и не подменяются временем чтения', () => {
  const r = run({ incoming: [
    snap('p', PUB, 72, m4(1), { syncStatus: 'pending' }),
    snap('u', PUB, 72, m4(1), { syncStatus: 'unavailable' }),
    snap('k', PUB, 72, m4(1), { snapshotAt: null }),
    snap('k2', PUB, 72, m4(1), { snapshotAt: undefined, retrievedAt: '2026-12-11T00:00:00Z' }),
  ] });
  assert.equal(r.records.length, 0);
  assert.equal(r.counts.incoming.unusable, 4);
  assert.deepEqual(r.counts.incoming.unusableReasons, { sync_not_synced: 2, snapshot_at_unknown: 2 });
  assert.equal(r.changed, false);
  assert.equal(r.status, 'ok');
});

test('недопустимое время: каждое нарушение цепочки и формата названо отдельно', () => {
  const b = snap('x', PUB, 72, m4(1)); // snapshotAt 10.12 10:00, retrievedAt 11:00
  const cases = [
    [{ snapshotAt: 'вчера' }, 'snapshot_at_invalid'], [{ snapshotAt: '2026-12-10T10:00:00' }, 'snapshot_at_invalid'],
    [{ snapshotAt: '2026-02-30T10:00:00Z' }, 'snapshot_at_invalid'], [{ snapshotAt: 1700000000 }, 'snapshot_at_invalid'],
    [{ retrievedAt: 'x' }, 'retrieved_at_invalid'], [{ retrievedAt: undefined }, 'retrieved_at_invalid'],
    [{ publishedAt: 'x' }, 'published_at_invalid'],
    [{ snapshotAt: '2026-12-07T09:00:00Z', retrievedAt: '2026-12-07T09:30:00Z' }, 'snapshot_before_published'],
    [{ snapshotAt: '2026-12-21T00:00:00Z', retrievedAt: '2026-12-21T01:00:00Z' }, 'snapshot_in_future'],
    [{ retrievedAt: '2026-12-10T09:00:00Z' }, 'retrieved_before_snapshot'],
    [{ retrievedAt: '2026-12-21T00:00:00Z' }, 'retrieved_after_report'],
    [{ syncStatus: 'ok' }, 'sync_status_invalid'], [{ syncStatus: undefined }, 'sync_status_invalid'],
  ];
  for (const [patch, code] of cases) {
    const r = run({ incoming: [{ ...b, ...patch }] });
    assert.deepEqual(r.counts.incoming.rejectedReasons, { [code]: 1 }, code);
    assert.equal(r.records.length, 0);
  }
  // границы допустимы: published = snapshot = retrieved = report
  const edge = run({ incoming: [{ ...b, publishedAt: REPORT, snapshotAt: REPORT, retrievedAt: REPORT }] });
  assert.equal(edge.records.length, 1);
});

// ───────────── Изоляция ─────────────

test('чужие workspace, аккаунт, платформа и источник отвергаются; идентификаторы не раскрываются', () => {
  const FOREIGN = 'FOREIGN_POST_ID_77';
  const r = run({ incoming: [
    snap(FOREIGN, PUB, 72, m4(1), { scope: { ...SCOPE, workspaceId: 'ws_other' } }),
    snap(FOREIGN, PUB, 72, m4(1), { scope: { ...SCOPE, accountRef: 'acct_other' } }),
    snap(FOREIGN, PUB, 72, m4(1), { scope: { ...SCOPE, platform: 'instagram' } }),
    snap(FOREIGN, PUB, 72, m4(1), { scope: undefined }),
    snap(FOREIGN, PUB, 72, m4(1), { source: { provider: 'zernio', semantics: 'canonical/1' } }),
    snap(FOREIGN, PUB, 72, m4(1), { source: { provider: 'other', semantics: 'zernio-threads/1' } }),
    snap(FOREIGN, PUB, 72, m4(1), { source: undefined }),
    snap('mine', PUB, 72, m4(1)),
  ] });
  assert.deepEqual(r.counts.incoming.rejectedReasons, { scope_mismatch: 4, source_mismatch: 3 });
  assert.deepEqual(r.records.map((x) => x.postId), ['mine']);
  const text = JSON.stringify(r);
  for (const leak of [FOREIGN, 'ws_other', 'acct_other', 'instagram']) assert.equal(text.includes(leak), false, leak);
  // вход самой операции с чужим источником — отказ
  assert.deepEqual(codes(run({ source: { provider: 'zernio', semantics: 'canonical/1' } })), ['source_unsupported']);
});

test('имеющиеся записи чужого scope или источника, а также повреждённые — отказ без раскрытия идентификаторов', () => {
  const FOREIGN = 'FOREIGN_EXISTING_ID';
  const existing = [snap('ok', PUB, 72, m4(1)), snap(FOREIGN, PUB, 72, m4(1), { scope: { ...SCOPE, accountRef: 'acct_other' } }), snap('p', PUB, 72, m4(1), { syncStatus: 'pending' }), { ...snap('t', PUB, 72, m4(1)), retrievedAt: 'x' }];
  const r = run({ existing, incoming: page() });
  assert.equal(r.status, 'refused');
  assert.deepEqual(codes(r), ['existing_records_invalid']);
  assert.equal(r.records, null);
  assert.deepEqual(r.existingInvalid, { retrieved_at_invalid: 1, scope_mismatch: 1, sync_not_synced: 1 });
  const text = JSON.stringify(r);
  assert.equal(text.includes(FOREIGN), false);
  assert.equal(text.includes('acct_other'), false);
  // возврат назад по времени: запись «из будущего» относительно reportAt тоже отказ
  const future = run({ existing: [snap('f', PUB, 72, m4(1), { retrievedAt: '2026-12-21T00:00:00Z' })] });
  assert.equal(future.status, 'refused');
});

// ───────────── Повторы ─────────────

test('идентичный повтор не раздувает историю и не обновляет чтение', () => {
  const first = run({ incoming: page() });
  const later = page().map((s) => ({ ...s, retrievedAt: '2026-12-18T00:00:00Z' })); // повторное чтение позже
  const again = run({ existing: first.records, incoming: later });
  assert.equal(again.counts.incoming.duplicate, 3);
  assert.equal(again.counts.incoming.accepted, 0);
  assert.equal(again.counts.retrievedAtLowered, 0);
  assert.equal(again.changed, false);
  assert.deepEqual(again.records, first.records); // retrievedAt прежний, возраст измерения не освежён
  // многократный повтор — то же состояние
  let state = first.records;
  for (let i = 0; i < 5; i++) state = run({ existing: state, incoming: page() }).records;
  assert.deepEqual(state, first.records);
});

test('более раннее чтение понижает retrievedAt: итог не зависит от порядка поступления', () => {
  const late = [snap('a', PUB, 72, m4(100), { retrievedAt: '2026-12-15T00:00:00Z' })];
  const early = [snap('a', PUB, 72, m4(100), { retrievedAt: '2026-12-11T00:00:00Z' })];
  const ab = run({ existing: run({ incoming: late }).records, incoming: early });
  const ba = run({ existing: run({ incoming: early }).records, incoming: late });
  assert.deepEqual(ab.records, ba.records);
  assert.equal(ab.records[0].retrievedAt, '2026-12-11T00:00:00.000Z');
  assert.equal(ab.counts.retrievedAtLowered, 1);
  assert.equal(ab.counts.incoming.duplicate, 1);
  assert.equal(ab.changed, true);
  assert.equal(ba.changed, false);
  // копии внутри одной страницы: одна принята, остальные повторы
  const copies = run({ incoming: [late[0], early[0], { ...late[0] }] });
  assert.deepEqual([copies.counts.incoming.accepted, copies.counts.incoming.duplicate], [1, 2]);
  assert.equal(copies.records[0].retrievedAt, '2026-12-11T00:00:00.000Z');
});

test('идентичные повторы среди имеющихся записей схлопываются и учитываются', () => {
  const dup = snap('a', PUB, 72, m4(100));
  const r = run({ existing: [dup, { ...dup, retrievedAt: '2026-12-12T00:00:00Z' }, { ...dup }] });
  assert.equal(r.records.length, 1);
  assert.equal(r.counts.existing.identicalCollapsed, 2);
  assert.equal(r.changed, true);
  assert.equal(r.records[0].retrievedAt, '2026-12-10T11:00:00.000Z');
});

// ───────────── Конфликты ─────────────

test('конфликт: оба варианта сохраняются, перезаписи нет; 006A не выбирает измерение', () => {
  const a = snap('a', PUB, 72, m4(100));
  const b = snap('a', PUB, 72, m4(111));
  const r = run({ incoming: [a, b, snap('ok1', PUB, 72, m4(5)), snap('ok2', '2026-12-08T10:00:00Z', 72, m4(6))] });
  assert.equal(r.records.filter((x) => x.postId === 'a').length, 2);
  assert.deepEqual([r.counts.incoming.accepted, r.counts.incoming.conflicting], [2, 2]);
  assert.deepEqual(r.counts.conflicts, { keysConflicted: 1, keysNewlyConflicted: 1, variantsNotStored: 0 });
  assert.ok(codes(r).includes('conflicts_present'));
  const sel = buildSnapshotSelection({
    schema: 'ohv.analytics.history.input/1', reportAt: REPORT, scope: SCOPE, source: SRC_Z,
    windows: { current: { start: '2026-12-07T00:00:00Z', end: '2026-12-14T00:00:00Z', listingComplete: true, posts: [{ postId: 'a', publishedAt: PUB }, { postId: 'ok1', publishedAt: PUB }, { postId: 'ok2', publishedAt: '2026-12-08T10:00:00Z' }] } },
    snapshots: r.records,
  });
  const post = (id) => sel.posts.find((p) => p.postId === id);
  assert.equal(post('a').status, 'no_measurement');
  assert.equal(post('a').reason, 'conflicting_snapshot');
  assert.equal(post('ok1').status, 'selected');
  assert.equal(sel.analytics.input.posts.some((p) => p.id === 'a'), false);
});

test('конфликт не разрешается повторным чтением, более поздним чтением или другим порядком', () => {
  const a = snap('a', PUB, 72, m4(100));
  const b = snap('a', PUB, 72, m4(111), { retrievedAt: '2026-12-19T00:00:00Z' }); // новее по чтению
  const stored = run({ incoming: [a, b] }).records;
  for (const incoming of [[a], [b], [a, b], [b, a]]) {
    const r = run({ existing: stored, incoming });
    assert.equal(r.records.length, 2);
    assert.equal(r.counts.incoming.duplicate, incoming.length);
    assert.equal(r.counts.conflicts.keysConflicted, 1);
    assert.equal(r.changed, false);
  }
  // порядок: сначала b, потом a — то же состояние
  const ab = run({ existing: run({ incoming: [a] }).records, incoming: [b] });
  const ba = run({ existing: run({ incoming: [b] }).records, incoming: [a] });
  assert.deepEqual(ab.records, ba.records);
  assert.equal(ab.counts.incoming.conflicting, 1);
  assert.equal(ab.counts.conflicts.keysNewlyConflicted, 1);
});

test('более двух вариантов: хранятся два наименьших по канонической записи, остальные считаются, конфликт виден', () => {
  const v = (n) => snap('a', PUB, 72, m4(n));
  const r = run({ incoming: [v(300), v(100), v(200)] });
  assert.deepEqual(r.records.map((x) => x.metrics.views), [100, 200]);
  assert.deepEqual([r.counts.incoming.conflicting, r.counts.conflicts.variantsNotStored, r.counts.conflicts.keysConflicted], [3, 1, 1]);
  assert.equal(r.status, 'ok');
  // перестановка входа не меняет результат
  assert.equal(JSON.stringify(run({ incoming: [v(200), v(300), v(100)] })), JSON.stringify(r));
  // уже сохранённые два варианта не вытесняются новым третьим; конфликт остаётся
  const third = run({ existing: r.records, incoming: [v(50)] });
  assert.deepEqual(third.records, r.records);
  assert.deepEqual([third.counts.incoming.conflicting, third.counts.conflicts.variantsNotStored, third.changed], [1, 1, false]);
  // существующий один вариант + два новых: сохраняется один новый (наименьший), конфликт есть
  const mixed = run({ existing: run({ incoming: [v(500)] }).records, incoming: [v(900), v(700)] });
  assert.deepEqual(mixed.records.map((x) => x.metrics.views), [500, 700]);
  assert.equal(mixed.counts.conflicts.variantsNotStored, 1);
  // ядро видит конфликт при любом числе вариантов
  const sel = buildSnapshotSelection({
    schema: 'ohv.analytics.history.input/1', reportAt: REPORT, scope: SCOPE, source: SRC_Z,
    windows: { current: { start: '2026-12-07T00:00:00Z', end: '2026-12-14T00:00:00Z', listingComplete: true, posts: [{ postId: 'a', publishedAt: PUB }] } },
    snapshots: r.records,
  });
  assert.equal(sel.posts[0].reason, 'conflicting_snapshot');
});

test('ноль и null — разные значения: конфликт; одно и то же значение с явным null и без поля — повтор', () => {
  const zero = snap('a', PUB, 72, { views: 0, likes: 0, comments: 0, shares: 0 });
  const nul = snap('a', PUB, 72, { views: null, likes: 0, comments: 0, shares: 0 });
  assert.equal(run({ incoming: [zero, nul] }).counts.conflicts.keysConflicted, 1);
  const explicit = snap('b', PUB, 72, { views: 5, likes: null, comments: null, shares: null });
  const absent = snap('b', PUB, 72, { views: 5 });
  const r = run({ incoming: [explicit, absent] });
  assert.deepEqual([r.records.length, r.counts.incoming.duplicate], [1, 1]);
  // разное publishedAt при том же snapshotAt — тоже отдельный вариант (арбитр — независимый список публикаций в 006A)
  const pubDiff = run({ incoming: [snap('c', PUB, 72, m4(1)), { ...snap('c', PUB, 72, m4(1)), publishedAt: '2026-12-07T09:00:00Z' }] });
  assert.equal(pubDiff.records.length, 2);
});

// ───────────── Удержание и объём ─────────────

test('граница cutoff: snapshotAt == cutoff сохраняется, раньше — просрочен и не возвращается', () => {
  const cutoff = '2026-12-09T10:00:00Z';
  const at = (id, offsetMs) => snap(id, '2026-12-07T10:00:00Z', 48, m4(1), { snapshotAt: iso(ms(cutoff) + offsetMs), retrievedAt: iso(ms(cutoff) + offsetMs + 1000) });
  const r = run({ cutoffAt: cutoff, incoming: [at('on', 0), at('before', -1), at('after', 1)] });
  assert.deepEqual(r.records.map((x) => x.postId).sort(), ['after', 'on']);
  assert.equal(r.counts.incoming.expired, 1);
  assert.equal(partition(r.counts), 3);
  assert.equal(r.retention.cutoffAt, '2026-12-09T10:00:00.000Z');
  // имеющиеся просроченные отсеиваются явно и не попадают в результат
  const ex = run({ cutoffAt: cutoff, existing: [at('on', 0), at('before', -1), at('before2', -86_400_000)], incoming: [] });
  assert.deepEqual(ex.records.map((x) => x.postId), ['on']);
  assert.deepEqual([ex.counts.existing.expired, ex.counts.existing.retained, ex.changed], [2, 1, true]);
  // просроченный снимок 006A измерением не сделает: его нет в результате
  assert.equal(JSON.stringify(ex.records).includes('before'), false);
  // cutoff обязателен, не позже reportAt, без подстановки
  for (const bad of [undefined, 'x', '2026-12-21T00:00:00Z', null, 5]) assert.deepEqual(codes(run({ cutoffAt: bad })), ['cutoff_at_invalid']);
  assert.equal(run({ cutoffAt: REPORT }).status, 'ok');
});

test('лимит записей: превышение — отказ целиком, без частичного результата; граница допустима', () => {
  const existing = run({ incoming: page() }).records; // 3 записи
  const extra = [snap('d', '2026-12-10T10:00:00Z', 72, m4(1)), snap('e', '2026-12-10T11:00:00Z', 72, m4(1))];
  const over = run({ maxRecords: 4, existing, incoming: extra });
  assert.equal(over.status, 'refused');
  assert.deepEqual(codes(over), ['record_limit_exceeded']);
  assert.equal(over.records, null);
  assert.equal(over.changed, false);
  assert.deepEqual(over.limits, { maxRecords: 4, recordsAfterExpiry: 3, recordsWouldBe: 5 });
  assert.equal(over.counts.incoming.accepted, 2); // что произошло бы — видно, но не применено
  const exact = run({ maxRecords: 5, existing, incoming: extra });
  assert.equal(exact.status, 'ok');
  assert.equal(exact.records.length, 5);
  // отсев просроченных освобождает место до проверки лимита
  const old = snap('old', '2026-10-01T00:00:00Z', 72, m4(1), { retrievedAt: '2026-10-05T00:00:00Z' });
  assert.equal(run({ maxRecords: 4, existing: [...existing, old], incoming: [extra[0]] }).status, 'ok');
  // конфликт не скрывается усечением: вариант либо сохранён, либо отказ целиком
  const conflict = run({ maxRecords: 1, incoming: [snap('a', PUB, 72, m4(1)), snap('a', PUB, 72, m4(2))] });
  assert.equal(conflict.status, 'refused');
  assert.equal(conflict.records, null);
  // maxRecords явный и в допустимых пределах
  for (const bad of [undefined, 0, -1, 1.5, 10_001, '5', NaN]) assert.deepEqual(codes(run({ maxRecords: bad })), ['max_records_invalid']);
});

test('10 000 записей: быстро, детерминированно; на границе лимита страница принимается, сверх — отказ', () => {
  const mk = (i) => snap('post' + i, '2026-12-07T10:00:00Z', 72, m4(i), { snapshotAt: iso(ms('2026-12-10T10:00:00Z') + (i % 50) * 60_000), retrievedAt: iso(ms('2026-12-10T10:00:00Z') + 3_600_000) });
  const full = Array.from({ length: 10_000 }, (_, i) => mk(i));
  const started = Date.now();
  const same = run({ maxRecords: 10_000, existing: full, incoming: [full[0], full[1]] });
  assert.equal(same.status, 'ok');
  assert.equal(same.records.length, 10_000);
  assert.equal(same.counts.incoming.duplicate, 2);
  assert.equal(same.changed, false);
  assert.ok(Date.now() - started < 5000, 'слишком медленно');
  const room = run({ maxRecords: 10_000, existing: full.slice(0, 9_975), incoming: full.slice(9_975, 10_000) });
  assert.equal(room.status, 'ok');
  assert.deepEqual(room.records.length, 10_000);
  assert.equal(room.counts.incoming.accepted, 25);
  const refused = run({ maxRecords: 10_000, existing: full, incoming: [mk(20_000)] });
  assert.equal(refused.status, 'refused');
  assert.equal(refused.limits.recordsWouldBe, 10_001);
  assert.deepEqual(codes(run({ existing: [...full, full[0]] })), ['too_many_existing']);
  assert.deepEqual(codes(run({ incoming: Array.from({ length: 26 }, (_, i) => mk(i)) })), ['too_many_incoming']);
  assert.equal(run({ incoming: Array.from({ length: 25 }, (_, i) => mk(i)) }).status, 'ok');
});

test('10 000 одинаковых имеющихся строк не раздувают результат', () => {
  const dup = snap('a', PUB, 72, m4(100));
  const r = run({ maxRecords: 5, existing: Array.from({ length: 10_000 }, () => dup) });
  assert.equal(r.status, 'ok');
  assert.equal(r.records.length, 1);
  assert.equal(r.counts.existing.identicalCollapsed, 9_999);
});

test('имеющийся ключ с тремя разными вариантами — повреждение, отказ', () => {
  const r = run({ existing: [100, 200, 300].map((n) => snap('a', PUB, 72, m4(n))) });
  assert.equal(r.status, 'refused');
  assert.deepEqual(r.existingInvalid, { variant_limit_exceeded: 1 });
});

// ───────────── Вход, изоляция данных, детерминированность ─────────────

test('нераспознанный вход — invalid_input с одним кодом, без records', () => {
  const g = input({ incoming: page() });
  const cases = [
    [null, 'input_not_object'], [[], 'input_not_object'], [{ ...g, schema: 'x' }, 'schema_mismatch'],
    [{ ...g, reportAt: '2026-12-20' }, 'report_at_invalid'], [{ ...g, scope: { ...SCOPE, platform: 'instagram' } }, 'scope_invalid'],
    [{ ...g, scope: { ...SCOPE, workspaceId: 'a b' } }, 'scope_invalid'], [{ ...g, existing: 'x' }, 'existing_not_array'], [{ ...g, incoming: {} }, 'incoming_not_array'],
  ];
  for (const [bad, code] of cases) {
    const r = buildHistoryStorageUpdate(bad);
    assert.equal(r.status, 'invalid_input', code);
    assert.deepEqual(codes(r), [code]);
    assert.equal(r.records, null);
    assert.equal(r.counts, null);
    assert.deepEqual(r.listing, { completenessProven: false });
  }
});

test('вход не изменяется и может быть заморожен; результат не делит ссылки с входом', () => {
  const g = input({ existing: run({ incoming: page() }).records, incoming: [snap('a', PUB, 72, m4(111)), snap('n', PUB, 72, m4(1))] });
  const before = clone(g);
  const r1 = buildHistoryStorageUpdate(deepFreeze(clone(g)));
  assert.deepEqual(clone(deepFreeze(clone(g))), before);
  const snapshot = JSON.stringify(r1);
  g.existing[0].metrics.views = 999999;
  g.scope.accountRef = 'other';
  assert.equal(JSON.stringify(r1), snapshot);
  r1.records[0].metrics.views = -1;
  r1.records[0].scope.workspaceId = 'hacked';
  const r2 = buildHistoryStorageUpdate(input({ existing: run({ incoming: page() }).records, incoming: [snap('n', PUB, 72, m4(1))] }));
  assert.equal(r2.records[0].metrics.views, 100);
  assert.equal(r2.records[0].scope.workspaceId, 'ws1');
});

test('перестановки существующих и новых записей дают побайтно одинаковый результат', () => {
  const existing = run({ incoming: [...page(), snap('a', PUB, 72, m4(111)), snap('a', PUB, 72, m4(100), { retrievedAt: '2026-12-14T00:00:00Z' })] }).records;
  const incoming = [snap('a', PUB, 72, m4(100)), snap('b', '2026-12-08T10:00:00Z', 72, m4(222)), snap('c', '2026-12-09T10:00:00Z', 72, m4(300), { retrievedAt: '2026-12-10T10:30:00Z' }), snap('d', PUB, 72, m4(1)), snap('d', PUB, 72, m4(2)), snap('d', PUB, 72, m4(3)), snap('p', PUB, 72, m4(1), { syncStatus: 'pending' }), snap('bad', PUB, 72, m4(1), { retrievedAt: 'x' })];
  const first = JSON.stringify(run({ existing, incoming }));
  for (const [e, i] of [[[...existing].reverse(), [...incoming].reverse()], [existing, [...incoming.slice(3), ...incoming.slice(0, 3)]], [[...existing.slice(2), ...existing.slice(0, 2)], incoming]]) {
    assert.equal(JSON.stringify(run({ existing: e, incoming: i })), first);
  }
  assert.equal(JSON.stringify(run({ existing: existing.map((x) => Object.fromEntries(Object.entries(x).reverse())), incoming })), first);
  assert.equal(partition(JSON.parse(first).counts), incoming.length);
});

test('геттеры, загрязнённый прототип и опасные идентификаторы не ломают модуль', () => {
  const evil = {};
  Object.defineProperty(evil, 'scope', { enumerable: true, get() { throw new Error('boom'); } });
  const r = run({ incoming: [evil, snap('__proto__', PUB, 72, m4(1)), snap('constructor', PUB, 72, m4(2)), snap('ok', PUB, 72, m4(3))] });
  assert.equal(r.counts.incoming.rejectedReasons.malformed_record, 1);
  assert.deepEqual(r.records.map((x) => x.postId).sort(), ['__proto__', 'constructor', 'ok']);
  assert.equal({}.views, undefined);
  assert.equal(Object.keys(Object.prototype).length, 0);
  const keys = ['syncStatus', 'snapshotAt', 'retrievedAt', 'metrics', 'source', 'scope'];
  try {
    for (const k of keys) Object.defineProperty(Object.prototype, k, { value: k === 'syncStatus' ? 'synced' : { workspaceId: 'ws1', platform: 'threads', accountRef: 'acct_A', provider: 'zernio', semantics: 'zernio-threads/1' }, configurable: true, writable: true, enumerable: false });
    const bare = run({ incoming: [{ postId: 'x', publishedAt: PUB }] });
    assert.deepEqual(bare.counts.incoming.rejectedReasons, { scope_mismatch: 1 });
    assert.equal(bare.records.length, 0);
  } finally {
    for (const k of keys) delete Object.prototype[k];
  }
  for (const bad of ['a|b', 'a b', '', 'x'.repeat(129), 'п']) assert.equal(run({ incoming: [snap(bad, PUB, 72, m4(1))] }).counts.incoming.rejectedReasons.invalid_post_id, 1);
});

// ───────────── Интеграция с 006A и ядром ─────────────

function selectFrom(records, listingComplete = null) {
  return buildSnapshotSelection({
    schema: 'ohv.analytics.history.input/1', reportAt: REPORT, scope: SCOPE, source: SRC_Z,
    windows: {
      current: { start: '2026-12-07T00:00:00Z', end: '2026-12-14T00:00:00Z', listingComplete, posts: POSTS.map(([id, at]) => ({ postId: id, publishedAt: at })) },
    },
    snapshots: records,
  });
}

test('повтор не меняет статистику выбора; конфликт блокирует только свой пост; страница не доказывает полноту списка', () => {
  const once = run({ incoming: page() });
  const many = run({ existing: run({ existing: once.records, incoming: page() }).records, incoming: [...page(), ...page()] });
  assert.equal(JSON.stringify(selectFrom(many.records)), JSON.stringify(selectFrom(once.records)));
  const sel = selectFrom(once.records);
  assert.equal(sel.windows.current.withMeasurement, 3);
  assert.deepEqual(sel.windows.current.metrics.views, { known: 3, unknown: 0, zero: 0 });
  // наличие 3 снимков у 3 публикаций не делает список полным
  assert.equal(sel.windows.current.listingComplete, null);
  assert.equal(sel.windows.current.effectiveListingComplete, null);
  assert.ok(sel.reasons.some((x) => x.code === 'listing_completeness_unknown'));
  // изменённые числа при том же snapshotAt: пост без измерения, остальные не затронуты, ядру он не передаётся
  const conflicted = run({ existing: once.records, incoming: [snap('b', '2026-12-08T10:00:00Z', 72, m4(999))] });
  assert.equal(conflicted.counts.incoming.conflicting, 1);
  const s2 = selectFrom(conflicted.records, true);
  assert.equal(s2.posts.find((p) => p.postId === 'b').reason, 'conflicting_snapshot');
  assert.equal(s2.windows.current.withMeasurement, 2);
  assert.equal(s2.windows.current.effectiveListingComplete, false);
  const core = buildAnalyticsReport(s2.analytics.input, s2.analytics.options);
  assert.equal(core.periods.current.postCount, 2);
  assert.equal(core.intake.accepted, 2);
  // потеря чтения не создаёт 0: pending-запись вообще не хранится
  const withPending = run({ existing: once.records, incoming: [snap('b', '2026-12-08T10:00:00Z', 72, { views: null, likes: null, comments: null, shares: null }, { syncStatus: 'pending' })] });
  assert.equal(JSON.stringify(withPending.records), JSON.stringify(once.records));
});

test('цепочка с адаптером Zernio: mapZernioHistoryPage → хранение → выбор; просроченное измерением не становится', () => {
  const zpage = {
    fromDate: '2026-12-07', toDate: '2026-12-13', hasMore: false,
    posts: [
      { postId: 'a', publishedAt: PUB, lastUpdated: '2026-12-10T10:00:00Z', syncStatus: 'synced', views: 100, likes: 10, comments: 2, shares: 1 },
      { postId: 'b', publishedAt: '2026-12-08T10:00:00Z', lastUpdated: null, syncStatus: 'synced', views: 50, likes: 5, comments: 0, shares: 0 },
      { postId: 'c', publishedAt: '2026-12-09T10:00:00Z', lastUpdated: null, syncStatus: 'pending', views: null, likes: null, comments: null, shares: null },
    ],
  };
  const mapped = mapZernioHistoryPage(SCOPE, zpage, '2026-12-14T00:00:00Z');
  const r = run({ incoming: mapped.snapshots });
  assert.equal(r.status, 'ok');
  assert.deepEqual(r.records.map((x) => x.postId), ['a']);
  assert.deepEqual([r.counts.incoming.accepted, r.counts.incoming.unusable], [1, 2]);
  assert.deepEqual(r.counts.incoming.unusableReasons, { sync_not_synced: 1, snapshot_at_unknown: 1 });
  assert.equal(r.records[0].retrievedAt, '2026-12-14T00:00:00.000Z'); // чтение отдельно от snapshotAt
  assert.equal(r.records[0].snapshotAt, '2026-12-10T10:00:00.000Z');
  // тот же пост со снимком, просроченным по cutoff, измерением не становится
  const expired = run({ cutoffAt: '2026-12-11T00:00:00Z', existing: r.records });
  assert.equal(expired.records.length, 0);
  assert.equal(expired.counts.existing.expired, 1);
  const sel = selectFrom(expired.records);
  assert.equal(sel.windows.current.withMeasurement, 0);
  assert.equal(sel.analytics.input.posts.length, 0);
});

// Integrator regression: stored conflict includes publication time as well as metrics.
test('same snapshotAt but different publishedAt remains conflicted even if one row matches the listing', () => {
  const best = page()[0];
  const farther = snap('a', PUB, 75, m4(120));
  for (const metrics of [best.metrics, m4(999)]) {
    const alternative = { ...best, publishedAt: iso(ms(PUB) + H), metrics };
    const merged = run({ incoming: [best, alternative, farther, ...page().slice(1)] });
    assert.equal(merged.counts.conflicts.keysConflicted, 1);
    const selection = selectFrom(merged.records, true);
    const post = selection.posts.find(p => p.postId === 'a');
    assert.equal(post.status, 'no_measurement');
    assert.equal(post.reason, 'conflicting_snapshot');
    assert.equal(selection.analytics.input.posts.some(p => p.id === 'a'), false);
  }
});

test('one mismatched publication record, or a foreign alternative, does not suppress a valid snapshot', () => {
  const best = page()[0];
  const wrong = { ...best, publishedAt: iso(ms(PUB) + H) };
  const farther = snap('a', PUB, 75, m4(120));
  const select = records => selectFrom(records, true).posts.find(p => p.postId === 'a');
  assert.equal(select([wrong, farther]).selected.snapshotAt, farther.snapshotAt);
  assert.equal(select([best, { ...wrong, scope: { ...SCOPE, workspaceId: 'foreign' } }]).selected.snapshotAt, best.snapshotAt);
  const twoWrong = [wrong, { ...wrong, publishedAt: iso(ms(PUB) + 2 * H) }, farther];
  assert.equal(select(twoWrong).reason, 'conflicting_snapshot');
});

test('over-variant stored key is invalid even when it falls before cutoff', () => {
  const records = [100, 200, 300].map(n => snap('a', PUB, 72, m4(n)));
  const result = run({ existing: records, cutoffAt: '2026-12-11T00:00:00Z' });
  assert.equal(result.status, 'refused');
  assert.deepEqual(result.existingInvalid, { variant_limit_exceeded: 1 });
});
