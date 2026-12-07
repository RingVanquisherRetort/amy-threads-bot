// OHV-MCP-007C stage 1: a bounded, structured, descriptive brief for the editor.
// Server-only caller must establish ownership and source/listing provenance.
// No I/O, model calls, raw post content, generated drafts or publication.
import { buildSnapshotSelection } from '../analytics/history';
import { buildAnalyticsReport } from '../analytics/report';
import { own } from '../analytics/normalize';
import { parseEditorialScope, sameEditorialScope, type EditorialScope } from './scope';

const SCHEMA = 'ohv.editorial.feedback/1' as const;
const METRICS = ['views', 'likes', 'replies', 'shares'] as const;
type Metric = typeof METRICS[number];
type Coverage = { known: number; unknown: number; zero: number; median: number | null };
type Delta = { currentMedian: number; previousMedian: number; absolute: number; relative: number | null; currentKnown: number; previousKnown: number };

export type FeedbackBrief = {
  schema: typeof SCHEMA;
  ok: true;
  scope: EditorialScope;
  reportAt: string;
  source: 'zernio-threads/1';
  age: { targetHours: number; toleranceHours: number };
  current: {
    start: string; end: string; closed: boolean; listingComplete: boolean | null;
    listed: number; measured: number; withoutMeasurement: number; invalidListed: number;
    metrics: Record<Metric, Coverage>;
  };
  comparison: {
    status: 'not_requested' | 'blocked' | 'descriptive';
    reasons: string[];
    previousWindow: { start: string; end: string } | null;
    metrics: Partial<Record<Metric, Delta>>;
  };
  limits: string[];
  nextStep: 'collect_evidence' | 'propose_experiment_for_review' | 'review_observations_and_propose_experiment';
  interpretation: { causalClaims: false; forecastClaims: false; autoPublish: false };
};

type Failure = { schema: typeof SCHEMA; ok: false; code: 'invalid_input' | 'scope_mismatch' | 'source_mismatch' };
export type FeedbackResult = FeedbackBrief | Failure;
const fail = (code: Failure['code']): Failure => ({ schema: SCHEMA, ok: false, code });

export function buildEditorialFeedback(expectedScope: unknown, history: unknown, options?: unknown): FeedbackResult {
  try {
    const scope = parseEditorialScope(expectedScope);
    const inputScope = parseEditorialScope(own(history, 'scope'));
    if (!scope || !inputScope) return fail('invalid_input');
    if (!sameEditorialScope(scope, inputScope)) return fail('scope_mismatch');
    const source = own(history, 'source');
    if (own(source, 'provider') !== 'zernio' || own(source, 'semantics') !== 'zernio-threads/1') return fail('source_mismatch');
    const selection = buildSnapshotSelection(history, options);
    if (!selection.analytics || !selection.intake || !selection.selectedAge || !selection.windows.current ||
        selection.status === 'invalid_input') return fail('invalid_input');
    if (selection.intake.excluded.scope_mismatch) return fail('scope_mismatch');
    if (selection.intake.excluded.source_mismatch) return fail('source_mismatch');

    const report = buildAnalyticsReport(selection.analytics.input, selection.analytics.options);
    if (report.status === 'invalid_input' || !report.periods.current || !report.assumptions || !report.observation ||
        report.observation.scope.accountRef !== scope.accountRef) return fail('invalid_input');

    const c = selection.windows.current;
    const p = selection.windows.previous;
    const currentPeriod = report.periods.current;
    const minSample = report.assumptions.minSampleForComparison;
    const metrics = Object.fromEntries(METRICS.map(metric => {
      const known = c.metrics[metric].known;
      // Denominator includes listed posts with no age-matched measurement.
      const median = currentPeriod.metrics[metric].median;
      return [metric, { known, unknown: c.listedPosts - known, zero: c.metrics[metric].zero, median }];
    })) as Record<Metric, Coverage>;
    const limits = new Set(selection.reasons.filter(r => r.severity === 'limiting').map(r => r.code));
    if (METRICS.some(metric => metrics[metric].unknown > 0)) limits.add('metric_coverage_incomplete');
    if (metrics.views.known < minSample) limits.add('insufficient_views_sample');
    const reasons = new Set(selection.comparison.reasons);
    const deltas: Partial<Record<Metric, Delta>> = {};
    let comparisonStatus: FeedbackBrief['comparison']['status'] =
      selection.comparison.status === 'not_requested' ? 'not_requested' : 'blocked';
    if (selection.comparison.status === 'ready') {
      if (!p || p.end !== c.start) reasons.add('windows_not_adjacent');
      if (report.comparison.status !== 'comparable') {
        reasons.add('core_comparison_blocked');
        report.comparison.reasons.forEach(reason => reasons.add(reason));
      }
      if (reasons.size === 0 && p) {
        for (const metric of METRICS) {
          const ready = selection.comparison.metrics[metric];
          const comparison = report.comparison.metrics[metric];
          const change = comparison?.median;
          // More conservative than the core: a missing value in either window
          // can introduce selection bias. Do not compare incomplete metric coverage.
          if (!ready?.comparable || ready.current.known !== c.listedPosts ||
              ready.previous.known !== p.listedPosts || !comparison || !change ||
              change.current === null || change.previous === null || change.absolute === null ||
              !Number.isFinite(change.current) || !Number.isFinite(change.previous) || !Number.isFinite(change.absolute)) continue;
          deltas[metric] = {
            currentMedian: change.current, previousMedian: change.previous, absolute: change.absolute,
            relative: change.relative, currentKnown: comparison.currentKnown, previousKnown: comparison.previousKnown,
          };
        }
        if (Object.keys(deltas).length > 0) comparisonStatus = 'descriptive';
        else reasons.add('no_metric_with_complete_coverage');
      }
    }
    if (comparisonStatus === 'descriptive' && Object.keys(deltas).length !== METRICS.length)
      limits.add('some_metrics_not_comparable');

    const enoughViews = c.effectiveListingComplete === true && c.closedAtReport &&
      c.withMeasurement === c.listedPosts && metrics.views.known === c.listedPosts &&
      metrics.views.known >= minSample && !limits.has('metric_values_adjusted');
    return {
      schema: SCHEMA, ok: true, scope, reportAt: report.observation.observedAt, source: 'zernio-threads/1',
      age: { targetHours: selection.selectedAge.targetAgeHours, toleranceHours: selection.selectedAge.toleranceHours },
      current: { start: c.start, end: c.end, closed: c.closedAtReport, listingComplete: c.effectiveListingComplete,
        listed: c.listedPosts, measured: c.withMeasurement, withoutMeasurement: c.withoutMeasurement,
        invalidListed: c.invalidListedPosts, metrics },
      comparison: { status: comparisonStatus, reasons: [...reasons].sort(),
        previousWindow: p ? { start: p.start, end: p.end } : null, metrics: deltas },
      limits: [...limits].sort(),
      nextStep: !enoughViews ? 'collect_evidence' : comparisonStatus === 'descriptive'
        ? 'review_observations_and_propose_experiment' : 'propose_experiment_for_review',
      interpretation: { causalClaims: false, forecastClaims: false, autoPublish: false },
    };
  } catch {
    return fail('invalid_input');
  }
}
