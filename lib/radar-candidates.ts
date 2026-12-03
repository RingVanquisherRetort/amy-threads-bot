import type { ApifyThreadPost } from './apify-threads';

// Offline adapter for recordings from the early-threads-radar branch.
export function radarCandidates(posts: ApifyThreadPost[], authors: string[], own: string, now: number) {
  const normalize = (handle: string) => handle.trim().replace(/^@/, '').toLowerCase();
  const allowed = new Set(authors.map(normalize));
  const seen = new Set<string>();
  const result = [];
  for (const post of posts) {
    const author = normalize(post.author?.username ?? '');
    const age = now - Date.parse(post.createdAt ?? '');
    if (!post.id || seen.has(post.id) || !post.text || !author || !allowed.has(author) || author === normalize(own)) continue;
    if (!Number.isFinite(age) || age < 0 || age >= 1_200_000 || !/^https:\/\/(?:www\.)?threads\.(com|net)\//i.test(post.url ?? '')) continue;
    if (post.replyCount !== undefined && (!Number.isInteger(post.replyCount) || post.replyCount < 0 || post.replyCount > 10)) continue;
    seen.add(post.id);
    result.push({ id: post.id, author, text: post.text, url: post.url!, age });
  }
  return result.sort((a, b) => a.age - b.age).slice(0, 2);
}
