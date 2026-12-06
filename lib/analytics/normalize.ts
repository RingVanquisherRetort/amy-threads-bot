import { parseInstant, MS_PER_HOUR } from './time';
import { compareText } from './stats';
import {
  EXCLUSION_REASONS,
  METRIC_NAMES,
  type AnalyticsScope,
  type Dimension,
  type ExclusionReason,
  type Intake,
  type MetricName,
} from './types';

export interface NormalizedPost {
  id: string;
  publishedAtMs: number;
  observedAtMs: number;
  ageHours: number;
  format: string | null;
  topic: string | null;
  metrics: Record<MetricName, number | null>;
  /** Сумма likes+replies+reposts+shares; null, если хоть одно слагаемое неизвестно. */
  interactions: number | null;
  /** interactions / views; null при неизвестных частях или views ≤ 0. */
  engagementRate: number | null;
}

interface Candidate {
  id: string;
  publishedAtMs: number;
  observedAtMs: number;
  format: string | null;
  topic: string | null;
  metrics: Record<MetricName, number | null>;
  invalidMetrics: MetricName[];
  invalidLabels: Dimension[];
  hadMetricsObject: boolean;
}

const ID_PATTERN = /^[A-Za-z0-9_\-:.]{1,128}$/;
const LABEL_PATTERN = /^[\p{L}\p{N}][\p{L}\p{N} _\-./+&#]{0,63}$/u;
const MAX_ID_SAMPLE = 10;

/** Чтение только собственных полей: прототипы и геттеры чужих объектов не влияют на результат. */
export function own(obj: unknown, key: string): unknown {
  if (obj === null || typeof obj !== 'object') return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(obj, key);
  if (!descriptor) return undefined;
  if (!Object.prototype.hasOwnProperty.call(descriptor, 'value')) throw new Error('accessor_property');
  return descriptor.value;
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function validLabel(value: unknown): value is string {
  return typeof value === 'string' && LABEL_PATTERN.test(value);
}

/** Целое число ≥ 0 — измерено; всё остальное — недоступно. -0 приводится к 0. */
function cleanCount(value: unknown): { value: number | null; invalid: boolean } {
  if (value === null || value === undefined) return { value: null, invalid: false };
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return { value: value === 0 ? 0 : value, invalid: false };
  return { value: null, invalid: true };
}

function cleanLabel(value: unknown): { value: string | null; invalid: boolean } {
  if (value === null || value === undefined) return { value: null, invalid: false };
  if (typeof value !== 'string') return { value: null, invalid: true };
  const trimmed = value.trim();
  if (trimmed === '') return { value: null, invalid: false };
  return validLabel(trimmed) ? { value: trimmed, invalid: false } : { value: null, invalid: true };
}

function sameMetrics(a: Record<MetricName, number | null>, b: Record<MetricName, number | null>): boolean {
  return METRIC_NAMES.every((name) => a[name] === b[name]);
}

type Parsed = { ok: true; candidate: Candidate } | { ok: false; reason: ExclusionReason; id?: string };

function parseRecord(raw: unknown, scope: AnalyticsScope, reportObservedAtMs: number): Parsed {
  try {
    if (!isPlainRecord(raw)) return { ok: false, reason: 'malformed_post' };
    const id = own(raw, 'id');
    if (typeof id !== 'string' || !ID_PATTERN.test(id)) return { ok: false, reason: 'invalid_id' };

    const platform = own(raw, 'platform');
    const accountRef = own(raw, 'accountRef');
    if ((platform !== undefined && platform !== scope.platform) || (accountRef !== undefined && accountRef !== scope.accountRef)) {
      return { ok: false, reason: 'scope_mismatch' }; // Never echo a foreign post ID.
    }

    const publishedAtMs = parseInstant(own(raw, 'publishedAt'));
    if (publishedAtMs === null) return { ok: false, reason: 'invalid_published_at', id };

    const rawObserved = own(raw, 'observedAt');
    let observedAtMs = reportObservedAtMs;
    if (rawObserved !== undefined && rawObserved !== null) {
      const parsed = parseInstant(rawObserved);
      if (parsed === null) return { ok: false, reason: 'invalid_observed_at', id };
      observedAtMs = parsed;
    }
    if (observedAtMs > reportObservedAtMs) return { ok: false, reason: 'observed_after_report', id };
    if (publishedAtMs > reportObservedAtMs) return { ok: false, reason: 'published_after_observation', id };
    if (observedAtMs < publishedAtMs) return { ok: false, reason: 'observed_before_published', id };

    const metrics = Object.fromEntries(METRIC_NAMES.map((name) => [name, null])) as Record<MetricName, number | null>;
    const invalidMetrics: MetricName[] = [];
    const rawMetrics = own(raw, 'metrics');
    const hadMetricsObject = isPlainRecord(rawMetrics);
    if (hadMetricsObject) {
      for (const name of METRIC_NAMES) {
        const cleaned = cleanCount(own(rawMetrics, name));
        metrics[name] = cleaned.value;
        if (cleaned.invalid) invalidMetrics.push(name);
      }
    }

    const format = cleanLabel(own(raw, 'format'));
    const topic = cleanLabel(own(raw, 'topic'));
    const invalidLabels: Dimension[] = [];
    if (format.invalid) invalidLabels.push('format');
    if (topic.invalid) invalidLabels.push('topic');

    return {
      ok: true,
      candidate: { id, publishedAtMs, observedAtMs, format: format.value, topic: topic.value, metrics, invalidMetrics, invalidLabels, hadMetricsObject },
    };
  } catch {
    return { ok: false, reason: 'malformed_post' };
  }
}

function derive(metrics: Record<MetricName, number | null>): { interactions: number | null; engagementRate: number | null } {
  const parts = [metrics.likes, metrics.replies, metrics.reposts, metrics.shares];
  if (parts.some((p) => p === null)) return { interactions: null, engagementRate: null };
  const interactions = (parts as number[]).reduce((a, b) => a + b, 0);
  if (!Number.isSafeInteger(interactions)) return { interactions: null, engagementRate: null };
  const views = metrics.views;
  return { interactions, engagementRate: views !== null && views > 0 ? interactions / views : null };
}

export function normalizePosts(
  rawPosts: readonly unknown[],
  scope: AnalyticsScope,
  reportObservedAtMs: number,
): { posts: NormalizedPost[]; intake: Intake } {
  const excluded = new Map<ExclusionReason, number>();
  const idSample = new Set<string>();
  const bump = (reason: ExclusionReason, id?: string) => {
    excluded.set(reason, (excluded.get(reason) ?? 0) + 1);
    if (id !== undefined) idSample.add(id);
  };

  const groups = new Map<string, Candidate[]>();
  for (const raw of rawPosts) {
    const parsed = parseRecord(raw, scope, reportObservedAtMs);
    if (!parsed.ok) {
      bump(parsed.reason, parsed.id);
      continue;
    }
    const list = groups.get(parsed.candidate.id);
    if (list) list.push(parsed.candidate);
    else groups.set(parsed.candidate.id, [parsed.candidate]);
  }

  const kept: Candidate[] = [];
  for (const id of [...groups.keys()].sort(compareText)) {
    const group = groups.get(id)!;
    const head = group[0];
    const sameIdentity = group.every((c) => c.publishedAtMs === head.publishedAtMs && c.format === head.format && c.topic === head.topic);
    if (!sameIdentity) {
      for (let i = 0; i < group.length; i++) bump('conflicting_duplicate', id);
      continue;
    }
    // Новее наблюдение — приоритетнее. Порядок записей во входе не влияет на выбор.
    const ordered = [...group].sort((a, b) => b.observedAtMs - a.observedAtMs);
    const top = ordered[0];
    const tied = ordered.filter((c) => c.observedAtMs === top.observedAtMs);
    if (tied.some((c) => !sameMetrics(c.metrics, top.metrics))) {
      for (let i = 0; i < group.length; i++) bump('conflicting_duplicate', id);
      continue;
    }
    kept.push(top);
    for (const other of ordered.slice(1)) {
      bump(other.observedAtMs === top.observedAtMs ? 'duplicate_identical' : 'duplicate_superseded');
    }
  }

  kept.sort((a, b) => a.publishedAtMs - b.publishedAtMs || compareText(a.id, b.id));

  const invalidMetricValues: Partial<Record<MetricName, number>> = {};
  const invalidLabels: Partial<Record<Dimension, number>> = {};
  let postsWithoutMetricsObject = 0;
  for (const c of kept) {
    for (const name of c.invalidMetrics) invalidMetricValues[name] = (invalidMetricValues[name] ?? 0) + 1;
    for (const dim of c.invalidLabels) invalidLabels[dim] = (invalidLabels[dim] ?? 0) + 1;
    if (!c.hadMetricsObject) postsWithoutMetricsObject++;
  }

  const excludedOrdered: Partial<Record<ExclusionReason, number>> = {};
  for (const reason of EXCLUSION_REASONS) {
    const n = excluded.get(reason);
    if (n) excludedOrdered[reason] = n;
  }
  const orderedMetricValues: Partial<Record<MetricName, number>> = {};
  for (const name of METRIC_NAMES) if (invalidMetricValues[name]) orderedMetricValues[name] = invalidMetricValues[name];

  const posts: NormalizedPost[] = kept.map((c) => ({
    id: c.id,
    publishedAtMs: c.publishedAtMs,
    observedAtMs: c.observedAtMs,
    ageHours: (c.observedAtMs - c.publishedAtMs) / MS_PER_HOUR,
    format: c.format,
    topic: c.topic,
    metrics: { ...c.metrics },
    ...derive(c.metrics),
  }));

  return {
    posts,
    intake: {
      received: rawPosts.length,
      accepted: posts.length,
      excluded: excludedOrdered,
      outsideWindows: 0,
      invalidMetricValues: orderedMetricValues,
      postsWithoutMetricsObject,
      invalidLabels,
      excludedIdSample: [...idSample].sort(compareText).slice(0, MAX_ID_SAMPLE),
    },
  };
}
