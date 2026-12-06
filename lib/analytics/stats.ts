import type { MetricSummary } from './types';

/** Сравнение строк по кодовым единицам: не зависит от локали. */
export function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Доля n/d. null, если что-то недоступно или знаменатель не положителен. */
export function ratio(n: number | null, d: number | null): number | null {
  if (n === null || d === null) return null;
  if (!Number.isFinite(n) || !Number.isFinite(d) || d <= 0) return null;
  return n / d;
}

export function medianOf(sortedAscending: readonly number[]): number | null {
  const n = sortedAscending.length;
  if (n === 0) return null;
  const mid = n >> 1;
  return n % 2 === 1 ? sortedAscending[mid] : (sortedAscending[mid - 1] + sortedAscending[mid]) / 2;
}

/** Сумма только целых безопасных значений; при выходе за безопасный диапазон — null. */
export function safeSum(values: readonly number[]): number | null {
  let sum = 0;
  for (const v of values) {
    sum += v;
    if (!Number.isSafeInteger(sum)) return null;
  }
  return sum;
}

export function summarize(values: readonly (number | null)[], sumable: boolean): MetricSummary {
  const known = values.filter((v): v is number => v !== null).sort((a, b) => a - b);
  const total = sumable && known.length > 0 ? safeSum(known) : null;
  return {
    known: known.length,
    unknown: values.length - known.length,
    zero: known.filter((v) => v === 0).length,
    total,
    mean: known.length === 0 ? null : sumable && total !== null ? total / known.length : sumable ? null : known.reduce((a, b) => a + b, 0) / known.length,
    median: medianOf(known),
    min: known.length ? known[0] : null,
    max: known.length ? known[known.length - 1] : null,
  };
}
