const fields = ['views', 'likes', 'replies', 'reposts', 'shares'] as const;
type Counts = Record<typeof fields[number], number | null>;

export async function fetchInsights(postId: string): Promise<Counts> {
  const counts: Counts = { views: null, likes: null, replies: null, reposts: null, shares: null };
  const token = process.env.THREADS_ACCESS_TOKEN;
  if (!token) return counts;
  const url = new URL('https://graph.threads.net/v1.0/' + encodeURIComponent(postId) + '/insights');
  url.searchParams.set('metric', fields.join(','));
  try {
    const response = await fetch(url, { headers: { Authorization: 'Bearer ' + token }, cache: 'no-store' });
    if (!response.ok) return counts;
    const body = await response.json();
    if (!Array.isArray(body?.data)) return counts;
    for (const field of fields) {
      const value = body.data.find((item: { name?: string } | null) => item?.name === field)?.values?.[0]?.value;
      if (Number.isSafeInteger(value) && value >= 0) counts[field] = value;
    }
  } catch {
    // Network failures and incomplete responses leave the observation unavailable.
  }
  return counts;
}
