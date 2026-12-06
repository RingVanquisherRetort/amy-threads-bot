// OHV-MCP-006A — контракт выбора исторических снимков на одинаковом возрасте.
// Только типы и константы. Ядро 003A/004 не меняется: модуль готовит для него вход.
import type { AnalyticsInput, AnalyticsOptions, MetricName } from './types';

export const HISTORY_INPUT_SCHEMA = 'ohv.analytics.history.input/1' as const;
export const HISTORY_RESULT_SCHEMA = 'ohv.analytics.history.result/1' as const;

/** Максимум записей одного типа (снимки; публикации во всех окнах вместе). */
export const MAX_HISTORY_RECORDS = 10_000;

export const TARGET_AGES = Object.freeze([24, 72, 168] as const);
export type TargetAge = (typeof TARGET_AGES)[number];

/**
 * Семантика источника (один набор — одна семантика):
 * - zernio-threads/1: `comments` → replies; `shares` = репосты + цитирования вместе; отдельных `reposts` нет (всегда null).
 * - canonical/1: поля контракта 003A как есть.
 */
export const SOURCE_SEMANTICS = Object.freeze(['zernio-threads/1', 'canonical/1'] as const);
export type SourceSemantics = (typeof SOURCE_SEMANTICS)[number];

// ───────────── Вход ─────────────

export interface HistoryScope {
  workspaceId: string;
  platform: 'threads';
  accountRef: string;
}

export interface HistoryListedPost {
  postId: string;
  publishedAt: string;
}

export interface HistoryWindowInput {
  /** Включительно. */
  start: string;
  /** Не включительно. */
  end: string;
  /** Обязательно явно: true | false | null. Из числа снимков не выводится. */
  listingComplete: boolean | null;
  /** Публикации окна, полученные независимо от снимков. */
  posts: HistoryListedPost[];
}

export interface HistorySnapshotInput {
  scope: HistoryScope;
  /** Если задан — должен совпадать с источником набора. */
  source?: { provider: string; semantics: SourceSemantics };
  postId: string;
  publishedAt: string;
  /** Фактическое время обновления метрик. null/нет — неизвестно: снимок не используется. */
  snapshotAt: string | null;
  /** Когда снимок прочитан у источника. Не заменяет snapshotAt. */
  retrievedAt: string;
  syncStatus: 'synced' | 'pending' | 'unavailable';
  /** Для zernio-threads/1: views, likes, comments, shares. Для canonical/1: views, likes, replies, reposts, shares. */
  metrics?: Record<string, number | null> | null;
}

export interface HistoryInput {
  schema: typeof HISTORY_INPUT_SCHEMA;
  reportAt: string;
  scope: HistoryScope;
  source: { provider: string; semantics: SourceSemantics };
  windows: { current: HistoryWindowInput; previous?: HistoryWindowInput };
  snapshots: HistorySnapshotInput[];
}

export interface HistoryOptions {
  /** 24 | 72 | 168. По умолчанию 72. */
  targetAgeHours?: TargetAge;
  /** 0…12. По умолчанию 6. */
  toleranceHours?: number;
  /** Минимум постов с известным значением на показатель в каждом окне: целое 3…1000. По умолчанию 3. */
  minSampleForComparison?: number;
}

// ───────────── Выход ─────────────

export const SNAPSHOT_EXCLUSIONS = Object.freeze([
  'malformed_snapshot',
  'scope_mismatch',
  'source_mismatch',
  'invalid_post_id',
  'post_not_listed',
  'published_at_invalid',
  'published_at_mismatch',
  'sync_status_invalid',
  'sync_not_synced',
  'snapshot_at_unknown',
  'snapshot_at_invalid',
  'retrieved_at_invalid',
  'snapshot_before_published',
  'snapshot_in_future',
  'retrieved_before_snapshot',
  'retrieved_after_report',
  'outside_age_tolerance',
  'duplicate_identical',
  'conflicting_snapshot',
  'not_selected_farther',
] as const);
export type SnapshotExclusion = (typeof SNAPSHOT_EXCLUSIONS)[number];

export type HistoryWindowName = 'current' | 'previous';

export type NoMeasurementReason =
  | 'no_snapshot'
  | 'no_valid_snapshot'
  | 'no_snapshot_at_target_age'
  | 'conflicting_snapshot';

export interface SelectedSnapshotInfo {
  snapshotAt: string;
  retrievedAt: string;
  ageHours: number;
  /** |возраст − целевой возраст|, часы. */
  distanceHours: number;
}

export interface PostCoverage {
  postId: string;
  window: HistoryWindowName;
  status: 'selected' | 'no_measurement';
  reason: NoMeasurementReason | null;
  selected: SelectedSnapshotInfo | null;
  /** Отклонённые записи этого поста по причинам. */
  rejected: Partial<Record<SnapshotExclusion, number>>;
}

export interface WindowCoverage {
  start: string;
  end: string;
  /** Как передал вызывающий. */
  listingComplete: boolean | null;
  /** Что передаётся ядру: true только если подтверждено, все посты измерены и список без ошибок. */
  effectiveListingComplete: boolean | null;
  closedAtReport: boolean;
  listedPosts: number;
  invalidListedPosts: number;
  listingIssues: Record<string, number>;
  withMeasurement: number;
  withoutMeasurement: number;
  measuredShare: number | null;
  selectedAgeHours: { min: number | null; max: number | null };
  metrics: Record<MetricName, { known: number; unknown: number; zero: number }>;
}

export interface HistoryNotice {
  code: string;
  severity: 'info' | 'limiting';
  message: string;
  window?: HistoryWindowName;
}

export interface MetricReadiness {
  current: { known: number; unknown: number; zero: number };
  previous: { known: number; unknown: number; zero: number };
  /** Известных значений не меньше порога в каждом окне. */
  comparable: boolean;
}

export interface HistoryComparison {
  /** not_requested — previous не передан; ready — можно запрашивать сравнение у ядра; blocked — нельзя. */
  status: 'not_requested' | 'ready' | 'blocked';
  reasons: string[];
  metrics: Partial<Record<MetricName, MetricReadiness>>;
}

export type HistoryStatus = 'ok' | 'partial' | 'empty' | 'invalid_input';

export interface SnapshotSelectionResult {
  schema: typeof HISTORY_RESULT_SCHEMA;
  status: HistoryStatus;
  reasons: HistoryNotice[];
  selectedAge: {
    targetAgeHours: number;
    toleranceHours: number;
    minAgeHours: number;
    maxAgeHours: number;
    rule: string;
  } | null;
  intake: {
    received: number;
    /** received = selectedRecords + сумма excluded. */
    selectedRecords: number;
    excluded: Partial<Record<SnapshotExclusion, number>>;
    /** Принятые значения метрик, ставшие «неизвестно»: недопустимое число, конфликт псевдонимов, пересекающаяся метрика. */
    metricAdjustments: Partial<Record<'invalid_value' | 'alias_conflict' | 'overlapping_dropped', number>>;
  } | null;
  windows: { current: WindowCoverage | null; previous: WindowCoverage | null };
  posts: PostCoverage[];
  comparison: HistoryComparison;
  /** Готовый вход и параметры для buildAnalyticsReport; null при invalid_input. */
  analytics: { input: AnalyticsInput; options: AnalyticsOptions } | null;
  interpretation: { descriptiveOnly: true; causalClaims: false; forecastClaims: false; interpolation: false; rules: string[] };
}
