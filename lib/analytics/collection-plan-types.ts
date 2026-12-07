// OHV-MCP-006D — контракт планировщика сбора исторических снимков.
// Только типы и константы. Это не исполнитель расписания: результат — ограниченный план одного прохода.
import type { HistoryScope } from './history-types';
import type { StoredHistoryRecord, StorageSource } from './history-storage-types';

export const COLLECTION_PLAN_INPUT_SCHEMA = 'ohv.analytics.collection.plan.input/1' as const;
export const COLLECTION_PLAN_RESULT_SCHEMA = 'ohv.analytics.collection.plan.result/1' as const;

/** Публикаций в списке, записей истории и попыток — не более этого числа каждого. */
export const MAX_PLAN_RECORDS = 10_000;
/** Размер страницы Zernio readAnalytics (первая страница). */
export const PROVIDER_PAGE_SIZE = 25;
/** Верхняя граница числа заданий за проход. */
export const MAX_PLAN_PAGES = 10;
/** GET на одно задание: проверка аккаунта + запрос аналитики. */
export const REQUESTS_PER_JOB = 2;

export const PLAN_TARGET_AGES = [24, 72, 168] as const;
export type PlanTargetAge = (typeof PLAN_TARGET_AGES)[number];

// ───────────── Вход ─────────────

export interface CollectionPlanWindow {
  /** Включительно. ISO 8601 с поясом. */
  start: string;
  /** Не включительно. */
  end: string;
  /** Явно true | false | null. Из истории не выводится. */
  listingComplete: boolean | null;
  /** Публикации окна, полученные независимо от истории снимков. Уникальные postId. */
  posts: { postId: string; publishedAt: string }[];
}

export interface CollectionAttempt {
  /** Дата публикации (UTC), YYYY-MM-DD. */
  publicationDate: string;
  /** Явное время последней попытки запроса за эту дату. Не в будущем. */
  attemptedAt: string;
}

export interface CollectionPlanInput {
  schema: typeof COLLECTION_PLAN_INPUT_SCHEMA;
  reportAt: string;
  cutoffAt: string;
  maxRecords: number;
  targetAgeHours: PlanTargetAge;
  toleranceHours: number;
  /** 0…10. */
  maxPages: number;
  /** Ориентир оставшейся квоты (целое ≥ 0). Не разрешение на запрос: реальную квоту проверяет серверный модуль перед каждым GET. */
  remainingRequests: number;
  /** 1…1440. */
  cooldownMinutes: number;
  scope: HistoryScope;
  source: StorageSource;
  window: CollectionPlanWindow;
  /** Принятые записи истории (формат 006B). */
  history: StoredHistoryRecord[];
  /** Не более одной записи на дату публикации. */
  lastAttempts: CollectionAttempt[];
}

// ───────────── Выход ─────────────

export type CollectionPlanStatus = 'ok' | 'refused' | 'invalid_input';

export interface CollectionJob {
  /** Порядок исполнения в плане (1 — самый срочный). */
  order: number;
  /** UTC-дата публикации; fromDate = toDate = publicationDate. */
  publicationDate: string;
  fromDate: string;
  toDate: string;
  /** Наименьший крайний момент среди due-публикаций этой даты. */
  earliestDeadline: string;
  duePostCount: number;
  /** Опубликованных в эту UTC-дату постов в проверенном списке (включая не due). */
  listedPostsOnDate: number;
  estimatedMaxRequests: 2;
  /**
   * Собственные due-публикации из проверенного списка (до 25, по крайнему моменту, затем по id).
   * Только диагностическая подсказка: это не фильтр запроса, провайдер вернёт свою страницу.
   */
  expectedPostIds: string[];
  expectedPostIdsTruncated: boolean;
  /** true, если полное получение нельзя ожидать по известным причинам (см. riskFlags). */
  partialOrCapacityRisk: boolean;
  /** Содержит 'partial_or_capacity_risk' и конкретные причины: listing_incomplete, listing_completeness_unknown, window_does_not_cover_day, day_not_closed, known_posts_exceed_page. */
  riskFlags: string[];
}

export interface SkippedDay {
  publicationDate: string;
  reason: 'cooldown' | 'deferred_budget';
  earliestDeadline: string;
  duePostCount: number;
  /** Только для cooldown: attemptedAt + cooldownMinutes. */
  cooldownEndsAt: string | null;
  /** Для cooldown: окончание паузы не позже крайнего момента; иначе дата пропущена до конца допуска. */
  cooldownEndsBeforeDeadline: boolean | null;
}

export interface CollectionPlanCounts {
  /** Единицы: публикации проверенного списка. listed = covered + early + missed + due. */
  posts: {
    listed: number;
    covered: number;
    early: number;
    missed: number;
    due: number;
    /** due = dueInJobs + dueInCooldown + dueInDeferredBudget. */
    dueInJobs: number;
    dueInCooldown: number;
    dueInDeferredBudget: number;
    /** Из early/due/missed: у ближайшего момента есть конфликт (измерением он не считается). */
    withNearestConflict: number;
    /** Из covered: у выбранного снимка неизвестны views, likes, comments или shares (остаются null, не 0). */
    coveredWithUnknownMetrics: number;
  };
  /** Единицы: UTC-даты публикации с due-постами. dueDays = cooldown + deferred_budget + planned. */
  days: { dueDays: number; cooldown: number; deferred_budget: number; planned: number };
  maxJobs: number;
  estimatedMaxRequests: number;
  history: { received: number; retained: number; expiredByCutoff: number; identicalCollapsed: number; conflictedKeys: number };
  listing: { posts: number; identicalDuplicatesCollapsed: number };
  attempts: { received: number; identicalCollapsed: number };
}

export interface CollectionPlanResult {
  schema: typeof COLLECTION_PLAN_RESULT_SCHEMA;
  /** ok — план построен (возможно, пустой); refused — повреждённая или чрезмерная история; invalid_input — вход не распознан. При не-ok jobs пуст. */
  status: CollectionPlanStatus;
  reasons: { code: string; message: string }[];
  jobs: CollectionJob[];
  skipped: SkippedDay[];
  counts: CollectionPlanCounts | null;
  /** Ближайшая известная будущая граница, после которой план может измениться по времени: конец cooldown (не позже дедлайна) или начало допуска early-поста. Не прогноз квоты и не обещание запуска. */
  nextEligibleAt: string | null;
  nextEligibleBasis: 'cooldown_end' | 'early_window_start' | null;
  parameters: {
    reportAt: string; cutoffAt: string; maxRecords: number; targetAgeHours: number; toleranceHours: number;
    maxPages: number; remainingRequests: number; cooldownMinutes: number;
  } | null;
  /** Счётчики причин недопустимого входа или повреждённой истории (без идентификаторов). */
  details: Record<string, number> | null;
  listing: { completenessProven: false; declaredComplete: boolean | null };
  interpretation: {
    onePassPlanOnly: true;
    deliveryPromised: false;
    forecastsCoverage: false;
    predictsQuotaReset: false;
    autoRetry: false;
    rules: string[];
  };
}
