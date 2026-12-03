import { cmdRaw, get } from './redis';

interface Draft {
  id: number;
  text: string;
  revision: number;
  status: 'draft' | 'approved' | 'cancelled';
}
interface Queue {
  version: number;
  drafts: Draft[];
}

const key = 'ohv:v1:ivan:queue';
const help = ['Голова Ивана · тестовый профиль', '/draft текст', '/queue', '/edit ID версия новый текст',
  '/approve ID версия', '/cancel ID версия', '/analytics'].join('\n');

export function pilotCommand(queue: Queue, command: string, updateId: number): { reply: string; next?: Queue } {
  const match = command.trim().match(/^(\/\w+)(?:\s+([\s\S]*))?$/);
  const action = match?.[1];
  const args = match?.[2]?.trim() ?? '';
  const row = (d: Draft) => '#' + d.id + ' v' + d.revision + ' · ' + d.status + '\n' + d.text;
  const changed = (draft: Draft, drafts: Draft[]) => ({
    next: { version: queue.version + 1, drafts }, reply: row(draft),
  });
  if (action === '/queue') return { reply: queue.drafts.slice(-50).map(d => '#' + d.id + ' v' + d.revision + ' ' + d.status + ' ' + d.text.slice(0, 25)).join('\n') || 'Очередь пуста.' };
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
    draft.text = fields[3];
    draft.status = 'draft';
  } else {
    if (fields[3] || (action === '/approve' && original.status !== 'draft')) return { reply: help };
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
