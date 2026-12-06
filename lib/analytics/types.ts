// OHV-MCP-003A — контракт аналитического ядра Охватыча.
// Чистые типы и константы: без I/O, без внешних зависимостей.
// Ядро принимает только уже авторизованные данные одного аккаунта (scope).
// Серверную выборку аккаунта и OAuth выполняет вызывающая сторона.

export const ANALYTICS_INPUT_SCHEMA = 'ohv.analytics.input/1' as const;
export const ANALYTICS_REPORT_SCHEMA = 'ohv.analytics.report/1' as const;

/** Счётчики, которые ядро знает. Других полей провайдера оно не придумывает. */
export const METRIC_NAMES = ['views', 'likes', 'replies', 'reposts', 'shares'] as const;
export type MetricName = (typeof METRIC_NAMES)[number];

/** Производные показатели поста. */
export const DERIVED_NAMES = ['interactions', 'engagementRate'] as const;
export type DerivedName = (typeof DERIVED_NAMES)[number];

export type SummaryName = MetricName | DerivedName;
export const SUMMARY_NAMES: readonly SummaryName[] = [...METRIC_NAMES, ...DERIVED_NAMES];

export type RankMetric = SummaryName;
export type Statistic = 'median' | 'mean';
export type Dimension = 'format' | 'topic';

// ───────────── Вход ─────────────

export interface AnalyticsScope {
  platform: 'threads';
  /** Непрозрачный идентификатор аккаунта, уже выбранный сервером. */
  accountRef: string;
}

export interface AnalyticsSourceInput {
  /** Метка источника, заданная вызывающей стороной (например «zernio»). Ядро не проверяет её по списку. */
  provider: string;
  /** Что именно прочитано (например «analytics»). */
  dataset?: string;
  /** Когда источник прочитан, ISO 8601 с часовым поясом. */
  retrievedAt?: string;
}

export interface AnalyticsWindowInput {
  /** Включительно. ISO 8601 с часовым поясом. */
  start: string;
  /** Не включительно. ISO 8601 с часовым поясом. */
  end: string;
  /** true — список постов окна получен целиком; false — усечён лимитом; null/не задано — неизвестно. */
  listingComplete?: boolean | null;
}

export interface AnalyticsPostInput {
  /** Идентификатор поста у провайдера (непрозрачная строка). */
  id: string;
  /** Время публикации, ISO 8601 с часовым поясом. */
  publishedAt: string;
  /** Когда прочитаны метрики этого поста. Если нет — берётся observedAt отчёта. */
  observedAt?: string;
  /** Если задано, обязано совпадать с scope.platform / scope.accountRef, иначе пост отклоняется. */
  platform?: string;
  accountRef?: string;
  /** Метка формата, заданная вызывающей стороной. Ядро её не выводит и не переименовывает. */
  format?: string | null;
  /** Метка темы, заданная вызывающей стороной. */
  topic?: string | null;
  /**
   * Накопленные к моменту наблюдения значения. Целое число ≥ 0 — измерено (0 — настоящий ноль).
   * null или отсутствие поля — значение недоступно. Для постов, у которых провайдер ещё не
   * синхронизировал метрики, адаптер обязан передать null, а не 0.
   */
  metrics?: Partial<Record<MetricName, number | null>> | null;
}

export interface AnalyticsInput {
  schema: typeof ANALYTICS_INPUT_SCHEMA;
  /** Момент, на который сняты метрики (если у поста нет своего observedAt). */
  observedAt: string;
  scope: AnalyticsScope;
  sources?: AnalyticsSourceInput[];
  windows: {
    current: AnalyticsWindowInput;
    /** Предыдущее окно для сравнения; не задано — сравнение не запрашивается. */
    previous?: AnalyticsWindowInput;
  };
  posts: AnalyticsPostInput[];
}

export interface RankingOptions {
  /** По какому показателю ранжируем. По умолчанию views. */
  metric?: RankMetric;
  /** По какой статистике на пост. По умолчанию median. */
  statistic?: Statistic;
  /** Минимум постов с известным значением в группе. По умолчанию 3. */
  minPostsPerGroup?: number;
  /** Что ранжировать. По умолчанию ['format', 'topic']. */
  dimensions?: Dimension[];
  /** Если задан — метки вне списка не ранжируются (попадают в unrecognizedLabels). */
  allowedFormats?: string[];
  allowedTopics?: string[];
}

export interface AnalyticsOptions {
  /** Пост учитывается в сравнении и рейтингах, только если к наблюдению ему ≥ этого числа часов. По умолчанию 72. */
  maturityHours?: number;
  /** Если задано — в сравнение и рейтинги попадают только посты с возрастом наблюдения в targetAgeHours ± tolerance. */
  targetAgeHours?: number;
  targetAgeToleranceHours?: number;
  /** Минимум постов с известным значением в каждом окне для вывода об изменении. По умолчанию 3. */
  minSampleForComparison?: number;
  ranking?: RankingOptions;
}

// ───────────── Выход ─────────────

export type NoticeSeverity = 'info' | 'limiting';

export interface Notice {
  /** Стабильный машинный код. */
  code: string;
  severity: NoticeSeverity;
  /** Короткое объяснение для автора, по-русски. */
  message: string;
  window?: 'current' | 'previous';
}

export const EXCLUSION_REASONS = [
  'malformed_post',
  'invalid_id',
  'scope_mismatch',
  'invalid_published_at',
  'invalid_observed_at',
  'published_after_observation',
  'observed_before_published',
  'observed_after_report',
  'duplicate_identical',
  'duplicate_superseded',
  'conflicting_duplicate',
] as const;
export type ExclusionReason = (typeof EXCLUSION_REASONS)[number];

export interface Intake {
  /** Сколько записей пришло. received = accepted + сумма excluded. */
  received: number;
  /** Сколько уникальных постов прошло проверки. */
  accepted: number;
  excluded: Partial<Record<ExclusionReason, number>>;
  /** Принятые посты, не попавшие ни в одно окно. */
  outsideWindows: number;
  /** Сколько значений метрик отброшено как некорректные (стали null), по полям. */
  invalidMetricValues: Partial<Record<MetricName, number>>;
  postsWithoutMetricsObject: number;
  invalidLabels: Partial<Record<Dimension, number>>;
  /** Примеры отклонённых идентификаторов (до 10) — только прошедшие проверку формата. */
  excludedIdSample: string[];
}

export interface MetricSummary {
  /** Постов с известным значением (включая настоящие нули). */
  known: number;
  /** Постов, где значение недоступно (null). */
  unknown: number;
  /** Из known — постов с измеренным нулём. */
  zero: number;
  /** Сумма по known-постам. Не оценка по всем постам. null: нет известных значений, переполнение или показатель не суммируется. */
  total: number | null;
  mean: number | null;
  median: number | null;
  min: number | null;
  max: number | null;
}

export interface WindowInfo {
  start: string;
  end: string;
  durationHours: number;
  /** Окно закончилось не позже момента наблюдения. */
  closedAtObservation: boolean;
  listingComplete: boolean | null;
}

export interface PeriodSummary {
  window: WindowInfo;
  postCount: number;
  /** Посты, прошедшие правила возраста (maturity / targetAge): только они участвуют в сравнении и рейтингах. */
  eligiblePostCount: number;
  ineligiblePostCount: number;
  metrics: Record<SummaryName, MetricSummary>;
  coverage: Record<MetricName, { known: number; unknown: number; knownShare: number | null }>;
  engagement: {
    postsWithRate: number;
    postsWithZeroViews: number;
    totalInteractions: number | null;
    totalViews: number | null;
    /** Σ взаимодействий / Σ просмотров по постам, где известны оба; null при нулевом или недоступном знаменателе. */
    aggregateRate: number | null;
  };
  observationAgeHours: { min: number | null; median: number | null; max: number | null };
}

export interface Change {
  current: number | null;
  previous: number | null;
  absolute: number | null;
  /** (current − previous) / previous; null, если previous не больше нуля или недоступно. */
  relative: number | null;
  note: 'ok' | 'insufficient_sample' | 'unavailable' | 'relative_undefined_previous_zero';
}

export interface MetricComparison {
  currentKnown: number;
  previousKnown: number;
  median: Change;
  mean: Change;
}

export type ComparisonStatus = 'not_requested' | 'comparable' | 'not_comparable';

export interface Comparison {
  status: ComparisonStatus;
  /** Коды причин отказа (пусто при comparable/not_requested). */
  reasons: string[];
  gapHours: number | null;
  /** Правило сравнения, применённое ядром. */
  basis: string;
  metrics: Partial<Record<SummaryName, MetricComparison>>;
}

export interface RankedGroup {
  label: string;
  /** Соревновательный ранг: равные значения делят место (1, 1, 3). */
  rank: number;
  posts: number;
  knownPosts: number;
  value: number;
  /** value / значение той же статистики по всем подходящим постам; null, если оно не больше нуля. */
  ratioToOverall: number | null;
}

export interface UnrankedGroup {
  label: string;
  posts: number;
  knownPosts: number;
  reason: 'insufficient_sample';
}

export interface DimensionRanking {
  dimension: Dimension;
  status: 'ranked' | 'insufficient_groups' | 'no_eligible_posts' | 'not_requested';
  ranked: RankedGroup[];
  unranked: UnrankedGroup[];
  /** Подходящие посты без метки (или с некорректной меткой). */
  unlabeledPosts: number;
  /** Метки вне переданного словаря (до 20). */
  unrecognizedLabels: { label: string; posts: number }[];
}

export interface Rankings {
  criterion: {
    metric: RankMetric;
    statistic: Statistic;
    minPostsPerGroup: number;
    window: 'current';
    description: string;
  };
  formats: DimensionRanking;
  topics: DimensionRanking;
}

export interface EffectiveAssumptions {
  maturityHours: number;
  targetAgeHours: number | null;
  targetAgeToleranceHours: number | null;
  minSampleForComparison: number;
}

export type ReportStatus = 'ok' | 'partial' | 'empty' | 'invalid_input';

export interface AnalyticsReport {
  schema: typeof ANALYTICS_REPORT_SCHEMA;
  /**
   * ok — расчёт полный, ограничивающих замечаний нет;
   * partial — рассчитано, но есть ограничивающие замечания (см. reasons);
   * empty — вход корректен, но в текущем окне нет постов;
   * invalid_input — вход не распознан, расчёта нет.
   */
  status: ReportStatus;
  reasons: Notice[];
  observation: {
    observedAt: string;
    scope: AnalyticsScope;
    sources: { provider: string; dataset: string | null; retrievedAt: string | null }[];
    units: {
      counts: 'целые числа, накопленные к моменту наблюдения';
      rates: 'доля (взаимодействия на один просмотр), не проценты';
      age: 'часы';
      timestamps: 'ISO 8601, UTC';
    };
  } | null;
  intake: Intake | null;
  periods: { current: PeriodSummary | null; previous: PeriodSummary | null };
  comparison: Comparison;
  rankings: Rankings | null;
  assumptions: EffectiveAssumptions | null;
  interpretation: {
    causalClaims: false;
    forecastClaims: false;
    rules: string[];
  };
}
