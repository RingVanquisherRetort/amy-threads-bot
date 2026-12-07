const MINUTE = 60_000;
const DAY = 1_440 * MINUTE;
const LOOKAROUND = 2 * DAY; // Includes extreme IANA offsets on both sides.
const DATE = /^(?:19[7-9][0-9]|[2-9][0-9]{3})-\d{2}-\d{2}$/;
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;

export type CalendarDays = 3 | 7 | 30;
export type CalendarWeekday = 1 | 2 | 3 | 4 | 5 | 6 | 7;

export interface CalendarWindow {
  readonly start: string;
  readonly end: string;
}
export interface ConfirmedCalendarPublication {
  readonly id: string;
  readonly at: string;
}
export interface EditorialCalendarInput<T extends ConfirmedCalendarPublication> {
  readonly startDate: string;
  readonly days: CalendarDays;
  readonly timeZone: string;
  readonly now: string;
  readonly publicationsPerDay: number;
  readonly weekdays: readonly CalendarWeekday[];
  readonly windows: readonly CalendarWindow[];
  readonly minimumGapMinutes: number;
  readonly occupied?: readonly string[];
  readonly confirmed?: readonly T[];
}
export interface ProposedCalendarSlot {
  readonly status: 'proposed';
  readonly at: string;
  readonly localDate: string;
  readonly localTime: string;
}
export interface EditorialCalendarResult<T extends ConfirmedCalendarPublication> {
  readonly timeZone: string;
  readonly proposed: readonly ProposedCalendarSlot[];
  readonly confirmed: readonly T[];
  readonly days: readonly {
    readonly date: string;
    readonly requested: number;
    readonly occupied: number;
    readonly proposed: number;
    readonly missing: number;
  }[];
}

function instant(value: string, field: string): number {
  if (typeof value !== 'string' || !INSTANT.test(value)) throw new RangeError(field);
  const ts = Date.parse(value);
  const canonical = value.length === 20 ? value.replace('Z', '.000Z') : value;
  if (!Number.isFinite(ts) || new Date(ts).toISOString() !== canonical) throw new RangeError(field);
  return ts;
}

function clock(value: string, end = false): number {
  if (end && value === '24:00') return 1_440;
  if (typeof value !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value)) throw new RangeError('windows');
  return Number(value.slice(0, 2)) * 60 + Number(value.slice(3));
}

function integer(value: number, min: number, max: number, field: string) {
  if (!Number.isInteger(value) || value < min || value > max) throw new RangeError(field);
}

function firstNotBefore(values: number[], target: number): number {
  let lo = 0, hi = values.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (values[mid] < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Pure preview. Nothing in this module reserves, confirms or publishes. */
export function buildEditorialCalendar<T extends ConfirmedCalendarPublication>(
  input: EditorialCalendarInput<T>,
): EditorialCalendarResult<T> {
  if (![3, 7, 30].includes(input.days)) throw new RangeError('days');
  if (typeof input.startDate !== 'string' || !DATE.test(input.startDate) || input.startDate.startsWith('9999')) {
    throw new RangeError('startDate');
  }
  const start = instant(input.startDate + 'T00:00:00Z', 'startDate');
  const end = start + input.days * DAY;
  const now = instant(input.now, 'now');
  integer(input.publicationsPerDay, 0, 1_440, 'publicationsPerDay');
  integer(input.minimumGapMinutes, 0, 43_200, 'minimumGapMinutes');
  if (typeof input.timeZone !== 'string' || !/^[a-zA-Z][a-zA-Z_0-9+/-]*$/.test(input.timeZone)) {
    throw new RangeError('timeZone');
  }
  const localClock = new Intl.DateTimeFormat('en-GB', {
    timeZone: input.timeZone, calendar: 'gregory', numberingSystem: 'latn',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
  const locate = (ts: number) => {
    let y = '', m = '', d = '', h = '', min = '';
    for (const { type, value } of localClock.formatToParts(ts)) {
      if (type === 'year') y = value.padStart(4, '0');
      else if (type === 'month') m = value;
      else if (type === 'day') d = value;
      else if (type === 'hour') h = value;
      else if (type === 'minute') min = value;
    }
    return { date: y + '-' + m + '-' + d, time: h + ':' + min, minute: Number(h) * 60 + Number(min) };
  };

  const weekdays = new Set(input.weekdays);
  for (const weekday of weekdays) integer(weekday, 1, 7, 'weekdays');
  const allowed = new Uint8Array(1_440);
  for (const window of input.windows) {
    const from = clock(window.start), to = clock(window.end, true);
    if (from >= to) throw new RangeError('windows');
    allowed.fill(1, from, to);
  }

  const days = new Map<string, { date: string; requested: number; occupied: number; proposed: number }>();
  for (let ts = start; ts < end; ts += DAY) {
    const day = new Date(ts);
    const date = day.toISOString().slice(0, 10);
    days.set(date, { date, requested: weekdays.has((day.getUTCDay() || 7) as CalendarWeekday)
      ? input.publicationsPerDay : 0, occupied: 0, proposed: 0 });
  }

  const confirmed = [...(input.confirmed ?? [])];
  const occupied = new Set((input.occupied ?? []).map(at => instant(at, 'occupied')));
  const ids = new Set<string>(), confirmedTimes = new Set<number>();
  for (const publication of confirmed) {
    if (typeof publication.id !== 'string' || !publication.id.trim() || ids.has(publication.id)) {
      throw new RangeError('confirmed.id');
    }
    ids.add(publication.id);
    const ts = instant(publication.at, 'confirmed.at');
    if (confirmedTimes.has(ts)) throw new RangeError('confirmed.at');
    confirmedTimes.add(ts);
    occupied.add(ts);
  }

  const fixed = [...occupied].sort((a, b) => a - b);
  const fixedMinutes = new Set(fixed.map(ts => Math.floor(ts / MINUTE)));
  for (const ts of fixed) {
    if (ts < start - LOOKAROUND || ts >= end + LOOKAROUND) continue;
    const day = days.get(locate(ts).date);
    if (day) day.occupied++;
  }

  const proposed: ProposedCalendarSlot[] = [];
  let remaining = 0;
  for (const day of days.values()) remaining += Math.max(0, day.requested - day.occupied);
  const hasWindows = allowed.includes(1);
  const gap = input.minimumGapMinutes * MINUTE;
  let previous = -Infinity;
  // Enumerate real instants, not guessed offsets: spring gaps never occur and
  // both autumn occurrences are distinct. All comparisons use elapsed time.
  for (let ts = Math.max(start - LOOKAROUND, (Math.floor(now / MINUTE) + 1) * MINUTE);
    ts < end + LOOKAROUND && remaining > 0 && hasWindows; ts += MINUTE) {
    if (ts - previous < gap || fixedMinutes.has(ts / MINUTE)) continue;
    const i = firstNotBefore(fixed, ts);
    if ((i > 0 && ts - fixed[i - 1] < gap) || (i < fixed.length && fixed[i] - ts < gap)) continue;
    const local = locate(ts);
    if (!allowed[local.minute]) continue;
    const day = days.get(local.date);
    if (!day || day.occupied + day.proposed >= day.requested) continue;
    proposed.push({ status: 'proposed', at: new Date(ts).toISOString(), localDate: local.date, localTime: local.time });
    day.proposed++;
    remaining--;
    previous = ts;
  }

  return { timeZone: input.timeZone, proposed, confirmed,
    days: [...days.values()].map(day => ({ ...day, missing: Math.max(0, day.requested - day.occupied - day.proposed) })) };
}
