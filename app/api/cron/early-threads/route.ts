import { NextResponse } from 'next/server';
import { searchEarlyThreadsPosts } from '@/lib/apify-threads';
import { runEarlyThreads, type WatchState } from '@/lib/early-threads';
import { generateOutreachReply } from '@/lib/outreach-generator';
import { acquireLock, get, setWithTtl } from '@/lib/redis';
import { sendTelegram } from '@/lib/telegram';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export async function GET(req: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret || req.headers.get('authorization') !== `Bearer ${secret}`) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  }
  if (process.env.THREADS_EARLY_MONITOR_ENABLED !== '1') {
    return NextResponse.json({ ok: true, disabled: true });
  }
  const own = process.env.THREADS_USERNAME?.trim().toLowerCase().replace(/^@/, '');
  if (!own) return NextResponse.json({ error: 'THREADS_USERNAME required' }, { status: 503 });
  const key = `early-threads:v1:${own}`;
  try {
    // Let TTL expire on its own: a timed-out run cannot release a newer run's lock.
    if (!await acquireLock(`${key}:lock`, 90)) {
      return NextResponse.json({ ok: true, busy: true });
    }
    const result = await runEarlyThreads({
      search: searchEarlyThreadsPosts,
      readState: () => get<WatchState>(key),
      writeState: state => setWithTtl(key, state, 7200),
      now: Date.now,
      async draft(post) {
        const draft = await generateOutreachReply(post.text, post.author, 'early');
        return draft.recommendation === 'reply' ? draft.comment : null;
      },
      async alert(post, comment) {
        const signal = post.growth
          ? `+${post.growth.replies} ответов за ${post.growth.minutes} мин`
          : `${post.replies} ответов при первом замере, рост ещё не подтверждён`;
        await sendTelegram(
          '<b>🧵 Ами: ранний сигнал Threads</b>\n' +
          `@${escapeHtml(post.author)} · ${post.ageMinutes} мин с публикации\n${escapeHtml(signal)}\n\n` +
          `<blockquote>${escapeHtml(post.text.slice(0, 500))}</blockquote>\n\n` +
          `<b>Черновик:</b> ${escapeHtml(comment.slice(0, 280))}\n\nНичего не опубликовано.`,
          { disablePreview: true, inlineKeyboard: [[{ text: 'Открыть и ответить вручную', url: post.url }]] },
        );
      },
    }, own);
    return NextResponse.json({ ok: true, ...result });
  } catch {
    // Never return or log upstream errors that may contain service credentials or post text.
    console.error('[early-threads] run failed');
    return NextResponse.json({ error: 'early threads check failed' }, { status: 502 });
  }
}
