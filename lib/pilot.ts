import { makeSchedule, nextSlot, periods, slotLabel, type Schedule } from './pilot-schedule';
import { cmdRaw, get } from './redis';

interface Draft {
  id: number;
  text: string;
  revision: number;
  scheduledAt?: number;
  status: 'draft' | 'approved' | 'cancelled';
}
interface Queue {
  version: number;
  drafts: Draft[];
  schedule?: Schedule;
}

const key = 'ohv:v1:ivan:queue';
const help = ['Голова Ивана · тестовый профиль', '/draft текст', '/queue', '/edit ID версия новый текст',
  'Расписание — настроить время публикаций', '/approve ID версия', '/cancel ID версия', '/analytics'].join('\n');

export function pilotCommand(queue: Queue, command: string, updateId: number, now = Date.now()): { reply: string; next?: Queue } {
  const match = command.trim().match(/^(\/\w+)(?:\s+([\s\S]*))?$/);
  const action = match?.[1];
  const args = match?.[2]?.trim() ?? '';
  const plan = queue.schedule;
  const scheduleHelp = 'Выберите период кнопкой. По умолчанию ежедневно в 12:00 МСК. Свои часы можно указать один раз, например /schedule Неделя 10:00 18:30.';
  if (command.trim() === 'Расписание' || action === '/schedule' && !args) {
    const current = plan ? plan.period + ' · до ' + slotLabel(plan.end - 3 * 3600000 - 1).split(' ')[0] + ' включительно · ' + plan.times.join(', ') + ' МСК. ' : '';
    return { reply: current + scheduleHelp };
  }
  const input = action === '/schedule' ? args : command.trim();
  const period = periods.find(p => input === p || action === '/schedule' && input.startsWith(p + ' '));
  if (period) {
    const custom = input.slice(period.length).trim();
    const times = custom ? [...new Set(custom.split(/[ ,]+/))].sort() : plan?.times ?? ['12:00'];
    if (times.some(t => !/^([01]\d|2[0-3]):[0-5]\d$/.test(t))) return { reply: scheduleHelp };
    if (plan && updateId <= plan.updateId) return { reply: 'Расписание уже обновлено.' };
    return {
      next: { ...queue, version: queue.version + 1, schedule: makeSchedule(period, times, now, updateId) },
      reply: 'Расписание сохранено: ' + period + ', ежедневно в ' + times.join(', ') + ' МСК. При одобрении пост займёт ближайшее свободное время. Ранее назначенные даты сохраняются.',
    };
  }
  if (action === '/schedule') return { reply: scheduleHelp };
  const dateLabel = (d: Draft) => d.scheduledAt ? ' · ' + slotLabel(d.scheduledAt) + ' МСК' : '';
  const row = (d: Draft) => '#' + d.id + ' v' + d.revision + ' · ' + d.status + dateLabel(d) + '\n' + d.text;
  const changed = (draft: Draft, drafts: Draft[]) => ({
    next: { ...queue, version: queue.version + 1, drafts }, reply: row(draft),
  });
  if (action === '/queue') return { reply: queue.drafts.slice(-50).map(d => '#' + d.id + ' v' + d.revision + ' ' + d.status + dateLabel(d) + ' ' + d.text.slice(0, 20)).join('\n') || 'Очередь пуста.' };
  if (action === '/analytics') return { reply: 'Черновиков всего: ' + queue.drafts.length + '. Одобрено: ' + queue.drafts.filter(d => d.status === 'approved').length + '. Аккаунт Threads не подключён.' };
  if (action === '/draft') {
    const existing = queue.drafts.find(d => d.id === updateId);
    if (existing) return { reply: row(existing) };
    if (!args || [...args].length > 500) return { reply: 'Нужно от 1 до 500 символов.' };
    if (queue.drafts.length >= 50) return { reply: 'Достигнут лимит тестового профиля (50 черновиков).' };
    const draft: Draft = { id: updateId, revision: 1, status: 'draft', text: args };
    return changed(draft, [...queue.drafts, draft]);
  }
  if (!['/edit', '/approve', '/cancel'].includes(action ?? '')) return { reply: help };
  const fields = args.match(/^(\d+)\s+(\d+)(?:\s+([\s\S]+))?$/);
  if (!fields) return { reply: help };
  const original = queue.drafts.find(d => d.id === Number(fields[1]));
  if (!original || original.revision !== Number(fields[2]) || original.status === 'cancelled') return { reply: 'Команда устарела. Проверь /queue.' };
  const draft = { ...original, revision: original.revision + 1 };
  if (action === '/edit') {
    if (!fields[3] || [...fields[3]].length > 500) return { reply: 'Нужно от 1 до 500 символов.' };
    delete draft.scheduledAt;
    draft.text = fields[3];
    draft.status = 'draft';
  } else {
    if (fields[3] || (action === '/approve' && original.status !== 'draft' && !(plan && !original.scheduledAt))) return { reply: help };
    if (action === '/approve' && plan) {
      const occupied = new Set(queue.drafts.flatMap(d => d.scheduledAt ? [d.scheduledAt] : []));
      const slot = nextSlot(plan, occupied, now);
      if (slot === undefined) return { reply: 'Свободного времени в этом периоде больше нет. Обновите расписание.' };
      draft.scheduledAt = slot;
    } else {
      delete draft.scheduledAt;
    }
    draft.status = action === '/approve' ? 'approved' : 'cancelled';
  }
  return changed(draft, queue.drafts.map(d => d.id === draft.id ? draft : d));
}

const save = `
local old = redis.call('GET', KEYS[1])
local version = old and cjson.decode(old).version or 0
if version ~= tonumber(ARGV[1]) then return 0 end
redis.call('SET', KEYS[1], ARGV[2])
return 1`;

export async function pilotReply(text: string, updateId: number) {
  if (!Number.isSafeInteger(updateId) || updateId < 0) return help;
  for (let attempt = 0; attempt < 4; attempt++) {
    const queue = await get<Queue>(key) ?? { version: 0, drafts: [] };
    const { reply, next } = pilotCommand(queue, text, updateId);
    if (!next || await cmdRaw(['EVAL', save, 1, key, queue.version, JSON.stringify(next)])) return reply;
  }
  return 'Очередь изменилась. Проверь /queue и повтори команду.';
}
