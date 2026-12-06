// Pure seam for future history storage. Never call with model-supplied scope
// or raw provider JSON: the caller must authenticate and verify the binding,
// then obtain the page from the scoped, quota-gated Threads provider.
import type { ThreadsAnalyticsPage } from '../providers/zernio-threads';
import type { HistoryScope, HistorySnapshotInput, HistoryWindowInput } from './history-types';
import { formatInstant, parseInstant } from './time';

const DAY_MS = 86_400_000;

export function mapZernioHistoryPage(scope: HistoryScope, page: ThreadsAnalyticsPage, retrievedAt: string): {
  source: { provider: 'zernio'; semantics: 'zernio-threads/1' };
  window: HistoryWindowInput;
  snapshots: HistorySnapshotInput[];
} {
  const start = parseInstant(page.fromDate + 'T00:00:00Z');
  const end = parseInstant(page.toDate + 'T00:00:00Z');
  const fetched = parseInstant(retrievedAt);
  if (start === null || end === null || fetched === null || end < start || end - start >= 30 * DAY_MS ||
      page.posts.length > 25) throw new Error('invalid_history_page');
  const source = { provider: 'zernio', semantics: 'zernio-threads/1' } as const;
  return {
    source,
    window: {
      start: formatInstant(start), end: formatInstant(end + DAY_MS),
      // A single provider page never proves completeness, even if hasMore=false.
      listingComplete: page.hasMore ? false : null,
      // Listing is independent of whether the row has an eligible measurement.
      posts: page.posts.map(p => ({ postId: p.postId, publishedAt: p.publishedAt })),
    },
    snapshots: page.posts.map(p => ({
      scope: { workspaceId: scope.workspaceId, platform: scope.platform, accountRef: scope.accountRef },
      source: { ...source }, postId: p.postId, publishedAt: p.publishedAt,
      snapshotAt: p.lastUpdated ?? null, retrievedAt: formatInstant(fetched), syncStatus: p.syncStatus,
      metrics: p.syncStatus === 'synced'
        ? { views: p.views, likes: p.likes, comments: p.comments, shares: p.shares }
        : { views: null, likes: null, comments: null, shares: null },
    })),
  };
}
