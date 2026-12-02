import { NextResponse } from 'next/server';
import { searchThreadsPosts } from '@/lib/apify-threads';
import { generateOutreachReply } from '@/lib/outreach-generator';
import { acquireLock, get, releaseLock, setWithTtl } from '@/lib/redis';
import { sendTelegram } from '@/lib/telegram';

export const dynamic = 'force-dynamic';
export const maxDuration = 120;

// Personal Threads accounts, with audience estimates from the Russian
// Famadex / StarNgage directories. Refresh estimates when revising this list.
const editorialAuthors = [
  { username: 'tamaraeidelman', followers: 44700 },
  { username: 'egoyan_anna', followers: 27554 },
  { username: 'turbo.mama', followers: 14245 },
  { username: 'novikovarkadiy', followers: 51700 },
  { username: 'rubala45', followers: 66300 },
  { username: 'mariiboucher', followers: 26112 },
  { username: 'svetlusya', followers: 58100 },
  { username: 'bumblebee_outstanding', followers: 57300 },
  { username: 'merzlikinandrey', followers: 53300 },
  { username: 'ekaterinaandreeva_official', followers: 51800 },
  { username: 'alexa_kalmykova', followers: 27772 },
  { username: 'sychevskaya', followers: 25768 },
  { username: 'mommy_to_eva', followers: 25992 },
  { username: 'pokypaem_s_ymom', followers: 14306 },
  { username: 'sanyabecker', followers: 24176 },
  { username: 'katyakonasova', followers: 18010 },
  { username: 'bulavina', followers: 12834 },
  { username: 'valeryrodimova', followers: 13796 },
  { username: 'ssfat', followers: 20842 },
  { username: 'victoriaportfolio', followers: 19295 },
  { username: 'leratumanova', followers: 16793 },
  { username: 'mama.na.kyhne', followers: 18130 },
];

const minute = 60_000;
const handle = (name = '') => name.trim().replace(/^@/, '').toLowerCase();
const escape = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export async function GET(req: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret || req.headers.get('authorization') !== `Bearer ${secret}`) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  }
  if (process.env.THREADS_RADAR_ENABLED !== 'true') return NextResponse.json({ enabled: false });
  const lock = 'radar:scan';
  if (!await acquireLock(lock, 150)) return NextResponse.json({ busy: true });
  try {
    const selected = (process.env.THREADS_RADAR_AUTHORS ?? '').split(',').map(handle).filter(Boolean);
    const usernames = editorialAuthors
      .filter(author => author.followers >= 10000 && author.followers <= 70000)
      .map(author => author.username)
      .filter(name => selected.length === 0 || selected.includes(name));
    if (usernames.length === 0) return NextResponse.json({ sent: 0, reason: 'no matching editorial authors' });
    const posts = await searchThreadsPosts(null, { queries: [], usernames });
    const now = Date.now();
    const seen = new Set<string>();
    const candidates = [];
    for (const post of posts) {
      const author = handle(post.author?.username);
      const age = now - Date.parse(post.createdAt ?? '');
      if (!post.id || seen.has(post.id) || !post.text || !usernames.includes(author) || author === handle(process.env.THREADS_USERNAME) ||
          !/^https:\/\/(?:www\.)?threads\.(?:com|net)\//i.test(post.url ?? '') ||
          !Number.isFinite(age) || age < 0 || age > 20 * minute) continue;
      seen.add(post.id);
      if (await get(`radar:done:${post.id}`)) continue;
      const replies = post.replyCount;
      if (replies !== undefined && replies > 10) continue;
      let reason = 'Автор из подборки «Головы Ивана»';
      let growth = 0;
      if (replies !== undefined && Number.isInteger(replies) && replies >= 0) {
        const key = `radar:first:${post.id}`;
        const first = await get<{ at: number; replies: number }>(key);
        if (!first) await setWithTtl(key, { at: now, replies }, 1800);
        else if (now > first.at && replies - first.replies >= 2) {
          growth = (replies - first.replies) / Math.max(1, (now - first.at) / minute);
          reason = `Ответов стало больше: ${first.replies} → ${replies} за ${Math.ceil((now - first.at) / minute)} мин.`;
        }
      }
      candidates.push({ id: post.id, text: post.text, url: post.url!, author, reason, growth, age, created: now - age });
    }
    candidates.sort((a, b) => b.growth - a.growth || a.age - b.age);
    for (const c of candidates.slice(0, 2)) {
      const draft = await generateOutreachReply(c.text, c.author, 'radar');
      const key = `radar:done:${c.id}`;
      if (draft.recommendation === 'skip') { await setWithTtl(key, true, 1800); continue; }
      const minutesOld = Math.floor((Date.now() - c.created) / minute);
      if (minutesOld >= 20) continue;
      await sendTelegram(`<b>Голова Ивана · ${minutesOld} мин.</b>\n@${escape(c.author)} · ${escape(c.reason)}\n\n${escape(c.text.slice(0, 550))}\n\n<i>${escape(draft.rationale)}</i>\n\n<b>Можно ответить</b>\n${escape(draft.comment)}`, {
        disablePreview: true, inlineKeyboard: [[{ text: 'Открыть в Threads', url: c.url }]],
      });
      await setWithTtl(key, true, 1800);
      return NextResponse.json({ sent: 1 });
    }
    return NextResponse.json({ sent: 0 });
  } finally {
    await releaseLock(lock);
  }
}
