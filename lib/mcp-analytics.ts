// OHV-MCP-004: server-side integration seam, intentionally not exposed by an MCP route.
// No OAuth, real credential or provider construction in this module.
import { z } from 'zod';
import { authenticateMcp, getOwnedThreadsAccount, threadsAccountId, type McpPrincipal } from './mcp-auth';
import { buildAnalyticsReport, parseInstant, type AnalyticsReport } from './analytics';
import {
  ZernioThreadsError, type VerifiedThreadsBinding, type ThreadsAnalyticsPage,
} from './providers/zernio-threads';

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
export const ownedAnalyticsInput = z.object({
  workspaceId: z.string().uuid(), accountId: threadsAccountId,
  fromDate: date, toDate: date,
}).strict();
const DAY = 86_400_000;

type AnalyticsReader = { readAnalytics(binding: VerifiedThreadsBinding, fromDate: string, toDate: string): Promise<ThreadsAnalyticsPage> };

export type AnalyticsDependencies = {
  // Trusted server-only lookup from an immutable, verified, owner-scoped binding.
  // Never obtain provider ids from MCP arguments or callback query strings.
  resolveProviderBinding(principal: McpPrincipal, workspaceId: string, nativeAccountId: string):
    Promise<VerifiedThreadsBinding | null>;
  now?: () => number;
} & (
  { provider: AnalyticsReader; createProvider?: never } |
  { provider?: never; createProvider(principal: McpPrincipal, workspaceId: string, binding: VerifiedThreadsBinding): AnalyticsReader }
);

export type OwnedAnalyticsResult =
  | { ok: false; code: 'unauthorized' | 'invalid_input' | 'account_unavailable' | 'budget_denied' |
      'rate_limited' | 'analytics_unavailable' | 'provider_unavailable' }
  | { ok: true; report: AnalyticsReport; limitations: string[]; unknownFreshnessPosts: number; listedPosts: number; unmeasuredPosts: number };

function reportFromPage(page: ThreadsAnalyticsPage, nativeId: string, fetchedAtMs: number):
  Extract<OwnedAnalyticsResult, { ok: true }> {
  const start = parseInstant(page.fromDate + 'T00:00:00Z');
  const endDay = parseInstant(page.toDate + 'T00:00:00Z');
  if (start === null || endDay === null || endDay < start || endDay - start >= 30 * DAY ||
      !Number.isFinite(fetchedAtMs) || page.posts.length > 25) throw new Error('invalid_page');
  const observedAt = new Date(fetchedAtMs).toISOString();
  let unknownFreshnessPosts = 0;
  let unmeasuredPosts = 0;
  const posts = page.posts.flatMap(p => {
    const published = parseInstant(p.publishedAt);
    const updated = p.lastUpdated === null ? null : parseInstant(p.lastUpdated);
    // Impossible provider times invalidate the snapshot instead of silently shifting dates.
    if (published === null || published < start || published >= endDay + DAY ||
        published > fetchedAtMs || (p.lastUpdated !== null &&
        (updated === null || updated < published || updated > fetchedAtMs))) throw new Error('invalid_snapshot_time');
    if (updated === null) unknownFreshnessPosts++;
    if (updated === null || p.syncStatus !== 'synced') {
      unmeasuredPosts++;
      return [];
    }
    return [{
      id: p.postId, platform: 'threads', accountRef: nativeId,
      publishedAt: p.publishedAt, observedAt: p.lastUpdated!,
      metrics: {
        views: p.views,
        likes: p.likes,
        replies: p.comments,
        // Zernio combines reposts and quotes in shares. Never invent a separate zero.
        reposts: null, shares: p.shares,
      },
    }];
  });
  const report = buildAnalyticsReport({
    schema: 'ohv.analytics.input/1',
    observedAt,
    scope: { platform: 'threads', accountRef: nativeId },
    sources: [{ provider: 'zernio', dataset: 'threads-analytics', retrievedAt: observedAt }],
    windows: {
      current: {
        start: new Date(start).toISOString(), end: new Date(endDay + DAY).toISOString(),
        // Provider pagination may be complete, but sync coverage is unverified.
        listingComplete: page.hasMore ? false : null,
      },
    },
    posts,
  }, {
    maturityHours: 72, minSampleForComparison: 3,
    // One cached snapshot; no equal-age history or independently verified format/topic labels.
    ranking: { metric: 'views', statistic: 'median', minPostsPerGroup: 3, dimensions: [] },
  });
  if (report.status === 'invalid_input' || report.intake?.accepted !== posts.length) throw new Error('invalid_report');
  return {
    ok: true, report, unknownFreshnessPosts, listedPosts: page.posts.length, unmeasuredPosts,
    limitations: [
      'Снимок накопленных просмотров и реакций, не уникальный охват и не прирост за период.',
      'shares — объединённые репосты и цитирования Zernio; отдельные репосты, interactions и engagementRate недоступны.',
      'Полнота синхронизации не подтверждена; пустой список не доказывает отсутствие публикаций.',
      'Сравнение окон и рейтинги отключены до появления сопоставимых снимков и проверенных меток.',
      'Публикации без подтвержденного времени обновления или синхронизации исключены из измерений: момент чтения не подменяет snapshotAt.',
    ],
  };
}

// A token, not a principal supplied by the model, establishes identity for every call.
// The integration remains dormant until real OAuth, durable bindings and quota reservations exist.
export async function readOwnedThreadsAnalytics(request: Request, args: unknown, deps: AnalyticsDependencies):
  Promise<OwnedAnalyticsResult> {
  try {
    const principal = await authenticateMcp(request);
    if (!principal) return { ok: false, code: 'unauthorized' };
    const parsed = ownedAnalyticsInput.safeParse(args);
    if (!parsed.success) return { ok: false, code: 'invalid_input' };
    const { workspaceId, accountId, fromDate, toDate } = parsed.data;
    const start = parseInstant(fromDate + 'T00:00:00Z');
    const end = parseInstant(toDate + 'T00:00:00Z');
    const requestTime = (deps.now ?? Date.now)();
    if (start === null || end === null || end < start || end - start >= 30 * DAY ||
        !Number.isFinite(requestTime) || end > Math.floor(requestTime / DAY) * DAY) return { ok: false, code: 'invalid_input' };
    if (!await getOwnedThreadsAccount(principal, workspaceId, accountId)) return { ok: false, code: 'account_unavailable' };
    const binding = await deps.resolveProviderBinding(principal, workspaceId, accountId);
    if (!binding || binding.platformUserId !== accountId) return { ok: false, code: 'account_unavailable' };
    const provider = deps.createProvider ? deps.createProvider(principal, workspaceId, binding) : deps.provider;
    const page = await provider.readAnalytics(binding, fromDate, toDate);
    if (page.fromDate !== fromDate || page.toDate !== toDate) return { ok: false, code: 'provider_unavailable' };
    // Re-check the session and binding before returning data (e.g. revoked during fetch).
    const currentPrincipal = await authenticateMcp(request);
    if (!currentPrincipal || currentPrincipal.userId !== principal.userId) return { ok: false, code: 'unauthorized' };
    if (!(await getOwnedThreadsAccount(currentPrincipal, workspaceId, accountId))) return { ok: false, code: 'account_unavailable' };
    const currentBinding = await deps.resolveProviderBinding(currentPrincipal, workspaceId, accountId);
    if (!currentBinding || currentBinding.platformUserId !== binding.platformUserId ||
        currentBinding.profileId !== binding.profileId || currentBinding.accountId !== binding.accountId) {
      return { ok: false, code: 'account_unavailable' };
    }
    return reportFromPage(page, accountId, (deps.now ?? Date.now)());
  } catch (error) {
    if (error instanceof ZernioThreadsError) {
      switch (error.code) {
        case 'scope_mismatch': case 'not_connected': return { ok: false, code: 'account_unavailable' };
        case 'invalid_input': return { ok: false, code: 'invalid_input' };
        case 'budget_denied': case 'rate_limited': case 'analytics_unavailable':
          return { ok: false, code: error.code };
      }
    }
    return { ok: false, code: 'provider_unavailable' };
  }
}
