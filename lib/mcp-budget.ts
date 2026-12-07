import { z } from 'zod';
import { mcpId, workspaceKey, zernioId, type McpPrincipal } from './mcp-auth';
import { activeBindingCheck, activeBindingLua, zernioAccountKey, zernioProfileKey } from './mcp-bindings';
import type { VerifiedThreadsBinding, ZernioThreadsOptions } from './providers/zernio-threads';
import { cmdRaw } from './redis';
import { collectionReservationGuard, type CollectionClaim } from './mcp-collection-journal';
import { intentState, intentRecord, intentKey, profileIntentKey, type IntentProof } from './mcp-onboarding-state';

type ReservationScope =
  | { kind: 'bound'; binding: VerifiedThreadsBinding; collectionClaim?: CollectionClaim }
  | { kind: 'onboarding'; profileId: string; verificationAccountId?: string; intent?: IntentProof };

const requestSchema = z.discriminatedUnion('operation', [
  z.object({ operation: z.literal('connect_url'), profileId: zernioId }).strict(),
  z.object({ operation: z.literal('verify_account'), profileId: zernioId, accountId: zernioId }).strict(),
  z.object({ operation: z.literal('read_analytics'), profileId: zernioId, accountId: zernioId }).strict(),
]);

const onboardingLua = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] or redis.call('GET', KEYS[2]) ~= ARGV[2] then
  return 0
end
if ARGV[3] == 'verify_account' and redis.call('EXISTS', KEYS[3]) == 1 then
  return 0
end
`;

// One fixed key per workspace and one global key. Use the Redis clock so
// concurrent app instances agree on the UTC day. MSET debits both or neither.
const reserveLua = `
local day = math.floor(tonumber(redis.call('TIME')[1]) / 86400)
local function usedToday(key)
  local value = redis.call('GET', key)
  if not value then return 0 end
  local savedDay, used = string.match(value, '^(%d+):(%d+)$')
  savedDay, used = tonumber(savedDay), tonumber(used)
  if not savedDay or not used or savedDay > day or used > 2147483647 then return nil end
  if savedDay < day then return 0 end
  return used
end
local workspaceKey, globalKey = KEYS[#KEYS - 1], KEYS[#KEYS]
local workspaceUsed, globalUsed = usedToday(workspaceKey), usedToday(globalKey)
if not workspaceUsed or not globalUsed
  or workspaceUsed >= tonumber(ARGV[#ARGV - 1]) or globalUsed >= tonumber(ARGV[#ARGV]) then
  return 0
end
redis.call('MSET', workspaceKey, day .. ':' .. (workspaceUsed + 1),
  globalKey, day .. ':' .. (globalUsed + 1))
return 1
`;

export function parseDailyQuota(value: string | undefined): number {
  if (!value || !/^[1-9][0-9]{0,9}$/.test(value)) return 0;
  const parsed = Number(value);
  return parsed <= 2_147_483_647 ? parsed : 0;
}

// Construct per authenticated request with IDs from server-side resolution or
// a verified onboarding intent. Only the exact scoped operation can spend quota.
export function createReserveRequest(
  principal: McpPrincipal, workspaceId: string, scope: ReservationScope,
): ZernioThreadsOptions['reserveRequest'] {
  const ownerId = mcpId.parse(principal.userId);
  mcpId.parse(workspaceId);

  let keys: string[], args: string[], authorize: string;
  let profileId: string, accountId: string | undefined;
  let intentArgs: string[] = [];
  const onboarding = scope.kind === 'onboarding';
  if (onboarding) {
    profileId = zernioId.parse(scope.profileId);
    accountId = zernioId.optional().parse(scope.verificationAccountId);
    const profileKey = zernioProfileKey(profileId);
    keys = [workspaceKey(workspaceId), profileKey, accountId ? zernioAccountKey(accountId) : profileKey];
    args = [JSON.stringify({ ownerId }), workspaceId];
    authorize = onboardingLua;
    if (scope.intent) {
      const state = intentState.parse(scope.intent.state);
      if (state.ownerId !== ownerId || state.workspaceId !== workspaceId || state.profileId !== profileId ||
          (accountId === undefined ? state.phase !== 'issued' :
            (state.phase !== 'verifying' && state.phase !== 'confirming') || state.accountId !== accountId)) {
        throw new Error('Invalid onboarding reservation scope');
      }
      keys.push(intentKey(scope.intent.digest), profileIntentKey(profileId));
      intentArgs = [intentRecord(state), scope.intent.digest];
      authorize += `
if redis.call('GET', KEYS[4]) ~= ARGV[4] or redis.call('GET', KEYS[5]) ~= ARGV[5]
  or redis.call('PTTL', KEYS[4]) <= 0 or redis.call('PTTL', KEYS[5]) <= 0 then return 0 end
`;
    }
  } else {
    ({ profileId, accountId } = scope.binding);
    const check = activeBindingCheck({ userId: ownerId }, workspaceId, scope.binding);
    ({ keys, args } = check);
    authorize = activeBindingLua + 'if not activeBinding() then return 0 end\n';
    if (scope.collectionClaim) {
      const guard = collectionReservationGuard(workspaceId, scope.binding, scope.collectionClaim);
      keys.push(guard.key);
      args.push(...guard.args);
      authorize += guard.lua;
    }
  }

  keys.push(`ohv:mcp:budget:zernio:workspace:${workspaceId}`, 'ohv:mcp:budget:zernio:global');
  return async request => {
    const operation = requestSchema.safeParse(request);
    if (!operation.success || operation.data.profileId !== profileId) return false;
    const data = operation.data;
    if (data.operation === 'connect_url') {
      if (!onboarding || accountId !== undefined) return false;
    } else if (data.accountId !== accountId || (onboarding && data.operation !== 'verify_account')) {
      return false;
    }

    const workspaceLimit = parseDailyQuota(process.env.OHV_MCP_ZERNIO_WORKSPACE_DAILY_LIMIT);
    const globalLimit = parseDailyQuota(process.env.OHV_MCP_ZERNIO_GLOBAL_DAILY_LIMIT);
    if (!workspaceLimit || !globalLimit) return false;

    try {
      return await cmdRaw([
        'EVAL', authorize + reserveLua, keys.length, ...keys, ...args,
        ...(onboarding ? [data.operation, ...intentArgs] : []), workspaceLimit, globalLimit,
      ], !onboarding && scope.collectionClaim ? AbortSignal.timeout(5000) : undefined) === 1;
    } catch {
      return false;
    }
  };
}
