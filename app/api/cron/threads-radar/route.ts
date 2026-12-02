import { NextResponse } from 'next/server';
import { searchThreadsPosts } from '@/lib/apify-threads';
import { generateOutreachReply } from '@/lib/outreach-generator';
import { acquireLock, get, releaseLock, setWithTtl } from '@/lib/redis';
import { sendTelegram } from '@/lib/telegram';

export const dynamic = 'force-dynamic';
export const maxDuration = 120;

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
    const usernames = (process.env.THREADS_RADAR_AUTHORS ?? '').split(',').map(handle).filter(Boolean).slice(0, 15);
    const posts = await searchThreadsPosts(null, { queries: ['курьер', 'чаевые', 'доставка', 'Ставрополь'], usernames });
    const now = Date.now();
    const seen = new Set<string>();
    const candidates = [];
    for (const post of posts) {
      const author = handle(post.author?.username);
      const age = now - Date.parse(post.createdAt ?? '');
      if (!post.id || seen.has(post.id) || !post.text || !author || author === handle(process.env.THREADS_USERNAME) ||
          !/^https:\/\/(?:www\.)?threads\.(?:com|net)\//i.test(post.url ?? '') ||
          !Number.isFinite(age) || age < 0 || age > 20 * minute) continue;
      seen.add(post.id);
      if (await get(`radar:done:${post.id}`)) continue;
      const replies = post.replyCount;
      if (replies !== undefined && replies > 10) continue;
      let reason = usernames.includes(author) ? 'Автор из твоего списка' : '';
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
      if (reason) candidates.push({ id: post.id, text: post.text, url: post.url!, author, reason, growth, age, created: now - age });
    }
    candidates.sort((a, b) => b.growth - a.growth || a.age - b.age);
    for (const c of candidates.slice(0, 2)) {
      const draft = await generateOutreachReply(c.text, c.author, 'radar');
      const key = `radar:done:${c.id}`;
      if (draft.recommendation === 'skip') { await setWithTtl(key, true, 1800); continue; }
      const minutesOld = Math.floor((Date.now() - c.created) / minute);
      if (minutesOld >= 20) continue;
      await sendTelegram(`<b>Свежая ветка · ${minutesOld} мин.</b>\n@${escape(c.author)} · ${escape(c.reason)}\n\n${escape(c.text.slice(0, 550))}\n\n<b>Можно ответить</b>\n${escape(draft.comment)}`, {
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
