// OHV-MCP-006D — планировщик сбора исторических снимков примерно одинакового возраста.
// Чистая функция: без Date.now, сети, Redis, записи и удаления; вход не изменяется; результат не зависит от порядка записей.
// Это план одного прохода, а не исполнитель и не подтверждение получения метрик.
import { buildSnapshotSelection } from './history';
import { buildHistoryStorageUpdate } from './history-storage';
import { HISTORY_STORAGE_INPUT_SCHEMA, STORAGE_SOURCE } from './history-storage-types';
import { isPlainRecord, own } from './normalize';
import { compareText } from './stats';
import { formatInstant, MS_PER_HOUR, parseInstant } from './time';
import {
  COLLECTION_PLAN_INPUT_SCHEMA,
  COLLECTION_PLAN_RESULT_SCHEMA,
  MAX_PLAN_PAGES,
  MAX_PLAN_RECORDS,
  PLAN_TARGET_AGES,
  PROVIDER_PAGE_SIZE,
  REQUESTS_PER_JOB,
  type CollectionJob,
  type CollectionPlanCounts,
  type CollectionPlanResult,
  type SkippedDay,
} from './collection-plan-types';

const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;
const ID_PATTERN = /^[A-Za-z0-9_\-:.]{1,128}$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export const PLAN_RULES: readonly string[] = [
  'Это план одного прохода: ограниченный перечень потенциальных запросов, а не подтверждение их выполнения и не обещание получить метрики.',
  'Фактический snapshotAt остаётся за источником; источник может задерживать метрики, возвращать не все посты или другую страницу, чем ожидалась.',
  'Покрытие определяет выбор 006A по сохранённой истории и независимому списку публикаций; полнота списка по снимкам не выводится.',
  'Ожидаемые идентификаторы — диагностическая подсказка из собственного списка, а не фильтр запроса к провайдеру.',
  'Квоту, права и отзыв доступа перед каждым внешним GET проверяет серверный модуль; remainingRequests — только ориентир.',
  'План не прогнозирует охват, не предсказывает сброс квоты и не планирует автоматические повторы.',
];

const EMPTY_INTERPRETATION = (): CollectionPlanResult['interpretation'] => ({
  onePassPlanOnly: true, deliveryPromised: false, forecastsCoverage: false, predictsQuotaReset: false, autoRetry: false, rules: [...PLAN_RULES],
});

function fail(status: 'refused' | 'invalid_input', code: string, message: string, details: Record<string, number> | null = null, declared: boolean | null = null): CollectionPlanResult {
  return {
    schema: COLLECTION_PLAN_RESULT_SCHEMA, status, reasons: [{ code, message }], jobs: [], skipped: [], counts: null,
    nextEligibleAt: null, nextEligibleBasis: null, parameters: null, details,
    listing: { completenessProven: false, declaredComplete: declared }, interpretation: EMPTY_INTERPRETATION(),
  };
}

function sortedDetails(map: Map<string, number>): Record<string, number> {
  return Object.fromEntries([...map.entries()].sort((a, b) => compareText(a[0], b[0])));
}

/** Единственная точка входа. Не бросает исключений. */
export function buildSnapshotCollectionPlan(input: unknown): CollectionPlanResult {
  try {
    return build(input);
  } catch {
    return fail('invalid_input', 'internal_error', 'Не удалось разобрать входные данные.');
  }
}

interface Listed { postId: string; publishedMs: number; date: string }

function intIn(v: unknown, min: number, max: number): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;
}

function build(input: unknown): CollectionPlanResult {
  if (!isPlainRecord(input)) return fail('invalid_input', 'input_not_object', 'Вход должен быть объектом.');
  if (own(input, 'schema') !== COLLECTION_PLAN_INPUT_SCHEMA) return fail('invalid_input', 'schema_mismatch', `Ожидается schema ${COLLECTION_PLAN_INPUT_SCHEMA}.`);

  // ── Явные параметры: значений по умолчанию нет ──
  const reportMs = parseInstant(own(input, 'reportAt'));
  if (reportMs === null) return fail('invalid_input', 'report_at_invalid', 'reportAt должен быть моментом ISO 8601 с часовым поясом.');
  const cutoffMs = parseInstant(own(input, 'cutoffAt'));
  if (cutoffMs === null || cutoffMs > reportMs) return fail('invalid_input', 'cutoff_at_invalid', 'cutoffAt обязателен и не позже reportAt.');
  const maxRecords = own(input, 'maxRecords');
  if (!intIn(maxRecords, 1, MAX_PLAN_RECORDS)) return fail('invalid_input', 'max_records_invalid', `maxRecords обязателен: целое 1…${MAX_PLAN_RECORDS}.`);
  const rawTarget = own(input, 'targetAgeHours');
  if (!(PLAN_TARGET_AGES as readonly unknown[]).includes(rawTarget)) return fail('invalid_input', 'target_age_invalid', 'targetAgeHours: 24, 72 или 168.');
  const target = rawTarget as number;
  const tolerance = own(input, 'toleranceHours');
  if (typeof tolerance !== 'number' || !Number.isFinite(tolerance) || tolerance < 0 || tolerance > 12) return fail('invalid_input', 'tolerance_invalid', 'toleranceHours: число 0…12.');
  const toleranceMs = Math.round(tolerance * MS_PER_HOUR);
  if (toleranceMs / MS_PER_HOUR !== tolerance) return fail('invalid_input', 'tolerance_invalid', 'toleranceHours должен выражаться целым числом миллисекунд.');
  const maxPages = own(input, 'maxPages');
  if (!intIn(maxPages, 0, MAX_PLAN_PAGES)) return fail('invalid_input', 'max_pages_invalid', `maxPages: целое 0…${MAX_PLAN_PAGES}.`);
  const remaining = own(input, 'remainingRequests');
  if (typeof remaining !== 'number' || !Number.isSafeInteger(remaining) || remaining < 0) return fail('invalid_input', 'remaining_requests_invalid', 'remainingRequests: целое ≥ 0.');
  const cooldown = own(input, 'cooldownMinutes');
  if (!intIn(cooldown, 1, 1440)) return fail('invalid_input', 'cooldown_invalid', 'cooldownMinutes: целое 1…1440.');

  // ── Scope, источник ──
  const sc = own(input, 'scope');
  const workspaceId = own(sc, 'workspaceId');
  const accountRef = own(sc, 'accountRef');
  if (typeof workspaceId !== 'string' || !ID_PATTERN.test(workspaceId) || own(sc, 'platform') !== 'threads' || typeof accountRef !== 'string' || !ID_PATTERN.test(accountRef)) {
    return fail('invalid_input', 'scope_invalid', 'scope: workspaceId, platform "threads" и accountRef обязательны.');
  }
  const scope = { workspaceId, platform: 'threads' as const, accountRef };
  const src = own(input, 'source');
  if (own(src, 'provider') !== STORAGE_SOURCE.provider || own(src, 'semantics') !== STORAGE_SOURCE.semantics) return fail('invalid_input', 'source_unsupported', 'Поддерживается только источник zernio / zernio-threads/1.');

  // ── Окно и списки ──
  const win = own(input, 'window');
  if (!isPlainRecord(win)) return fail('invalid_input', 'window_invalid', 'window: start < end, listingComplete и posts обязательны.');
  const startMs = parseInstant(own(win, 'start'));
  const endMs = parseInstant(own(win, 'end'));
  const lc = own(win, 'listingComplete');
  const rawPosts = own(win, 'posts');
  if (startMs === null || endMs === null || startMs >= endMs || (lc !== true && lc !== false && lc !== null) || !Array.isArray(rawPosts)) {
    return fail('invalid_input', 'window_invalid', 'window: start < end, явный listingComplete (true/false/null) и posts обязательны.');
  }
  const history = own(input, 'history');
  const attemptsRaw = own(input, 'lastAttempts');
  if (!Array.isArray(history)) return fail('invalid_input', 'history_not_array', 'history должен быть массивом.', null, lc);
  if (!Array.isArray(attemptsRaw)) return fail('invalid_input', 'attempts_not_array', 'lastAttempts должен быть массивом.', null, lc);
  if (rawPosts.length > MAX_PLAN_RECORDS) return fail('invalid_input', 'too_many_posts', `Не более ${MAX_PLAN_RECORDS} публикаций.`, null, lc);
  if (history.length > MAX_PLAN_RECORDS) return fail('invalid_input', 'too_many_history', `Не более ${MAX_PLAN_RECORDS} записей истории.`, null, lc);
  if (attemptsRaw.length > MAX_PLAN_RECORDS) return fail('invalid_input', 'too_many_attempts', `Не более ${MAX_PLAN_RECORDS} попыток.`, null, lc);

  // Публикации: уникальные postId, внутри окна, не из будущего. Противоречия — отказ без плана.
  const listingBad = new Map<string, number>();
  const bad = (m: Map<string, number>, c: string) => m.set(c, (m.get(c) ?? 0) + 1);
  const byId = new Map<string, Listed | null>();
  let listingDup = 0;
  for (const raw of rawPosts) {
    try {
      if (!isPlainRecord(raw) || Reflect.ownKeys(raw).some(k => k !== 'postId' && k !== 'publishedAt')) { bad(listingBad, 'malformed_listed_post'); continue; }
      const id = own(raw, 'postId');
      if (typeof id !== 'string' || !ID_PATTERN.test(id)) { bad(listingBad, 'invalid_listed_post_id'); continue; }
      const pub = parseInstant(own(raw, 'publishedAt'));
      if (pub === null) { bad(listingBad, 'invalid_listed_published_at'); continue; }
      if (pub > reportMs) { bad(listingBad, 'listed_post_in_future'); continue; }
      if (pub < startMs || pub >= endMs) { bad(listingBad, 'listed_post_outside_window'); continue; }
      const have = byId.get(id);
      if (have === undefined) byId.set(id, { postId: id, publishedMs: pub, date: formatInstant(pub).slice(0, 10) });
      else if (have !== null && have.publishedMs === pub) listingDup++;
      else { byId.set(id, null); bad(listingBad, 'conflicting_listed_post'); }
    } catch {
      bad(listingBad, 'malformed_listed_post');
    }
  }
  if (listingBad.size > 0) return fail('invalid_input', 'listing_invalid', 'Список публикаций недопустим: план не строится.', sortedDetails(listingBad), lc);
  const listed = [...byId.values()].filter((p): p is Listed => p !== null).sort((a, b) => a.publishedMs - b.publishedMs || compareText(a.postId, b.postId));

  // Попытки: формат, не в будущем, цепочка, не более одной записи на дату.
  const attemptBad = new Map<string, number>();
  const attemptByDate = new Map<string, number | null>();
  let attemptDup = 0;
  for (const raw of attemptsRaw) {
    try {
      if (!isPlainRecord(raw) || Object.keys(raw).some((k) => k !== 'publicationDate' && k !== 'attemptedAt')) { bad(attemptBad, 'malformed_attempt'); continue; }
      const date = own(raw, 'publicationDate');
      const dayStart = typeof date === 'string' && DATE_PATTERN.test(date) ? parseInstant(date + 'T00:00:00Z') : null;
      if (dayStart === null || typeof date !== 'string') { bad(attemptBad, 'attempt_date_invalid'); continue; }
      const at = parseInstant(own(raw, 'attemptedAt'));
      if (at === null) { bad(attemptBad, 'attempted_at_invalid'); continue; }
      if (dayStart > reportMs) { bad(attemptBad, 'attempt_date_in_future'); continue; }
      if (at > reportMs) { bad(attemptBad, 'attempted_at_in_future'); continue; }
      if (at < dayStart) { bad(attemptBad, 'attempt_before_publication_date'); continue; }
      const have = attemptByDate.get(date);
      if (have === undefined) attemptByDate.set(date, at);
      else if (have === at) attemptDup++;
      else { attemptByDate.set(date, null); bad(attemptBad, 'conflicting_attempt'); }
    } catch {
      bad(attemptBad, 'malformed_attempt');
    }
  }
  if (attemptBad.size > 0) return fail('invalid_input', 'attempts_invalid', 'Журнал попыток недопустим: план не строится.', sortedDetails(attemptBad), lc);

  // ── История: проверка принятым модулем 006B (incoming: []), без собственных правил ──
  const store = buildHistoryStorageUpdate({
    schema: HISTORY_STORAGE_INPUT_SCHEMA, reportAt: formatInstant(reportMs), cutoffAt: formatInstant(cutoffMs), maxRecords, scope, source: { ...STORAGE_SOURCE }, existing: history, incoming: [],
  });
  if (store.status !== 'ok' || store.records === null || store.counts === null) {
    const code = store.reasons[0]?.code;
    if (code === 'existing_records_invalid') return fail('refused', 'history_invalid', 'Сохранённая история повреждена или чужая: план не строится.', { ...(store.existingInvalid as Record<string, number>) }, lc);
    if (code === 'record_limit_exceeded') return fail('refused', 'history_over_limit', 'История превышает maxRecords: план не строится.', null, lc);
    return fail('refused', 'history_check_failed', 'Историю не удалось проверить: план не строится.', null, lc);
  }

  // ── Покрытие — только по 006A ──
  const selection = buildSnapshotSelection({
    schema: 'ohv.analytics.history.input/1', reportAt: formatInstant(reportMs), scope, source: { ...STORAGE_SOURCE },
    windows: { current: { start: formatInstant(startMs), end: formatInstant(endMs), listingComplete: lc, posts: listed.map((p) => ({ postId: p.postId, publishedAt: formatInstant(p.publishedMs) })) } },
    snapshots: store.records,
  }, { targetAgeHours: target, toleranceHours: tolerance });
  if (selection.status === 'invalid_input' || !selection.windows.current || selection.windows.current.invalidListedPosts > 0) {
    return fail('refused', 'selection_failed', 'Выбор снимков не выполнен: план не строится.', null, lc);
  }
  const byPost = new Map(selection.posts.map((p) => [p.postId, p]));
  const unknownMetrics = new Set<string>();
  for (const p of selection.analytics?.input.posts ?? []) {
    const m = p.metrics;
    const unknown = (v: number | null | undefined): boolean => v === null || v === undefined;
    if (!m || unknown(m.views) || unknown(m.likes) || unknown(m.replies) || unknown(m.shares)) unknownMetrics.add(p.id);
  }

  // ── Классификация публикаций по границам допуска (включительно, целые мс) ──
  const targetMs = target * MS_PER_HOUR;
  let covered = 0, early = 0, missed = 0, withConflict = 0, coveredUnknown = 0;
  const due: (Listed & { endMs: number })[] = [];
  const earlyStarts: number[] = [];
  const perDate = new Map<string, number>();
  for (const p of listed) {
    perDate.set(p.date, (perDate.get(p.date) ?? 0) + 1);
    const sel = byPost.get(p.postId);
    if (sel && sel.status === 'selected') { covered++; if (unknownMetrics.has(p.postId)) coveredUnknown++; continue; }
    if (sel && sel.reason === 'conflicting_snapshot') withConflict++; // не covered: допустима попытка до края, исправление не гарантируется
    const lo = p.publishedMs + targetMs - toleranceMs;
    const hi = p.publishedMs + targetMs + toleranceMs;
    if (reportMs < lo) { early++; earlyStarts.push(lo); }
    else if (reportMs > hi) missed++;
    else due.push({ ...p, endMs: hi });
  }

  // ── Задания: одно на UTC-дату публикации, earliest deadline first ──
  const dayMap = new Map<string, (Listed & { endMs: number })[]>();
  for (const p of due) {
    const group = dayMap.get(p.date);
    if (group) group.push(p);
    else dayMap.set(p.date, [p]);
  }
  const days = [...dayMap.entries()].map(([date, posts]) => {
    posts.sort((a, b) => a.endMs - b.endMs || compareText(a.postId, b.postId));
    return { date, posts, deadline: posts[0].endMs };
  }).sort((a, b) => a.deadline - b.deadline || compareText(a.date, b.date));

  const maxJobs = Math.min(maxPages, Math.floor(remaining / REQUESTS_PER_JOB));
  const jobs: CollectionJob[] = [];
  const skipped: SkippedDay[] = [];
  let dueInJobs = 0, dueInCooldown = 0, dueInDeferred = 0, cooldownDays = 0, deferredDays = 0;
  const knownBoundaries: { at: number; basis: 'cooldown_end' | 'early_window_start' }[] = earlyStarts.map((at) => ({ at, basis: 'early_window_start' }));
  for (const d of days) {
    const attempt = attemptByDate.get(d.date);
    const coolEnd = attempt === undefined || attempt === null ? null : attempt + cooldown * MINUTE_MS;
    if (coolEnd !== null && reportMs < coolEnd) { // граница включительна: при reportAt == attemptedAt + cooldown пауза закончилась
      cooldownDays++; dueInCooldown += d.posts.length;
      const before = coolEnd <= d.deadline;
      if (before) knownBoundaries.push({ at: coolEnd, basis: 'cooldown_end' });
      skipped.push({ publicationDate: d.date, reason: 'cooldown', earliestDeadline: formatInstant(d.deadline), duePostCount: d.posts.length, cooldownEndsAt: formatInstant(coolEnd), cooldownEndsBeforeDeadline: before });
      continue;
    }
    if (jobs.length >= maxJobs) {
      deferredDays++; dueInDeferred += d.posts.length;
      skipped.push({ publicationDate: d.date, reason: 'deferred_budget', earliestDeadline: formatInstant(d.deadline), duePostCount: d.posts.length, cooldownEndsAt: null, cooldownEndsBeforeDeadline: null });
      continue;
    }
    const dayStart = parseInstant(d.date + 'T00:00:00Z') as number;
    const listedOnDate = perDate.get(d.date) ?? 0;
    const flags: string[] = [];
    if (lc === false) flags.push('listing_incomplete');
    else if (lc === null) flags.push('listing_completeness_unknown');
    if (!(startMs <= dayStart && endMs >= dayStart + DAY_MS)) flags.push('window_does_not_cover_day');
    if (dayStart + DAY_MS > reportMs) flags.push('day_not_closed');
    if (listedOnDate > PROVIDER_PAGE_SIZE) flags.push('known_posts_exceed_page');
    const risk = flags.length > 0;
    dueInJobs += d.posts.length;
    jobs.push({
      order: jobs.length + 1, publicationDate: d.date, fromDate: d.date, toDate: d.date, earliestDeadline: formatInstant(d.deadline),
      duePostCount: d.posts.length, listedPostsOnDate: listedOnDate, estimatedMaxRequests: REQUESTS_PER_JOB,
      expectedPostIds: d.posts.slice(0, PROVIDER_PAGE_SIZE).map((p) => p.postId), expectedPostIdsTruncated: d.posts.length > PROVIDER_PAGE_SIZE,
      partialOrCapacityRisk: risk, riskFlags: risk ? ['partial_or_capacity_risk', ...flags] : [],
    });
  }

  const future = knownBoundaries.filter((b) => b.at > reportMs).sort((a, b) => a.at - b.at || compareText(a.basis, b.basis));
  const counts: CollectionPlanCounts = {
    posts: { listed: listed.length, covered, early, missed, due: due.length, dueInJobs, dueInCooldown, dueInDeferredBudget: dueInDeferred, withNearestConflict: withConflict, coveredWithUnknownMetrics: coveredUnknown },
    days: { dueDays: days.length, cooldown: cooldownDays, deferred_budget: deferredDays, planned: jobs.length },
    maxJobs, estimatedMaxRequests: jobs.length * REQUESTS_PER_JOB,
    history: { received: store.counts.existing.received, retained: store.counts.existing.retained, expiredByCutoff: store.counts.existing.expired, identicalCollapsed: store.counts.existing.identicalCollapsed, conflictedKeys: store.counts.conflicts.keysConflicted },
    listing: { posts: listed.length, identicalDuplicatesCollapsed: listingDup },
    attempts: { received: attemptsRaw.length, identicalCollapsed: attemptDup },
  };
  const reasons: { code: string; message: string }[] = [];
  if (days.length === 0) reasons.push({ code: 'no_due_posts', message: 'Нет публикаций в окне допуска без подходящего снимка: заданий нет.' });
  else if (jobs.length === 0 && cooldownDays < days.length) reasons.push({ code: 'budget_exhausted', message: 'Бюджет (maxPages, remainingRequests) не позволяет запланировать ни одного задания.' });
  if (deferredDays > 0) reasons.push({ code: 'jobs_deferred_budget', message: 'Часть дат отложена: бюджет ограничен maxPages и remainingRequests.' });
  if (cooldownDays > 0) reasons.push({ code: 'jobs_in_cooldown', message: 'Часть дат пропущена: после последней попытки не прошла пауза.' });
  if (jobs.some((j) => j.partialOrCapacityRisk)) reasons.push({ code: 'partial_or_capacity_risk', message: 'Для части заданий полное получение страницы нельзя ожидать; обещаний нет.' });

  return {
    schema: COLLECTION_PLAN_RESULT_SCHEMA, status: 'ok', reasons, jobs, skipped, counts,
    nextEligibleAt: future.length ? formatInstant(future[0].at) : null, nextEligibleBasis: future.length ? future[0].basis : null,
    parameters: { reportAt: formatInstant(reportMs), cutoffAt: formatInstant(cutoffMs), maxRecords, targetAgeHours: target, toleranceHours: tolerance, maxPages, remainingRequests: remaining, cooldownMinutes: cooldown },
    details: null, listing: { completenessProven: false, declaredComplete: lc }, interpretation: EMPTY_INTERPRETATION(),
  };
}
