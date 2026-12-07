// Строгий разбор моментов времени без зависимости от Date.parse и локали.

const ISO = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|[+-]\d{2}:\d{2})$/;
const DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

function daysInMonth(year: number, month: number): number {
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  return month === 2 && leap ? 29 : DAYS[month - 1];
}

/** ISO 8601 с обязательным часовым поясом → миллисекунды UTC. Иначе null. Годы 1970–2200. */
export function parseInstant(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const m = ISO.exec(value);
  if (!m) return null;
  const [year, month, day, hour, minute, second] = m.slice(1, 7).map(Number);
  const millis = m[7] ? Number(m[7].padEnd(3, '0')) : 0;
  if (year < 1970 || year > 2200 || month < 1 || month > 12) return null;
  if (day < 1 || day > daysInMonth(year, month)) return null;
  if (hour > 23 || minute > 59 || second > 59) return null;
  let offsetMinutes = 0;
  const zone = m[8];
  if (zone !== 'Z') {
    const sign = zone[0] === '-' ? -1 : 1;
    const oh = Number(zone.slice(1, 3));
    const om = Number(zone.slice(4, 6));
    if (oh > 23 || om > 59) return null;
    offsetMinutes = sign * (oh * 60 + om);
  }
  const t = Date.UTC(year, month - 1, day, hour, minute, second, millis) - offsetMinutes * 60000;
  return Number.isFinite(t) ? t : null;
}

export function formatInstant(ms: number): string {
  return new Date(ms).toISOString();
}

export const MS_PER_HOUR = 3_600_000;

/** Recover exact millisecond durations where an hours value represents them.
 * Multiplying such fractions may otherwise introduce a sub-millisecond error. */
export function hoursToMilliseconds(hours: number): number {
  const ms = hours * MS_PER_HOUR;
  const nearest = Math.round(ms);
  return nearest / MS_PER_HOUR === hours ? nearest : ms;
}

/** Shared age predicate for selection and reporting, on actual elapsed milliseconds. */
export function matchesObservationAge(ageMs: number, maturityHours: number,
  targetHours: number | null, toleranceHours: number | null): boolean {
  if (targetHours === null || toleranceHours === null) return ageMs >= hoursToMilliseconds(maturityHours);
  const targetMs = hoursToMilliseconds(targetHours);
  const toleranceMs = hoursToMilliseconds(toleranceHours);
  const lo = Math.max(0, targetMs - toleranceMs);
  // 006A derives maturity from the same boundary. Do not separately round
  // that subtraction in hours, which can disagree with the exact ms boundary.
  const maturityMs = maturityHours === Math.max(0, targetHours - toleranceHours)
    ? lo : hoursToMilliseconds(maturityHours);
  return ageMs >= Math.max(lo, maturityMs) && ageMs <= targetMs + toleranceMs;
}
