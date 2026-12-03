const day = 86_400_000;
const moscow = 3 * 3_600_000;

export const periods = ['3 дня', 'Неделя', 'Месяц'] as const;
export type Period = typeof periods[number];

export interface Schedule {
  period: Period;
  firstDay: number; // UTC midnight representing a Moscow calendar date.
  end: number; // Exclusive, in the same calendar.
  times: string[];
  updateId: number;
}

export function makeSchedule(period: Period, times: string[], now: number, updateId: number): Schedule {
  const firstDay = Math.floor((now + moscow) / day) * day;
  const start = new Date(firstDay);
  const year = start.getUTCFullYear(), month = start.getUTCMonth();
  const lastDayNextMonth = new Date(Date.UTC(year, month + 2, 0)).getUTCDate();
  const end = period === 'Месяц'
    ? Date.UTC(year, month + 1, Math.min(start.getUTCDate(), lastDayNextMonth))
    : firstDay + day * (period === 'Неделя' ? 7 : 3);
  return { period, times, firstDay, end, updateId };
}

export function nextSlot(plan: Schedule, occupied: Set<number>, now: number) {
  for (let date = plan.firstDay; date < plan.end; date += day) {
    for (const time of plan.times) {
      const [h, m] = time.split(':').map(Number);
      const slot = date - moscow + (h * 60 + m) * 60_000;
      if (slot > now && !occupied.has(slot)) return slot;
    }
  }
}

export function slotLabel(time: number) {
  const iso = new Date(time + moscow).toISOString();
  return iso.slice(8, 10) + '.' + iso.slice(5, 7) + ' ' + iso.slice(11, 16);
}
