// OHV-MCP-006A — выбор исторических снимков на одинаковом возрасте и подготовка входа ядра.
// Чистая функция: без I/O, времени, окружения и состояния; вход не изменяется; результат не зависит от порядка записей.
import { isPlainRecord, own } from './normalize';
import { compareText, ratio } from './stats';
import { formatInstant, MS_PER_HOUR, parseInstant } from './time';
import { METRIC_NAMES, ANALYTICS_INPUT_SCHEMA, type AnalyticsInput, type AnalyticsOptions, type MetricName } from './types';
import {
  HISTORY_INPUT_SCHEMA,
  HISTORY_RESULT_SCHEMA,
  MAX_HISTORY_RECORDS,
  SNAPSHOT_EXCLUSIONS,
  SOURCE_SEMANTICS,
  TARGET_AGES,
  type HistoryComparison,
  type HistoryNotice,
  type HistoryScope,
  type HistoryWindowName,
  type MetricReadiness,
  type NoMeasurementReason,
  type PostCoverage,
  type SnapshotExclusion,
  type SnapshotSelectionResult,
  type SourceSemantics,
  type WindowCoverage,
} from './history-types';

const ID_PATTERN = /^[A-Za-z0-9_\-:.]{1,128}$/;
const SOURCE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 _\-./:]{0,63}$/;
const DEFAULT_TARGET = 72;
const DEFAULT_TOLERANCE = 6;
const MIN_SAMPLE = 3;

export const HISTORY_RULES: readonly string[] = Object.freeze([
  'Берётся не более одного реального снимка на публикацию: ближайший к целевому возрасту в пределах допуска; при равном расстоянии — более раннее наблюдение.',
  'Значения не интерполируются и не экстраполируются; недостающий снимок остаётся пропуском, а не нулём.',
  'Ноль — измеренное значение; null — неизвестно. Публикации без подходящего снимка остаются в покрытии и в сравнение не попадают.',
  'Сравнение периодов запрашивается у ядра только при подтверждённой полноте обоих списков, закрытых равных последовательных окнах, снимке у каждой публикации и достаточной выборке.',
  'Результат описательный: он не объясняет причины различий и не прогнозирует просмотры.',
]);

const noComparison = (): HistoryComparison => ({ status: 'not_requested', reasons: [], metrics: {} });

// ───────────── Разбор входа ─────────────

type Metrics = Record<MetricName, number | null>;
const emptyMetrics = (): Metrics => ({ views: null, likes: null, replies: null, reposts: null, shares: null });

interface ParsedWindow {
  startMs: number;
  endMs: number;
  listingComplete: boolean | null;
  rawPosts: unknown[];
}

interface ListedPost {
  postId: string;
  publishedMs: number;
  window: HistoryWindowName;
}

interface Candidate {
  publishedMs: number;
  snapshotMs: number;
  retrievedMs: number;
  metrics: Metrics;
}

function parseScope(raw: unknown): HistoryScope | null {
  const workspaceId = own(raw, 'workspaceId');
  const platform = own(raw, 'platform');
  const accountRef = own(raw, 'accountRef');
  if (typeof workspaceId !== 'string' || !ID_PATTERN.test(workspaceId)) return null;
  if (platform !== 'threads') return null;
  if (typeof accountRef !== 'string' || !ID_PATTERN.test(accountRef)) return null;
  return { workspaceId, platform: 'threads', accountRef };
}

function parseWindow(raw: unknown): ParsedWindow | 'invalid' | 'listing_not_explicit' {
  if (!isPlainRecord(raw)) return 'invalid';
  const startMs = parseInstant(own(raw, 'start'));
  const endMs = parseInstant(own(raw, 'end'));
  if (startMs === null || endMs === null || startMs >= endMs) return 'invalid';
  const lc = own(raw, 'listingComplete');
  if (lc !== true && lc !== false && lc !== null) return 'listing_not_explicit';
  const posts = own(raw, 'posts');
  if (!Array.isArray(posts)) return 'invalid';
  return { startMs, endMs, listingComplete: lc, rawPosts: posts };
}

function cleanCount(value: unknown): { value: number | null; invalid: boolean } {
  if (value === null || value === undefined) return { value: null, invalid: false };
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return { value: value === 0 ? 0 : value, invalid: false };
  return { value: null, invalid: true };
}

/** Сопоставление имён источника с контрактом 003A. Ничего не угадывает. */
function mapMetrics(raw: unknown, semantics: SourceSemantics): { metrics: Metrics; invalid: number; aliasConflict: number; overlapDropped: number } {
  const out = emptyMetrics();
  let invalid = 0;
  let aliasConflict = 0;
  let overlapDropped = 0;
  if (!isPlainRecord(raw)) return { metrics: out, invalid, aliasConflict, overlapDropped };
  const take = (key: string): number | null => {
    const c = cleanCount(own(raw, key));
    if (c.invalid) invalid++;
    return c.value;
  };
  out.views = take('views');
  out.likes = take('likes');
  out.shares = take('shares');
  if (semantics === 'zernio-threads/1') {
    out.replies = take('comments');
    const alias = own(raw, 'replies');
    if (alias !== undefined && alias !== null) {
      const c = cleanCount(alias);
      if (c.invalid || c.value !== out.replies) {
        out.replies = null; // два расходящихся источника одной метрики — не выбираем произвольно
        aliasConflict++;
      }
    }
    // shares у Zernio уже включает репосты и цитирования: отдельный reposts пересекается с ним.
    const rep = own(raw, 'reposts');
    if (rep !== undefined && rep !== null) overlapDropped++;
    out.reposts = null;
  } else {
    out.replies = take('replies');
    out.reposts = take('reposts');
  }
  return { metrics: out, invalid, aliasConflict, overlapDropped };
}

const sameMetrics = (a: Metrics, b: Metrics): boolean => METRIC_NAMES.every((n) => a[n] === b[n]);

// ───────────── Параметры ─────────────

function resolveOptions(raw: unknown): { target: number; tolerance: number; minSample: number } | null {
  if (raw === undefined || raw === null) return { target: DEFAULT_TARGET, tolerance: DEFAULT_TOLERANCE, minSample: MIN_SAMPLE };
  if (!isPlainRecord(raw)) return null;
  const t = own(raw, 'targetAgeHours');
  const tol = own(raw, 'toleranceHours');
  const ms = own(raw, 'minSampleForComparison');
  const target = t === undefined ? DEFAULT_TARGET : (TARGET_AGES as readonly unknown[]).includes(t) ? (t as number) : null;
  const tolerance = tol === undefined ? DEFAULT_TOLERANCE : typeof tol === 'number' && Number.isFinite(tol) && tol >= 0 && tol <= 12 ? tol : null;
  const minSample = ms === undefined ? MIN_SAMPLE : typeof ms === 'number' && Number.isInteger(ms) && ms >= MIN_SAMPLE && ms <= 1000 ? ms : null;
  if (target === null || tolerance === null || minSample === null) return null;
  return { target, tolerance, minSample };
}

function invalid(code: string, message: string): SnapshotSelectionResult {
  return {
    schema: HISTORY_RESULT_SCHEMA,
    status: 'invalid_input',
    reasons: [{ code, severity: 'limiting', message }],
    selectedAge: null,
    intake: null,
    windows: { current: null, previous: null },
    posts: [],
    comparison: noComparison(),
    analytics: null,
    interpretation: { descriptiveOnly: true, causalClaims: false, forecastClaims: false, interpolation: false, rules: [...HISTORY_RULES] },
  };
}

/**
 * Единственная точка входа. Не бросает исключений: плохие данные дают статус и причины.
 * Результат `analytics.input` / `analytics.options` передаётся в buildAnalyticsReport.
 */
export function buildSnapshotSelection(input: unknown, options?: unknown): SnapshotSelectionResult {
  try {
    return build(input, options);
  } catch {
    return invalid('internal_error', 'Не удалось разобрать входные данные.');
  }
}

function build(input: unknown, rawOptions: unknown): SnapshotSelectionResult {
  if (!isPlainRecord(input)) return invalid('input_not_object', 'Вход должен быть объектом.');
  if (own(input, 'schema') !== HISTORY_INPUT_SCHEMA) return invalid('schema_mismatch', `Ожидается schema ${HISTORY_INPUT_SCHEMA}.`);
  const reportMs = parseInstant(own(input, 'reportAt'));
  if (reportMs === null) return invalid('report_at_invalid', 'reportAt должен быть моментом ISO 8601 с часовым поясом.');
  const scope = parseScope(own(input, 'scope'));
  if (!scope) return invalid('scope_invalid', 'scope: workspaceId, platform "threads" и accountRef обязательны.');
  const rawSource = own(input, 'source');
  const provider = own(rawSource, 'provider');
  const semantics = own(rawSource, 'semantics');
  if (typeof provider !== 'string' || !SOURCE_PATTERN.test(provider)) return invalid('source_invalid', 'source.provider некорректен.');
  if (!(SOURCE_SEMANTICS as readonly unknown[]).includes(semantics)) return invalid('source_semantics_unsupported', 'Неизвестная семантика источника.');
  const sem = semantics as SourceSemantics;
  const opts = resolveOptions(rawOptions);
  if (!opts) return invalid('options_invalid', 'Параметры: targetAgeHours 24|72|168, toleranceHours 0…12, minSampleForComparison 3…1000.');
  const rawSnapshots = own(input, 'snapshots');
  if (!Array.isArray(rawSnapshots)) return invalid('snapshots_not_array', 'snapshots должен быть массивом.');
  if (rawSnapshots.length > MAX_HISTORY_RECORDS) return invalid('too_many_snapshots', `Не более ${MAX_HISTORY_RECORDS} снимков.`);
  const windowsRaw = own(input, 'windows');
  const cur = parseWindow(own(windowsRaw, 'current'));
  if (cur === 'invalid') return invalid('current_window_invalid', 'windows.current: start < end и posts[] обязательны.');
  if (cur === 'listing_not_explicit') return invalid('listing_complete_not_explicit', 'listingComplete должен быть явно true, false или null.');
  const rawPrev = own(windowsRaw, 'previous');
  const prevRequested = rawPrev !== undefined && rawPrev !== null;
  const prevParsed = prevRequested ? parseWindow(rawPrev) : null;
  if (prevParsed === 'listing_not_explicit') return invalid('listing_complete_not_explicit', 'listingComplete должен быть явно true, false или null.');
  const prev = prevParsed === 'invalid' ? null : prevParsed;
  if (cur.rawPosts.length + (prev ? prev.rawPosts.length : 0) > MAX_HISTORY_RECORDS) return invalid('too_many_posts', `Не более ${MAX_HISTORY_RECORDS} публикаций в окнах.`);

  const { target, tolerance, minSample } = opts;
  const targetMs = target * MS_PER_HOUR;
  const maturity = Math.max(0, target - tolerance);
  const inAgeWindow = (ageHours: number): boolean => ageHours >= maturity && Math.abs(ageHours - target) <= tolerance; // тот же предикат, что у ядра

  // ── Публикации окон ──
  const listed = new Map<string, ListedPost>();
  const issues: Record<HistoryWindowName, Record<string, number>> = { current: {}, previous: {} };
  const bumpIssue = (w: HistoryWindowName, code: string) => { issues[w][code] = (issues[w][code] ?? 0) + 1; };
  const seenIn = new Map<string, Set<HistoryWindowName>>();
  const entries: { w: HistoryWindowName; win: ParsedWindow; rows: ListedPost[] }[] = [{ w: 'current', win: cur, rows: [] }];
  if (prev) entries.push({ w: 'previous', win: prev, rows: [] });
  for (const e of entries) {
    for (const raw of e.win.rawPosts) {
      try {
        if (!isPlainRecord(raw)) { bumpIssue(e.w, 'malformed_listed_post'); continue; }
        const id = own(raw, 'postId');
        if (typeof id !== 'string' || !ID_PATTERN.test(id)) { bumpIssue(e.w, 'invalid_listed_post_id'); continue; }
        const pub = parseInstant(own(raw, 'publishedAt'));
        if (pub === null) { bumpIssue(e.w, 'invalid_listed_published_at'); continue; }
        if (pub < e.win.startMs || pub >= e.win.endMs) { bumpIssue(e.w, 'listed_post_outside_window'); continue; }
        if (pub > reportMs) { bumpIssue(e.w, 'listed_post_after_report'); continue; }
        e.rows.push({ postId: id, publishedMs: pub, window: e.w });
        const s = seenIn.get(id) ?? new Set<HistoryWindowName>();
        s.add(e.w);
        seenIn.set(id, s);
      } catch {
        bumpIssue(e.w, 'malformed_listed_post');
      }
    }
  }
  const conflictingIds = new Set<string>();
  for (const e of entries) {
    const byId = new Map<string, ListedPost[]>();
    for (const row of e.rows) {
      const group = byId.get(row.postId) ?? [];
      group.push(row);
      byId.set(row.postId, group);
    }
    for (const [id, rows] of byId) {
      const crossWindow = (seenIn.get(id)?.size ?? 0) > 1;
      const differing = rows.some((r) => r.publishedMs !== rows[0].publishedMs);
      if (crossWindow || differing) {
        conflictingIds.add(id);
        for (let i = 0; i < rows.length; i++) bumpIssue(e.w, crossWindow ? 'post_in_both_windows' : 'conflicting_listed_post');
        continue;
      }
      listed.set(id, rows[0]); // идентичные повторы схлопываются
      for (let i = 1; i < rows.length; i++) bumpIssue(e.w, 'duplicate_listed_post');
    }
  }
  for (const id of conflictingIds) listed.delete(id);

  // ── Снимки ──
  const excluded = new Map<SnapshotExclusion, number>();
  const bump = (r: SnapshotExclusion) => excluded.set(r, (excluded.get(r) ?? 0) + 1);
  const adjust = { invalid_value: 0, alias_conflict: 0, overlapping_dropped: 0 };
  const perPostRejected = new Map<string, Map<SnapshotExclusion, number>>();
  const reject = (postId: string | null, r: SnapshotExclusion) => {
    bump(r);
    if (postId === null) return;
    const m = perPostRejected.get(postId) ?? new Map<SnapshotExclusion, number>();
    m.set(r, (m.get(r) ?? 0) + 1);
    perPostRejected.set(postId, m);
  };
  const candidates = new Map<string, Candidate[]>();
  const hadValidChain = new Set<string>(); // у поста есть синхронизированный снимок с корректными временами (даже вне допуска)

  for (const raw of rawSnapshots) {
    try {
      if (!isPlainRecord(raw)) { bump('malformed_snapshot'); continue; }
      const sc = parseScope(own(raw, 'scope'));
      if (!sc || sc.workspaceId !== scope.workspaceId || sc.platform !== scope.platform || sc.accountRef !== scope.accountRef) { bump('scope_mismatch'); continue; }
      const src = own(raw, 'source');
      if (src !== undefined && (own(src, 'provider') !== provider || own(src, 'semantics') !== sem)) { bump('source_mismatch'); continue; }
      const id = own(raw, 'postId');
      if (typeof id !== 'string' || !ID_PATTERN.test(id)) { bump('invalid_post_id'); continue; }
      const post = listed.get(id);
      if (!post) { bump('post_not_listed'); continue; } // чужие и неизвестные идентификаторы не возвращаются
      const pub = parseInstant(own(raw, 'publishedAt'));
      if (pub === null) { reject(id, 'published_at_invalid'); continue; }
      // A structurally valid alternative at the same observation instant
      // must survive until conflict detection, even if its publication time
      // differs from the listing. Never select a mismatched row on its own.
      const publishedMatches = pub === post.publishedMs;
      const rejectCandidate = (r: SnapshotExclusion) => reject(id, publishedMatches ? r : 'published_at_mismatch');
      const status = own(raw, 'syncStatus');
      if (status !== 'synced' && status !== 'pending' && status !== 'unavailable') { rejectCandidate('sync_status_invalid'); continue; }
      if (status !== 'synced') { rejectCandidate('sync_not_synced'); continue; }
      const rawSnap = own(raw, 'snapshotAt');
      if (rawSnap === null || rawSnap === undefined) { rejectCandidate('snapshot_at_unknown'); continue; }
      const snapMs = parseInstant(rawSnap);
      if (snapMs === null) { rejectCandidate('snapshot_at_invalid'); continue; }
      const retMs = parseInstant(own(raw, 'retrievedAt'));
      if (retMs === null) { rejectCandidate('retrieved_at_invalid'); continue; }
      if (snapMs < pub) { rejectCandidate('snapshot_before_published'); continue; }
      if (snapMs > reportMs) { rejectCandidate('snapshot_in_future'); continue; }
      if (retMs < snapMs) { rejectCandidate('retrieved_before_snapshot'); continue; }
      if (retMs > reportMs) { rejectCandidate('retrieved_after_report'); continue; }
      if (publishedMatches) hadValidChain.add(id);
      const age = (snapMs - post.publishedMs) / MS_PER_HOUR;
      if (!inAgeWindow(age)) { rejectCandidate('outside_age_tolerance'); continue; }
      const mapped = mapMetrics(own(raw, 'metrics'), sem);
      if (publishedMatches) {
        adjust.invalid_value += mapped.invalid;
        adjust.alias_conflict += mapped.aliasConflict;
        adjust.overlapping_dropped += mapped.overlapDropped;
      }
      const list = candidates.get(id) ?? [];
      list.push({ publishedMs: pub, snapshotMs: snapMs, retrievedMs: retMs, metrics: mapped.metrics });
      candidates.set(id, list);
    } catch {
      bump('malformed_snapshot');
    }
  }

  // ── Выбор одного снимка на пост ──
  const posts: PostCoverage[] = [];
  const selectedByPost = new Map<string, { post: ListedPost; cand: Candidate }>();
  let selectedRecords = 0;
  const orderedListed = [...listed.values()].sort((a, b) => a.publishedMs - b.publishedMs || compareText(a.postId, b.postId));
  for (const post of orderedListed) {
    const list = candidates.get(post.postId) ?? [];
    const byInstant = new Map<number, Candidate[]>();
    for (const c of list) {
      const group = byInstant.get(c.snapshotMs) ?? [];
      group.push(c);
      byInstant.set(c.snapshotMs, group);
    }
    const conflictInstants = new Set<number>();
    for (const [t, recs] of byInstant) {
      const first = recs[0];
      if (!recs.every((r) => r.publishedMs === first.publishedMs && sameMetrics(r.metrics, first.metrics))) {
        conflictInstants.add(t);
      } else if (first.publishedMs !== post.publishedMs) {
        for (let i = 0; i < recs.length; i++) reject(post.postId, 'published_at_mismatch');
        byInstant.delete(t);
      }
    }
    const instants = [...byInstant.keys()].sort((a, b) => {
      const da = Math.abs(a - post.publishedMs - targetMs);
      const db = Math.abs(b - post.publishedMs - targetMs);
      return da - db || a - b; // ближе; при равенстве — более раннее наблюдение
    });
    let reason: NoMeasurementReason | null = null;
    let selected: Candidate | null = null;
    if (instants.length > 0) {
      const best = instants[0];
      const recs = [...byInstant.get(best)!].sort((a, b) => a.retrievedMs - b.retrievedMs);
      for (const t of instants) {
        const group = byInstant.get(t)!;
        if (t === best) {
          if (conflictInstants.has(t)) { for (let i = 0; i < group.length; i++) reject(post.postId, 'conflicting_snapshot'); reason = 'conflicting_snapshot'; }
          else { selected = recs[0]; for (let i = 1; i < recs.length; i++) reject(post.postId, 'duplicate_identical'); }
        } else if (conflictInstants.has(t)) {
          for (let i = 0; i < group.length; i++) reject(post.postId, 'conflicting_snapshot');
        } else {
          reject(post.postId, 'not_selected_farther');
          for (let i = 1; i < group.length; i++) reject(post.postId, 'duplicate_identical');
        }
      }
    } else {
      const anyRecord = perPostRejected.has(post.postId);
      reason = !anyRecord ? 'no_snapshot' : hadValidChain.has(post.postId) ? 'no_snapshot_at_target_age' : 'no_valid_snapshot';
    }
    const rejectedMap = perPostRejected.get(post.postId);
    const rejected: PostCoverage['rejected'] = {};
    for (const code of SNAPSHOT_EXCLUSIONS) { const n = rejectedMap?.get(code); if (n) rejected[code] = n; }
    if (selected) {
      selectedRecords++;
      selectedByPost.set(post.postId, { post, cand: selected });
      const age = (selected.snapshotMs - post.publishedMs) / MS_PER_HOUR;
      posts.push({
        postId: post.postId, window: post.window, status: 'selected', reason: null, rejected,
        selected: { snapshotAt: formatInstant(selected.snapshotMs), retrievedAt: formatInstant(selected.retrievedMs), ageHours: age, distanceHours: Math.abs(selected.snapshotMs - post.publishedMs - targetMs) / MS_PER_HOUR },
      });
    } else {
      posts.push({ postId: post.postId, window: post.window, status: 'no_measurement', reason, selected: null, rejected });
    }
  }
  posts.sort((a, b) => compareText(a.window, b.window) || compareText(a.postId, b.postId));
  const byWindowSort = (w: HistoryWindowName) => posts.filter((p) => p.window === w);

  // ── Покрытие окон ──
  const coverage = (w: HistoryWindowName, win: ParsedWindow): WindowCoverage => {
    const rows = byWindowSort(w);
    const measured = rows.filter((p) => p.status === 'selected');
    const invalidListed = Object.values(issues[w]).reduce((s, v) => s + v, 0);
    const listedPosts = rows.length;
    const metrics = {} as WindowCoverage['metrics'];
    for (const name of METRIC_NAMES) {
      const vals = measured.map((p) => selectedByPost.get(p.postId)!.cand.metrics[name]);
      const known = vals.filter((v): v is number => v !== null);
      metrics[name] = { known: known.length, unknown: vals.length - known.length, zero: known.filter((v) => v === 0).length };
    }
    const ages = measured.map((p) => p.selected!.ageHours).sort((a, b) => a - b);
    const allMeasured = listedPosts === measured.length;
    let effective: boolean | null;
    if (win.listingComplete === false) effective = false;
    else if (!allMeasured) effective = false; // подмножество не является полным списком
    else if (win.listingComplete === true && invalidListed === 0) effective = true;
    else effective = null;
    return {
      start: formatInstant(win.startMs), end: formatInstant(win.endMs),
      listingComplete: win.listingComplete, effectiveListingComplete: effective,
      closedAtReport: win.endMs <= reportMs,
      listedPosts, invalidListedPosts: invalidListed,
      listingIssues: Object.fromEntries(Object.entries(issues[w]).sort((a, b) => compareText(a[0], b[0]))),
      withMeasurement: measured.length, withoutMeasurement: listedPosts - measured.length,
      measuredShare: ratio(measured.length, listedPosts),
      selectedAgeHours: { min: ages.length ? ages[0] : null, max: ages.length ? ages[ages.length - 1] : null },
      metrics,
    };
  };
  const curCov = coverage('current', cur);
  const prevCov = prev ? coverage('previous', prev) : null;

  // ── Замечания ──
  const reasons: HistoryNotice[] = [];
  const windowNotices = (w: HistoryWindowName, c: WindowCoverage) => {
    if (c.listingComplete === false) reasons.push({ code: 'listing_truncated', severity: 'limiting', message: 'Список публикаций окна неполный.', window: w });
    else if (c.listingComplete === null) reasons.push({ code: 'listing_completeness_unknown', severity: 'limiting', message: 'Полнота списка публикаций окна не подтверждена.', window: w });
    if (!c.closedAtReport) reasons.push({ code: 'window_not_closed', severity: 'limiting', message: 'Окно не закончилось к моменту отчёта.', window: w });
    if (c.withoutMeasurement > 0) reasons.push({ code: 'posts_without_measurement', severity: 'limiting', message: `Публикаций без подходящего снимка: ${c.withoutMeasurement} из ${c.listedPosts}.`, window: w });
    if (c.invalidListedPosts > 0) reasons.push({ code: 'invalid_listed_posts', severity: 'limiting', message: `Некорректных записей в списке публикаций: ${c.invalidListedPosts}.`, window: w });
  };
  windowNotices('current', curCov);
  if (prevCov) windowNotices('previous', prevCov);
  if (prevRequested && !prev) reasons.push({ code: 'previous_window_invalid', severity: 'limiting', message: 'Предыдущее окно некорректно: сравнение не подготовлено.', window: 'previous' });
  const excludedOrdered: Partial<Record<SnapshotExclusion, number>> = {};
  for (const code of SNAPSHOT_EXCLUSIONS) { const n = excluded.get(code); if (n) excludedOrdered[code] = n; }
  const excludedTotal = Object.values(excludedOrdered).reduce((s, v) => s + (v ?? 0), 0);
  if (excludedTotal > 0) reasons.push({ code: 'snapshots_excluded', severity: 'info', message: `Снимков не использовано: ${excludedTotal} (см. intake.excluded).` });
  const adjustments: NonNullable<SnapshotSelectionResult['intake']>['metricAdjustments'] = {};
  if (adjust.invalid_value) adjustments.invalid_value = adjust.invalid_value;
  if (adjust.alias_conflict) adjustments.alias_conflict = adjust.alias_conflict;
  if (adjust.overlapping_dropped) adjustments.overlapping_dropped = adjust.overlapping_dropped;
  if (adjust.invalid_value || adjust.alias_conflict) reasons.push({ code: 'metric_values_adjusted', severity: 'limiting', message: 'Некорректные или расходящиеся значения метрик заменены на «неизвестно».' });

  // ── Готовность сравнения ──
  const comparison = prevRequested ? buildComparison(cur, prev, curCov, prevCov, minSample) : noComparison();

  // ── Вход ядра ──
  const effPrev = prev && prevCov && comparison.status === 'ready' ? { win: prev, cov: prevCov } : null;
  const toWindow = (cov: WindowCoverage) => ({ start: cov.start, end: cov.end, listingComplete: cov.effectiveListingComplete });
  const selectedRows = orderedListed.filter((p) => selectedByPost.has(p.postId) && (p.window === 'current' || effPrev !== null));
  const corePosts = selectedRows.map((p) => {
    const { cand } = selectedByPost.get(p.postId)!;
    return { id: p.postId, publishedAt: formatInstant(p.publishedMs), observedAt: formatInstant(cand.snapshotMs), platform: scope.platform, accountRef: scope.accountRef, metrics: { ...cand.metrics } };
  });
  const retrieved = selectedRows.map((p) => selectedByPost.get(p.postId)!.cand.retrievedMs);
  const analyticsInput: AnalyticsInput = {
    schema: ANALYTICS_INPUT_SCHEMA,
    observedAt: formatInstant(reportMs),
    scope: { platform: 'threads', accountRef: scope.accountRef },
    sources: [{ provider, dataset: `history-${target}h`, ...(retrieved.length ? { retrievedAt: formatInstant(Math.max(...retrieved)) } : {}) }],
    windows: { current: toWindow(curCov), ...(effPrev ? { previous: toWindow(effPrev.cov) } : {}) },
    posts: corePosts,
  };
  const analyticsOptions: AnalyticsOptions = {
    maturityHours: maturity,
    targetAgeHours: target,
    targetAgeToleranceHours: tolerance,
    minSampleForComparison: minSample,
    ranking: { dimensions: [] }, // метки формата и темы не проверены: рейтинги не запрашиваются
  };

  const status: SnapshotSelectionResult['status'] = curCov.listedPosts === 0 && curCov.invalidListedPosts === 0 ? 'empty' : reasons.some((r) => r.severity === 'limiting') ? 'partial' : 'ok';

  return {
    schema: HISTORY_RESULT_SCHEMA,
    status,
    reasons,
    selectedAge: {
      targetAgeHours: target, toleranceHours: tolerance, minAgeHours: maturity, maxAgeHours: target + tolerance,
      rule: `Один снимок на публикацию: возраст на момент снимка ближе всего к ${target} ч в пределах ±${tolerance} ч; при равенстве — более раннее наблюдение; без интерполяции.`,
    },
    intake: { received: rawSnapshots.length, selectedRecords, excluded: excludedOrdered, metricAdjustments: adjustments },
    windows: { current: curCov, previous: prevCov },
    posts,
    comparison,
    analytics: { input: analyticsInput, options: analyticsOptions },
    interpretation: { descriptiveOnly: true, causalClaims: false, forecastClaims: false, interpolation: false, rules: [...HISTORY_RULES] },
  };
}

function buildComparison(cur: ParsedWindow, prev: ParsedWindow | null, curCov: WindowCoverage, prevCov: WindowCoverage | null, minSample: number): HistoryComparison {
  if (!prev || !prevCov) return { status: 'blocked', reasons: ['previous_window_invalid'], metrics: {} };
  const reasons: string[] = [];
  for (const c of [curCov, prevCov]) {
    if (c.listingComplete === false) { if (!reasons.includes('listing_truncated')) reasons.push('listing_truncated'); }
    else if (c.listingComplete === null) { if (!reasons.includes('listing_completeness_unknown')) reasons.push('listing_completeness_unknown'); }
  }
  if (cur.endMs - cur.startMs !== prev.endMs - prev.startMs) reasons.push('window_length_mismatch');
  if (prev.endMs > cur.startMs) reasons.push('windows_not_sequential');
  if (!curCov.closedAtReport || !prevCov.closedAtReport) reasons.push('window_not_closed');
  if (curCov.invalidListedPosts > 0 || prevCov.invalidListedPosts > 0) reasons.push('listing_integrity_issue');
  if (curCov.withoutMeasurement > 0 || prevCov.withoutMeasurement > 0) reasons.push('posts_without_measurement');
  if (curCov.withMeasurement < minSample || prevCov.withMeasurement < minSample) reasons.push('insufficient_measured_posts');
  const metrics: Partial<Record<MetricName, MetricReadiness>> = {};
  for (const name of METRIC_NAMES) {
    const c = curCov.metrics[name];
    const p = prevCov.metrics[name];
    metrics[name] = { current: { ...c }, previous: { ...p }, comparable: c.known >= minSample && p.known >= minSample };
  }
  if (reasons.length === 0 && !METRIC_NAMES.some((n) => metrics[n]!.comparable)) reasons.push('insufficient_known_values');
  return reasons.length > 0 ? { status: 'blocked', reasons, metrics } : { status: 'ready', reasons: [], metrics };
}
