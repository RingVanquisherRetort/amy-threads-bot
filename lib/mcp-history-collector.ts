// OHV-MCP-006E: one internal, owner-authenticated collection pass.
// No route, cron, autonomous retry, pagination or public tool is registered.
import { z } from 'zod';
import { isDeepStrictEqual } from 'node:util';
import { authenticateMcp, mcpId, threadsAccountId } from './mcp-auth';
import { resolveProviderBinding } from './mcp-bindings';
import { createReserveRequest } from './mcp-budget';
import { pilotAnalyticsEnabled } from './mcp-live-analytics';
import { createCollectionJournal } from './mcp-collection-journal';
import { MAX_HISTORY_BYTES, readThreadsHistory, updateThreadsHistory } from './mcp-history-store';
import { buildSnapshotCollectionPlan } from './analytics/collection-plan';
import { buildHistoryStorageUpdate } from './analytics/history-storage';
import { STORAGE_SOURCE, HISTORY_STORAGE_INPUT_SCHEMA } from './analytics/history-storage-types';
import { COLLECTION_PLAN_INPUT_SCHEMA } from './analytics/collection-plan-types';
import { formatInstant, parseInstant } from './analytics/time';
import { mapZernioHistoryPage } from './analytics/zernio-history';
import { createZernioThreadsProvider, ZernioThreadsError } from './providers/zernio-threads';

const scope = z.object({
  workspaceId: mcpId.refine(v => v === v.toLowerCase()), platform: z.literal('threads'), accountRef: threadsAccountId,
}).strict();
const instant = z.string().max(40).refine(v => parseInstant(v) !== null);
const windowSchema = z.object({
  start: instant, end: instant, listingComplete: z.union([z.boolean(), z.null()]),
  posts: z.array(z.object({ postId: z.string().regex(/^\d{1,40}$/), publishedAt: instant }).strict()).max(10000),
}).strict();
const policySchema = z.object({
  cutoffAt: instant, maxRecords: z.number().int().min(1).max(10000),
  maxBytes: z.number().int().min(1).max(MAX_HISTORY_BYTES),
  targetAgeHours: z.union([z.literal(24),z.literal(72),z.literal(168)]),
  toleranceHours: z.number().finite().min(0).max(12),
  maxPages: z.number().int().min(0).max(10),
  remainingRequests: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  cooldownMinutes: z.number().int().min(1).max(1440),
}).strict();
const inputSchema = z.object({
  scope, listing: z.object({ scope, window: windowSchema }).strict(), policy: policySchema,
}).strict();

type Counts = { planned: number; claimed: number; recorded: number; skipped: number; received: number; unusable: number };
type FailureCode = 'disabled' | 'invalid_input' | 'unauthorized' | 'account_unavailable' | 'journal_unavailable' |
  'history_unavailable' | 'plan_refused' | 'budget_denied' | 'rate_limited' | 'provider_unavailable' | 'storage_unavailable';
export type CollectionResult = { ok: true; counts: Counts; listingCompletenessProven: false } |
  { ok: false; code: FailureCode; counts: Counts; listingCompletenessProven: false };

export function pilotCollectionEnabled(env: Readonly<NodeJS.ProcessEnv> = process.env): boolean {
  return env.OHV_MCP_HISTORY_COLLECTION_ENABLED === '1' && env.OHV_MCP_HISTORY_REDIS_ENABLED === '1' &&
    pilotAnalyticsEnabled(env);
}

// listing is constructed by a TRUSTED server listing source, not a model or HTTP tool argument.
// Until independently verified publication listing exists, it must use false/null for completeness.
// Quota hints may only reduce the plan. Actual shared debits are checked before every GET.
export async function collectPilotThreadsHistory(request: Request, input: unknown): Promise<CollectionResult> {
  const counts: Counts = { planned: 0, claimed: 0, recorded: 0, skipped: 0, received: 0, unusable: 0 };
  const failed = (code: FailureCode): CollectionResult => ({ ok: false, code, counts: { ...counts }, listingCompletenessProven: false });
  if (!pilotCollectionEnabled()) return failed('disabled');
  try {
    const parsed = inputSchema.safeParse(input);
    if (!parsed.success) return failed('invalid_input');
    const { scope: ownerScope, listing, policy } = parsed.data;
    const { workspaceId, accountRef } = ownerScope;
    if (!isDeepStrictEqual(ownerScope, listing.scope) ||
        Math.round(policy.toleranceHours * 3600000) / 3600000 !== policy.toleranceHours ||
        parseInstant(listing.window.start)! >= parseInstant(listing.window.end)!)
      return failed('invalid_input');

    const principal = await authenticateMcp(request);
    if (!principal || !pilotCollectionEnabled()) return failed('unauthorized');
    const binding = await resolveProviderBinding(principal, workspaceId, accountRef, AbortSignal.timeout(5000));
    if (!binding || binding.platformUserId !== accountRef) return failed('account_unavailable');
    const journal = createCollectionJournal(principal, workspaceId, binding);
    const sameOwner = async () => {
      if (!pilotCollectionEnabled()) return false;
      const current = await authenticateMcp(request);
      return !!current && current.userId === principal.userId && pilotCollectionEnabled();
    };
    const exactBinding = async () => isDeepStrictEqual(binding,
      await resolveProviderBinding(principal, workspaceId, accountRef, AbortSignal.timeout(5000)));

    const initial = await journal.read();
    if (!initial.ok) return failed(initial.code === 'account_unavailable' ? 'account_unavailable' : 'journal_unavailable');
    const reportAt = formatInstant(initial.reportAtMs);
    if (parseInstant(policy.cutoffAt)! > initial.reportAtMs) return failed('invalid_input');
    const historyPolicy = { reportAt, cutoffAt: policy.cutoffAt, maxRecords: policy.maxRecords, maxBytes: policy.maxBytes };
    const history = await readThreadsHistory(principal, workspaceId, accountRef, historyPolicy, binding);
    if (!history.ok) return failed(history.code === 'account_unavailable' ? 'account_unavailable' : 'history_unavailable');

    const plan = buildSnapshotCollectionPlan({
      schema: COLLECTION_PLAN_INPUT_SCHEMA, reportAt, cutoffAt: policy.cutoffAt, maxRecords: policy.maxRecords,
      targetAgeHours: policy.targetAgeHours, toleranceHours: policy.toleranceHours, maxPages: policy.maxPages,
      remainingRequests: policy.remainingRequests, cooldownMinutes: policy.cooldownMinutes, scope: ownerScope,
      source: STORAGE_SOURCE, window: listing.window, history: history.records,
      lastAttempts: initial.attempts.map(({ publicationDate, attemptedAt }) => ({ publicationDate, attemptedAt })),
    });
    if (plan.status !== 'ok') return failed('plan_refused');
    counts.planned = plan.jobs.length;

    for (const job of plan.jobs) {
      if (!await sameOwner()) return failed('unauthorized');
      if (!await exactBinding()) return failed('account_unavailable');
      const deadline = parseInstant(job.earliestDeadline);
      if (deadline === null || job.fromDate !== job.publicationDate || job.toDate !== job.publicationDate)
        return failed('plan_refused');
      const claimed = await journal.claim(job.publicationDate, initial.reportAtMs, deadline, policy.cooldownMinutes);
      if (!claimed.ok) {
        if (claimed.code === 'held' || claimed.code === 'cooldown' || claimed.code === 'expired') { counts.skipped++; continue; }
        return failed(claimed.code === 'account_unavailable' ? 'account_unavailable' : 'journal_unavailable');
      }
      counts.claimed++;
      const claim = claimed.claim;
      // Unknown failures after claim leave a durable hold (or claimed if
      // recording the hold fails); even a lost Redis response cannot trigger a retry.
      let recorded = false;
      let knownBudgetBlock = false;
      try {
        const debit = createReserveRequest(principal, workspaceId, { kind: 'bound', binding, collectionClaim: claim });
        const provider = createZernioThreadsProvider({
          enabled: pilotCollectionEnabled(), apiKey: process.env.ZERNIO_API_KEY ?? '',
          reserveRequest: async operation => {
            if (!await sameOwner()) return false;
            // Atomic Lua: exact claim + active binding + workspace AND global debit.
            return await debit(operation) && pilotCollectionEnabled();
          },
        });
        const page = await provider.readAnalytics(binding, job.fromDate, job.toDate);
        const retrievedAtMs = Date.now();
        if (retrievedAtMs < claim.attemptedAtMs || page.fromDate !== job.fromDate || page.toDate !== job.toDate ||
            page.posts.length > 25 || page.posts.some(post => {
              const published = parseInstant(post.publishedAt);
              return published === null || published > retrievedAtMs;
            })) return failed('provider_unavailable');
        if (!await sameOwner()) return failed('unauthorized');
        if (!await exactBinding()) return failed('account_unavailable');
        const retrievedAt = formatInstant(retrievedAtMs);
        const mapped = mapZernioHistoryPage(ownerScope, page, retrievedAt);
        // Prevalidate the WHOLE provider page using 006B. Pending/unknown is
        // legitimate, malformed/cross-scope/invalid timestamps are not.
        const checked = buildHistoryStorageUpdate({ schema: HISTORY_STORAGE_INPUT_SCHEMA,
          scope: ownerScope, source: STORAGE_SOURCE, reportAt: retrievedAt, cutoffAt: policy.cutoffAt,
          maxRecords: policy.maxRecords, existing: [], incoming: mapped.snapshots });
        if (checked.status !== 'ok' || !checked.counts || checked.counts.incoming.rejected > 0) return failed('storage_unavailable');
        const write = await updateThreadsHistory(principal, workspaceId, accountRef,
          { ...historyPolicy, reportAt: retrievedAt }, JSON.stringify(mapped.snapshots), binding);
        if (!write.ok) return failed(write.code === 'account_unavailable' ? 'account_unavailable' : 'storage_unavailable');
        if (!await sameOwner()) return failed('unauthorized');
        if (!await journal.finish(claim, 'recorded')) return failed('journal_unavailable');
        recorded = true;
        counts.recorded++;
        counts.received += page.posts.length;
        counts.unusable += checked.counts.incoming.unusable + checked.counts.incoming.expired;
      } catch (error) {
        if (error instanceof ZernioThreadsError) {
          // The provider guarantees budget_denied happens BEFORE the denied GET;
          // it is a known block, not an unknown transport outcome. A new
          // planned pass may attempt it after cooldown, never this pass.
          if (error.code === 'budget_denied') { knownBudgetBlock = true; return failed(error.code); }
          if (error.code === 'rate_limited') return failed(error.code);
          if (error.code === 'scope_mismatch' || error.code === 'not_connected') return failed('account_unavailable');
        }
        return failed('provider_unavailable');
      } finally {
        if (!recorded) await journal.finish(claim, knownBudgetBlock ? 'blocked' : 'hold');
      }
    }
    if (!await sameOwner()) return failed('unauthorized');
    if (!await exactBinding()) return failed('account_unavailable');
    return { ok: true, counts, listingCompletenessProven: false };
  } catch {
    return failed('journal_unavailable');
  }
}
