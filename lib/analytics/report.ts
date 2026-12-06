import { formatInstant, MS_PER_HOUR, parseInstant } from './time';
import { compareText, medianOf, ratio, safeSum, summarize } from './stats';
import { isPlainRecord, normalizePosts, own, validLabel, type NormalizedPost } from './normalize';
import {
  ANALYTICS_INPUT_SCHEMA,
  ANALYTICS_REPORT_SCHEMA,
  METRIC_NAMES,
  SUMMARY_NAMES,
  type AnalyticsReport,
  type AnalyticsScope,
  type Change,
  type Comparison,
  type Dimension,
  type DimensionRanking,
  type EffectiveAssumptions,
  type Intake,
  type MetricComparison,
  type MetricSummary,
  type Notice,
  type PeriodSummary,
  type RankMetric,
  type RankedGroup,
  type Rankings,
  type Statistic,
  type SummaryName,
  type UnrankedGroup,
  type WindowInfo,
} from './types';

export const MAX_POSTS = 10_000;
const DEFAULT_MATURITY_HOURS = 72;
const DEFAULT_MIN_SAMPLE = 3;
const MAX_UNRECOGNIZED = 20;
const SOURCE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 _\-./:]{0,63}$/;
const ACCOUNT_PATTERN = /^[A-Za-z0-9_\-:.]{1,128}$/;

export const INTERPRETATION_RULES: readonly string[] = [
  'Показатели описывают уже опубликованные посты на момент наблюдения; это не прогноз просмотров и не обещание вирусности.',
  'Различия между периодами, форматами и темами — наблюдения, а не причины: ядро не проверяет влияние формата или темы на результат.',
  'Сумма и среднее считаются только по постам с известным значением; недоступное значение (null) не равно нулю и не входит в расчёт.',
  'Процент и доля не вычисляются при нулевом или недоступном знаменателе.',
  'Периоды сравниваются только при равной длине, последовательном расположении и одинаковых правилах возраста постов.',
  'Рейтинг форматов и тем строится по явно названному критерию и только для групп с достаточной выборкой; статистическая значимость различий не проверялась.',
];

const BASIS =
  'Окна равной длины, previous заканчивается не позже начала current; оба закрыты к моменту наблюдения; ' +
  'полнота списков постов подтверждена; в сравнении участвуют только посты, прошедшие правила возраста; ' +
  'изменение выводится по медиане и среднему на пост при достаточной выборке в обоих окнах.';

// ───────────── Параметры ─────────────

function numberOption(value: unknown, fallback: number, min: number, max: number, integer: boolean, name: string, notices: Notice[]): number {
  if (value === undefined) return fallback;
  if (typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max && (!integer || Number.isInteger(value))) return value;
  notices.push({ code: 'invalid_option', severity: 'limiting', message: `Параметр ${name} некорректен, использовано значение по умолчанию (${fallback}).` });
  return fallback;
}

interface ResolvedRanking {
  metric: RankMetric;
  statistic: Statistic;
  minPostsPerGroup: number;
  dimensions: Dimension[];
  allowed: Record<Dimension, Set<string> | null>;
}

interface ResolvedOptions {
  assumptions: EffectiveAssumptions;
  ranking: ResolvedRanking;
}

function vocabulary(value: unknown, name: string, notices: Notice[]): Set<string> | null {
  if (value === undefined) return null;
  if (Array.isArray(value) && value.length <= 200 && value.every((v) => validLabel(v))) return new Set(value as string[]);
  notices.push({ code: 'invalid_option', severity: 'limiting', message: `Список ${name} некорректен и проигнорирован.` });
  return null;
}

function resolveOptions(raw: unknown, notices: Notice[]): ResolvedOptions {
  const opts = isPlainRecord(raw) ? raw : {};
  if (raw !== undefined && raw !== null && !isPlainRecord(raw)) {
    notices.push({ code: 'invalid_option', severity: 'limiting', message: 'Параметры не являются объектом и проигнорированы.' });
  }
  const maturityHours = numberOption(own(opts, 'maturityHours'), DEFAULT_MATURITY_HOURS, 0, 24 * 365, false, 'maturityHours', notices);
  const minSample = numberOption(own(opts, 'minSampleForComparison'), DEFAULT_MIN_SAMPLE, 1, 1000, true, 'minSampleForComparison', notices);
  const rawTarget = own(opts, 'targetAgeHours');
  let targetAgeHours: number | null = null;
  let tolerance: number | null = null;
  if (rawTarget !== undefined) {
    const t = numberOption(rawTarget, -1, 0, 24 * 365, false, 'targetAgeHours', notices);
    if (t >= 0) {
      targetAgeHours = t;
      tolerance = numberOption(own(opts, 'targetAgeToleranceHours'), 6, 0, 24 * 365, false, 'targetAgeToleranceHours', notices);
    }
  }

  const rk = isPlainRecord(own(opts, 'ranking')) ? (own(opts, 'ranking') as Record<string, unknown>) : {};
  const rawMetric = own(rk, 'metric');
  let metric: RankMetric = 'views';
  if (rawMetric !== undefined) {
    if ((SUMMARY_NAMES as readonly unknown[]).includes(rawMetric)) metric = rawMetric as RankMetric;
    else notices.push({ code: 'invalid_option', severity: 'limiting', message: 'Показатель рейтинга неизвестен, использован views.' });
  }
  const rawStat = own(rk, 'statistic');
  let statistic: Statistic = 'median';
  if (rawStat !== undefined) {
    if (rawStat === 'median' || rawStat === 'mean') statistic = rawStat;
    else notices.push({ code: 'invalid_option', severity: 'limiting', message: 'Статистика рейтинга неизвестна, использована median.' });
  }
  const minPostsPerGroup = numberOption(own(rk, 'minPostsPerGroup'), DEFAULT_MIN_SAMPLE, 1, 1000, true, 'ranking.minPostsPerGroup', notices);
  const rawDims = own(rk, 'dimensions');
  let dimensions: Dimension[] = ['format', 'topic'];
  if (rawDims !== undefined) {
    if (Array.isArray(rawDims) && rawDims.every((d) => d === 'format' || d === 'topic')) {
      dimensions = (['format', 'topic'] as Dimension[]).filter((d) => (rawDims as unknown[]).includes(d));
    } else notices.push({ code: 'invalid_option', severity: 'limiting', message: 'Список измерений рейтинга некорректен, использованы format и topic.' });
  }
  return {
    assumptions: { maturityHours, targetAgeHours, targetAgeToleranceHours: tolerance, minSampleForComparison: minSample },
    ranking: {
      metric,
      statistic,
      minPostsPerGroup,
      dimensions,
      allowed: {
        format: vocabulary(own(rk, 'allowedFormats'), 'allowedFormats', notices),
        topic: vocabulary(own(rk, 'allowedTopics'), 'allowedTopics', notices),
      },
    },
  };
}

// ───────────── Окна ─────────────

interface ParsedWindow {
  startMs: number;
  endMs: number;
  listingComplete: boolean | null;
}

function parseWindow(raw: unknown): ParsedWindow | null {
  if (!isPlainRecord(raw)) return null;
  const startMs = parseInstant(own(raw, 'start'));
  const endMs = parseInstant(own(raw, 'end'));
  if (startMs === null || endMs === null || startMs >= endMs) return null;
  const lc = own(raw, 'listingComplete');
  return { startMs, endMs, listingComplete: typeof lc === 'boolean' ? lc : null };
}

function inWindow(post: NormalizedPost, w: ParsedWindow): boolean {
  return post.publishedAtMs >= w.startMs && post.publishedAtMs < w.endMs;
}

function windowInfo(w: ParsedWindow, observedAtMs: number): WindowInfo {
  return {
    start: formatInstant(w.startMs),
    end: formatInstant(w.endMs),
    durationHours: (w.endMs - w.startMs) / MS_PER_HOUR,
    closedAtObservation: w.endMs <= observedAtMs,
    listingComplete: w.listingComplete,
  };
}

function isEligible(post: NormalizedPost, a: EffectiveAssumptions): boolean {
  if (post.ageHours < a.maturityHours) return false;
  if (a.targetAgeHours !== null && a.targetAgeToleranceHours !== null) {
    return Math.abs(post.ageHours - a.targetAgeHours) <= a.targetAgeToleranceHours;
  }
  return true;
}

// ───────────── Периоды ─────────────

function valueOf(post: NormalizedPost, name: SummaryName): number | null {
  return name === 'interactions' ? post.interactions : name === 'engagementRate' ? post.engagementRate : post.metrics[name];
}

function summarizePosts(posts: readonly NormalizedPost[]): Record<SummaryName, MetricSummary> {
  const out = {} as Record<SummaryName, MetricSummary>;
  for (const name of SUMMARY_NAMES) {
    out[name] = summarize(posts.map((p) => valueOf(p, name)), name !== 'engagementRate');
  }
  return out;
}

function summarizePeriod(posts: readonly NormalizedPost[], info: WindowInfo, a: EffectiveAssumptions): PeriodSummary {
  const eligible = posts.filter((p) => isEligible(p, a));
  const metrics = summarizePosts(posts);
  const coverage = {} as PeriodSummary['coverage'];
  for (const name of METRIC_NAMES) {
    const m = metrics[name];
    coverage[name] = { known: m.known, unknown: m.unknown, knownShare: ratio(m.known, posts.length) };
  }
  const withRate = posts.filter((p) => p.engagementRate !== null);
  const totalInteractions = withRate.length ? safeSum(withRate.map((p) => p.interactions as number)) : null;
  const totalViews = withRate.length ? safeSum(withRate.map((p) => p.metrics.views as number)) : null;
  const ages = posts.map((p) => p.ageHours).sort((x, y) => x - y);
  return {
    window: info,
    postCount: posts.length,
    eligiblePostCount: eligible.length,
    ineligiblePostCount: posts.length - eligible.length,
    metrics,
    coverage,
    engagement: {
      postsWithRate: withRate.length,
      postsWithZeroViews: posts.filter((p) => p.metrics.views === 0).length,
      totalInteractions,
      totalViews,
      aggregateRate: ratio(totalInteractions, totalViews),
    },
    observationAgeHours: { min: ages.length ? ages[0] : null, median: medianOf(ages), max: ages.length ? ages[ages.length - 1] : null },
  };
}

// ───────────── Сравнение ─────────────

function change(current: number | null, previous: number | null, sampleOk: boolean): Change {
  if (current === null || previous === null) return { current, previous, absolute: null, relative: null, note: 'unavailable' };
  if (!sampleOk) return { current, previous, absolute: null, relative: null, note: 'insufficient_sample' };
  const absolute = current - previous;
  const relative = ratio(absolute, previous);
  return { current, previous, absolute, relative, note: relative === null ? 'relative_undefined_previous_zero' : 'ok' };
}

function compareWindows(
  currentPosts: readonly NormalizedPost[],
  previousPosts: readonly NormalizedPost[],
  assumptions: EffectiveAssumptions,
): Pick<Comparison, 'metrics'> {
  const cur = summarizePosts(currentPosts.filter((p) => isEligible(p, assumptions)));
  const prev = summarizePosts(previousPosts.filter((p) => isEligible(p, assumptions)));
  const metrics: Partial<Record<SummaryName, MetricComparison>> = {};
  for (const name of SUMMARY_NAMES) {
    const sampleOk = cur[name].known >= assumptions.minSampleForComparison && prev[name].known >= assumptions.minSampleForComparison;
    metrics[name] = {
      currentKnown: cur[name].known,
      previousKnown: prev[name].known,
      median: change(cur[name].median, prev[name].median, sampleOk),
      mean: change(cur[name].mean, prev[name].mean, sampleOk),
    };
  }
  return { metrics };
}

// ───────────── Рейтинги ─────────────

const METRIC_RU: Record<SummaryName, string> = {
  views: 'просмотры',
  likes: 'лайки',
  replies: 'ответы',
  reposts: 'репосты',
  shares: 'поделились',
  interactions: 'взаимодействия (лайки+ответы+репосты+поделились)',
  engagementRate: 'доля взаимодействий на просмотр',
};

function statOf(values: readonly number[], statistic: Statistic): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  if (statistic === 'median') return medianOf(sorted);
  const total = safeSum(sorted);
  // Доли (не целые) суммируем напрямую: для engagementRate безопасность целых не требуется.
  return total !== null ? total / sorted.length : sorted.reduce((a, b) => a + b, 0) / sorted.length;
}

function rankDimension(dimension: Dimension, posts: readonly NormalizedPost[], cfg: ResolvedRanking): DimensionRanking {
  const base: DimensionRanking = { dimension, status: 'no_eligible_posts', ranked: [], unranked: [], unlabeledPosts: 0, unrecognizedLabels: [] };
  if (posts.length === 0) return base;
  const allowed = cfg.allowed[dimension];
  const groups = new Map<string, NormalizedPost[]>();
  const foreign = new Map<string, number>();
  for (const p of posts) {
    const label = dimension === 'format' ? p.format : p.topic;
    if (label === null) {
      base.unlabeledPosts++;
    } else if (allowed && !allowed.has(label)) {
      foreign.set(label, (foreign.get(label) ?? 0) + 1);
    } else {
      const list = groups.get(label);
      if (list) list.push(p);
      else groups.set(label, [p]);
    }
  }
  base.unrecognizedLabels = [...foreign.entries()]
    .sort((a, b) => b[1] - a[1] || compareText(a[0], b[0]))
    .slice(0, MAX_UNRECOGNIZED)
    .map(([label, n]) => ({ label, posts: n }));

  const overallValues = posts.map((p) => valueOf(p, cfg.metric)).filter((v): v is number => v !== null);
  const overall = statOf(overallValues, cfg.statistic);

  const candidates: { label: string; posts: number; knownPosts: number; value: number }[] = [];
  const unranked: UnrankedGroup[] = [];
  for (const label of [...groups.keys()].sort(compareText)) {
    const list = groups.get(label)!;
    const known = list.map((p) => valueOf(p, cfg.metric)).filter((v): v is number => v !== null);
    const value = statOf(known, cfg.statistic);
    if (value === null || known.length < cfg.minPostsPerGroup) unranked.push({ label, posts: list.length, knownPosts: known.length, reason: 'insufficient_sample' });
    else candidates.push({ label, posts: list.length, knownPosts: known.length, value });
  }
  base.unranked = unranked;
  if (candidates.length < 2) {
    base.status = 'insufficient_groups';
    return base;
  }
  candidates.sort((a, b) => b.value - a.value || compareText(a.label, b.label));
  const ranked: RankedGroup[] = candidates.map((c) => ({
    label: c.label,
    rank: 1 + candidates.filter((o) => o.value > c.value).length,
    posts: c.posts,
    knownPosts: c.knownPosts,
    value: c.value,
    ratioToOverall: ratio(c.value, overall),
  }));
  base.ranked = ranked;
  base.status = 'ranked';
  return base;
}

function buildRankings(posts: readonly NormalizedPost[], cfg: ResolvedRanking, assumptions: EffectiveAssumptions): Rankings {
  const eligible = posts.filter((p) => isEligible(p, assumptions));
  const notRequested = (dimension: Dimension): DimensionRanking => ({ dimension, status: 'not_requested', ranked: [], unranked: [], unlabeledPosts: 0, unrecognizedLabels: [] });
  const stat = cfg.statistic === 'median' ? 'медиана' : 'среднее';
  return {
    criterion: {
      metric: cfg.metric,
      statistic: cfg.statistic,
      minPostsPerGroup: cfg.minPostsPerGroup,
      window: 'current',
      description:
        `Группы упорядочены по убыванию: ${stat} на пост — ${METRIC_RU[cfg.metric]}, посты текущего окна, прошедшие правила возраста; ` +
        `в группе нужно не менее ${cfg.minPostsPerGroup} постов с известным значением, ранжируются минимум две группы; равные значения делят место.`,
    },
    formats: cfg.dimensions.includes('format') ? rankDimension('format', eligible, cfg) : notRequested('format'),
    topics: cfg.dimensions.includes('topic') ? rankDimension('topic', eligible, cfg) : notRequested('topic'),
  };
}

// ───────────── Сборка отчёта ─────────────

function emptyComparison(status: Comparison['status'], reasons: string[] = []): Comparison {
  return { status, reasons, gapHours: null, basis: BASIS, metrics: {} };
}

function invalid(code: string, message: string): AnalyticsReport {
  return {
    schema: ANALYTICS_REPORT_SCHEMA,
    status: 'invalid_input',
    reasons: [{ code, severity: 'limiting', message }],
    observation: null,
    intake: null,
    periods: { current: null, previous: null },
    comparison: emptyComparison('not_requested'),
    rankings: null,
    assumptions: null,
    interpretation: { causalClaims: false, forecastClaims: false, rules: [...INTERPRETATION_RULES] },
  };
}

function parseScope(raw: unknown): AnalyticsScope | null {
  const platform = own(raw, 'platform');
  const accountRef = own(raw, 'accountRef');
  if (platform !== 'threads' || typeof accountRef !== 'string' || !ACCOUNT_PATTERN.test(accountRef)) return null;
  return { platform: 'threads', accountRef };
}

function parseSources(raw: unknown): { provider: string; dataset: string | null; retrievedAt: string | null }[] {
  if (!Array.isArray(raw)) return [];
  const out: { provider: string; dataset: string | null; retrievedAt: string | null }[] = [];
  for (const item of raw.slice(0, 20)) {
    const provider = own(item, 'provider');
    if (typeof provider !== 'string' || !SOURCE_PATTERN.test(provider)) continue;
    const dataset = own(item, 'dataset');
    const retrieved = parseInstant(own(item, 'retrievedAt'));
    out.push({
      provider,
      dataset: typeof dataset === 'string' && SOURCE_PATTERN.test(dataset) ? dataset : null,
      retrievedAt: retrieved === null ? null : formatInstant(retrieved),
    });
  }
  return out.sort((a, b) => compareText(a.provider, b.provider) || compareText(a.dataset ?? '', b.dataset ?? '') || compareText(a.retrievedAt ?? '', b.retrievedAt ?? ''));
}

/**
 * Единственная точка входа ядра. Чистая функция: не читает время, окружение и сеть,
 * не изменяет переданные объекты, не хранит состояние между вызовами.
 * Не бросает исключений на некорректных данных — возвращает отчёт со статусом и причинами.
 */
export function buildAnalyticsReport(input: unknown, options?: unknown): AnalyticsReport {
  try {
    return build(input, options);
  } catch {
    return invalid('internal_error', 'Не удалось разобрать входные данные.');
  }
}

function build(input: unknown, options: unknown): AnalyticsReport {
  if (!isPlainRecord(input)) return invalid('input_not_object', 'Вход должен быть объектом.');
  if (own(input, 'schema') !== ANALYTICS_INPUT_SCHEMA) return invalid('schema_mismatch', `Ожидается schema ${ANALYTICS_INPUT_SCHEMA}.`);
  const observedAtMs = parseInstant(own(input, 'observedAt'));
  if (observedAtMs === null) return invalid('observed_at_invalid', 'observedAt должен быть моментом ISO 8601 с часовым поясом.');
  const scope = parseScope(own(input, 'scope'));
  if (!scope) return invalid('scope_invalid', 'scope должен содержать platform "threads" и непрозрачный accountRef.');
  const rawPosts = own(input, 'posts');
  if (!Array.isArray(rawPosts)) return invalid('posts_not_array', 'posts должен быть массивом.');
  if (rawPosts.length > MAX_POSTS) return invalid('too_many_posts', `Не более ${MAX_POSTS} постов за один отчёт.`);
  const windows = own(input, 'windows');
  const current = parseWindow(own(windows, 'current'));
  if (!current) return invalid('current_window_invalid', 'windows.current должен иметь start < end в формате ISO 8601 с часовым поясом.');

  const notices: Notice[] = [];
  const { assumptions, ranking } = resolveOptions(options, notices);

  const rawPrevious = own(windows, 'previous');
  const previousRequested = rawPrevious !== undefined && rawPrevious !== null;
  const previous = previousRequested ? parseWindow(rawPrevious) : null;
  if (previousRequested && !previous) {
    notices.push({ code: 'previous_window_invalid', severity: 'limiting', message: 'Предыдущее окно некорректно: сравнение не выполнено.', window: 'previous' });
  }

  const sources = parseSources(own(input, 'sources'));
  if (sources.length === 0) notices.push({ code: 'source_missing', severity: 'limiting', message: 'Источник данных не указан: происхождение метрик не подтверждено.' });

  const { posts, intake } = normalizePosts(rawPosts, scope, observedAtMs);
  const curPosts = posts.filter((p) => inWindow(p, current));
  const prevPosts = previous ? posts.filter((p) => inWindow(p, previous)) : [];
  intake.outsideWindows = posts.filter((p) => !inWindow(p, current) && !(previous && inWindow(p, previous))).length;

  addIntakeNotices(intake, notices);

  const curInfo = windowInfo(current, observedAtMs);
  const prevInfo = previous ? windowInfo(previous, observedAtMs) : null;
  const currentSummary = summarizePeriod(curPosts, curInfo, assumptions);
  const previousSummary = previous && prevInfo ? summarizePeriod(prevPosts, prevInfo, assumptions) : null;

  if (!curInfo.closedAtObservation) notices.push({ code: 'window_not_closed', severity: 'limiting', message: 'Текущее окно ещё не закончилось к моменту наблюдения: данные неполные.', window: 'current' });
  if (current.listingComplete === false) notices.push({ code: 'listing_truncated', severity: 'limiting', message: 'Список постов текущего окна усечён лимитом источника.', window: 'current' });
  else if (current.listingComplete === null) notices.push({ code: 'listing_completeness_unknown', severity: 'info', message: 'Неизвестно, получены ли все посты текущего окна.', window: 'current' });

  if (curPosts.length === 0) {
    return finish('empty', notices, scope, observedAtMs, sources, intake, currentSummary, previousSummary, emptyComparison(previous ? 'not_comparable' : 'not_requested', previous ? ['no_posts_in_current_window'] : []), null, assumptions);
  }
  if (currentSummary.eligiblePostCount === 0) notices.push({ code: 'no_eligible_posts', severity: 'limiting', message: 'Нет постов, достаточно «созревших» для сравнения и рейтингов (см. maturityHours).', window: 'current' });
  const gaps = METRIC_NAMES.filter((name) => currentSummary.coverage[name].unknown > 0).map((name) => `${name} — у ${currentSummary.coverage[name].unknown}`);
  if (gaps.length > 0) {
    notices.push({
      code: 'metric_coverage_incomplete',
      severity: 'limiting',
      message: `Нет данных по постам текущего окна (всего ${currentSummary.postCount}): ${gaps.join(', ')}.`,
      window: 'current',
    });
  }

  const comparison = previousRequested ? buildComparison(current, previous, curInfo, prevInfo, curPosts, prevPosts, currentSummary, previousSummary, assumptions) : emptyComparison('not_requested');
  if (comparison.status === 'not_comparable') notices.push({ code: 'comparison_not_comparable', severity: 'limiting', message: `Периоды не сравнены: ${comparison.reasons.join(', ')}.` });

  const rankings = buildRankings(curPosts, ranking, assumptions);
  for (const dim of [rankings.formats, rankings.topics]) {
    if (dim.status === 'insufficient_groups' || dim.status === 'no_eligible_posts') {
      notices.push({ code: 'ranking_unavailable', severity: 'limiting', message: `Рейтинг (${dim.dimension}) не построен: ${dim.status}.` });
    }
  }
  const hasLimiting = notices.some((n) => n.severity === 'limiting');
  return finish(hasLimiting ? 'partial' : 'ok', notices, scope, observedAtMs, sources, intake, currentSummary, previousSummary, comparison, rankings, assumptions);
}

function addIntakeNotices(intake: Intake, notices: Notice[]): void {
  const e = intake.excluded;
  const benign = new Set(['duplicate_identical']);
  const dataQuality = Object.entries(e).filter(([reason]) => !benign.has(reason));
  const n = dataQuality.reduce((sum, [, v]) => sum + (v ?? 0), 0);
  if (n > 0) notices.push({ code: 'posts_excluded', severity: 'limiting', message: `Отклонено или объединено записей: ${n} (см. intake.excluded).` });
  if (e.duplicate_identical) notices.push({ code: 'duplicates_merged', severity: 'info', message: `Повторяющихся записей схлопнуто: ${e.duplicate_identical}.` });
  const bad = Object.values(intake.invalidMetricValues).reduce((s, v) => s + (v ?? 0), 0);
  if (bad > 0) notices.push({ code: 'invalid_metric_values', severity: 'limiting', message: `Некорректных значений метрик заменено на «недоступно»: ${bad}.` });
  if (intake.postsWithoutMetricsObject > 0) notices.push({ code: 'metrics_missing', severity: 'limiting', message: `Постов без объекта metrics: ${intake.postsWithoutMetricsObject}.` });
  const labels = Object.values(intake.invalidLabels).reduce((s, v) => s + (v ?? 0), 0);
  if (labels > 0) notices.push({ code: 'invalid_labels', severity: 'info', message: `Некорректных меток формата/темы проигнорировано: ${labels}.` });
}

function buildComparison(
  current: ParsedWindow,
  previous: ParsedWindow | null,
  curInfo: WindowInfo,
  prevInfo: WindowInfo | null,
  curPosts: readonly NormalizedPost[],
  prevPosts: readonly NormalizedPost[],
  curSummary: PeriodSummary,
  prevSummary: PeriodSummary | null,
  assumptions: EffectiveAssumptions,
): Comparison {
  if (!previous || !prevInfo || !prevSummary) return emptyComparison('not_comparable', ['previous_window_invalid']);
  const reasons: string[] = [];
  if (current.endMs - current.startMs !== previous.endMs - previous.startMs) reasons.push('window_length_mismatch');
  if (previous.endMs > current.startMs) reasons.push('windows_not_sequential');
  if (!curInfo.closedAtObservation || !prevInfo.closedAtObservation) reasons.push('window_not_closed');
  if (current.listingComplete === false || previous.listingComplete === false) reasons.push('listing_truncated');
  if (current.listingComplete === null || previous.listingComplete === null) reasons.push('listing_completeness_unknown');
  if (curSummary.eligiblePostCount < assumptions.minSampleForComparison || prevSummary.eligiblePostCount < assumptions.minSampleForComparison) {
    reasons.push('insufficient_eligible_posts');
  }
  const gapHours = previous.endMs <= current.startMs ? (current.startMs - previous.endMs) / MS_PER_HOUR : null;
  if (reasons.length > 0) return { status: 'not_comparable', reasons, gapHours, basis: BASIS, metrics: {} };
  return { status: 'comparable', reasons: [], gapHours, basis: BASIS, ...compareWindows(curPosts, prevPosts, assumptions) };
}

function finish(
  status: AnalyticsReport['status'],
  notices: Notice[],
  scope: AnalyticsScope,
  observedAtMs: number,
  sources: { provider: string; dataset: string | null; retrievedAt: string | null }[],
  intake: Intake,
  current: PeriodSummary,
  previous: PeriodSummary | null,
  comparison: Comparison,
  rankings: Rankings | null,
  assumptions: EffectiveAssumptions,
): AnalyticsReport {
  return {
    schema: ANALYTICS_REPORT_SCHEMA,
    status,
    reasons: notices,
    observation: {
      observedAt: formatInstant(observedAtMs),
      scope,
      sources,
      units: {
        counts: 'целые числа, накопленные к моменту наблюдения',
        rates: 'доля (взаимодействия на один просмотр), не проценты',
        age: 'часы',
        timestamps: 'ISO 8601, UTC',
      },
    },
    intake,
    periods: { current, previous },
    comparison,
    rankings,
    assumptions,
    interpretation: { causalClaims: false, forecastClaims: false, rules: [...INTERPRETATION_RULES] },
  };
}
