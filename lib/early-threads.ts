import type { ApifyThreadPost } from './apify-threads';

const MINUTE = 60_000;
const TOPIC = /(?:курьер|доставк[аиуеой]|подработк|заработ|ставропол)/iu;
const AD = /(?:ищем курьеров|набираем курьеров|приглашаем курьеров|подключаем курьеров|реферальн[а-яё]* ссылк|по промокоду)/iu;
const HOSTS = new Set(['threads.com', 'www.threads.com', 'threads.net', 'www.threads.net']);

export interface Snapshot { at: number; replies: number }
export interface WatchEntry { sample: Snapshot; done?: boolean }
export type WatchState = Record<string, WatchEntry>;
export interface Candidate {
  id: string;
  url: string;
  author: string;
  text: string;
  ageMinutes: number;
  replies: number;
  growth: { replies: number; minutes: number } | null;
  score: number;
}

export function detectEarlyThreads(
  posts: ApifyThreadPost[], previous: WatchState, now: number, own: string,
): { state: WatchState; candidates: Candidate[] } {
  const state: WatchState = Object.create(null);
  for (const [id, entry] of Object.entries(previous)) {
    if (entry?.sample && now - entry.sample.at <= 120 * MINUTE) state[id] = entry;
  }
  const candidates: Candidate[] = [];
  const seen = new Set<string>();
  for (const post of posts.slice(0, 40)) {
    const { id, text, replyCount: replies } = post;
    const author = post.author?.username?.toLowerCase().replace(/^@/, '') ?? '';
    if (!id || !/^[\w-]{1,100}$/.test(id) || !/^[a-z0-9._]{1,30}$/.test(author) || author === own ||
        !text || !TOPIC.test(text) || AD.test(text) || typeof replies !== "number" || !Number.isSafeInteger(replies) || replies < 0) continue;
    const age = (now - Date.parse(post.createdAt ?? '')) / MINUTE;
    if (!Number.isFinite(age) || age < 0 || age > 60) continue;
    let url: URL;
    try { url = new URL(post.url ?? ''); } catch { continue; }
    if (url.protocol !== 'https:' || !HOSTS.has(url.hostname) || url.port || url.username || url.password ||
        !/^\/@[a-z0-9._]+\/post\/[\w-]+\/?$/i.test(url.pathname) || seen.has(id)) continue;
    seen.add(id);
    const count = replies;
    const prior = Object.prototype.hasOwnProperty.call(previous, id) ? previous[id] : undefined;
    if (prior?.done) continue;
    const elapsed = prior ? (now - prior.sample.at) / MINUTE : 0;
    const delta = prior ? count - prior.sample.replies : 0;
    const growth = prior && elapsed >= 4 && elapsed <= 35 && delta >= 2 && delta / elapsed >= 0.25
      ? { replies: delta, minutes: Math.round(elapsed) } : null;
    const earlyBurst = !prior && age <= 20 && count >= 4;
    // Keep the baseline across short or flat intervals; reset on stale/decreasing counters.
    if (!prior || delta < 0 || elapsed > 35) {
      state[id] = { sample: { at: now, replies: count } };
    } else {
      state[id] = prior;
    }
    if (growth || earlyBurst) {
      // Preserve eligibility across runs until handled, even if the notification cap was hit.
      if (earlyBurst) delete state[id];
      candidates.push({
        id, url: url.origin + url.pathname, author, text: text.slice(0, 1600),
        ageMinutes: Math.floor(age), replies: count, growth,
        score: (growth ? 30 + (delta / elapsed) * 10 : 10) + Math.min(count, 20) - age / 10,
      });
    }
  }
  return { state, candidates: candidates.sort((a, b) => b.score - a.score) };
}

export interface EarlyThreadsDependencies {
  search(): Promise<ApifyThreadPost[]>;
  readState(): Promise<WatchState | null>;
  writeState(state: WatchState): Promise<void>;
  draft(candidate: Candidate): Promise<string | null>;
  alert(candidate: Candidate, comment: string): Promise<void>;
  now(): number;
}

export async function runEarlyThreads(deps: EarlyThreadsDependencies, own: string) {
  const previous = await deps.readState() ?? {};
  const posts = await deps.search();
  const now = deps.now();
  const { state, candidates } = detectEarlyThreads(posts, previous, now, own);
  // Persist the new baselines, even if a later service fails. Single-run lock is held by the route.
  const save = () => deps.writeState(Object.fromEntries(
    Object.entries(state).sort((a, b) => b[1].sample.at - a[1].sample.at).slice(0, 480),
  ));
  await save();
  let sent = 0;
  let skipped = 0;
  for (const candidate of candidates.slice(0, 2)) {
    const comment = (await deps.draft(candidate))?.trim();
    if (comment) {
      await deps.alert(candidate, comment);
      sent++;
    } else {
      skipped++;
    }
    state[candidate.id] = { sample: { at: now, replies: candidate.replies }, done: true };
    await save();
  }
  return { fetched: posts.length, candidates: candidates.length, sent, skipped };
}
