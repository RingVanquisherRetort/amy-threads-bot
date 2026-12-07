import { z } from 'zod';
import {
  mcpId, nativeThreadsBinding, providerThreadsBinding, threadsBindingKey,
  workspaceKey, zernioId, type McpPrincipal,
} from './mcp-auth';
import type { AnalyticsDependencies } from './mcp-analytics';
import type { VerifiedThreadsBinding } from './providers/zernio-threads';
import { cmdRaw, get } from './redis';

export const verifiedThreadsBinding = z.object({
  profileId: zernioId, accountId: zernioId, platformUserId: nativeThreadsBinding.shape.accountId,
});

export const zernioAccountKey = (accountId: string) => `ohv:mcp:zernio:account:${accountId}`;
export const zernioProfileKey = (profileId: string) => `ohv:mcp:zernio:profile:${profileId}`;

const scopeRecord = nativeThreadsBinding.pick({ ownerId: true, workspaceId: true });

type ProviderRecord = z.infer<typeof providerThreadsBinding>;

function bindingKeys(record: ProviderRecord) {
  return [
    workspaceKey(record.workspaceId), threadsBindingKey(record.accountId),
    zernioAccountKey(record.providerAccountId), zernioProfileKey(record.profileId),
  ];
}

export function activeBindingCheck(principal: McpPrincipal, workspaceId: string, ids: VerifiedThreadsBinding) {
  const scope = scopeRecord.parse({ ownerId: principal.userId, workspaceId });
  const binding = verifiedThreadsBinding.parse(ids);
  // Keep the legacy field order: Lua compares these canonical JSON records
  // byte-for-byte, so an unknown schema cannot be mistaken for an owned record.
  const legacy = { ...scope, accountId: binding.platformUserId };
  const record: ProviderRecord = {
    ...legacy, profileId: binding.profileId, providerAccountId: binding.accountId, state: 'active',
  };
  return {
    keys: bindingKeys(record),
    args: [JSON.stringify({ ownerId: scope.ownerId }), JSON.stringify(record), record.accountId, workspaceId],
    legacy: JSON.stringify(legacy), revoked: JSON.stringify({ ...record, state: 'revoked' }),
  };
}

// Workspace, native binding, account index and profile assignment are checked in
// one Redis snapshot. The reservation script uses the same predicate before debit.
export const activeBindingLua = `
local function activeBinding()
  return redis.call('GET', KEYS[1]) == ARGV[1]
    and redis.call('GET', KEYS[2]) == ARGV[2]
    and redis.call('GET', KEYS[3]) == ARGV[3]
    and redis.call('GET', KEYS[4]) == ARGV[4]
end
`;

const bindLua = activeBindingLua + `
if activeBinding() then return 1 end
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
local native = redis.call('GET', KEYS[2])
local profile = redis.call('GET', KEYS[4])
if (native and native ~= ARGV[5]) or redis.call('GET', KEYS[3])
  or (profile and profile ~= ARGV[4]) then return 0 end
redis.call('MSET', KEYS[2], ARGV[2], KEYS[3], ARGV[3], KEYS[4], ARGV[4])
return 1
`;

const revokeLua = activeBindingLua + `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
if redis.call('GET', KEYS[2]) == ARGV[5] and redis.call('GET', KEYS[3]) == ARGV[6] then
  return 1
end
if not activeBinding() then return 0 end
redis.call('MSET', KEYS[2], ARGV[5], KEYS[3], ARGV[6])
return 1
`;

const assignProfileLua = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
local profile = redis.call('GET', KEYS[2])
if profile then return profile == ARGV[2] and 1 or 0 end
redis.call('SET', KEYS[2], ARGV[2])
return 1
`;

// For trusted provisioning code after it has verified the profile assignment.
export async function assignVerifiedZernioProfile(
  principal: McpPrincipal, workspaceId: string, profileId: string,
): Promise<boolean> {
  const scope = scopeRecord.parse({ ownerId: principal.userId, workspaceId });
  return await cmdRaw([
    'EVAL', assignProfileLua, 2, workspaceKey(workspaceId), zernioProfileKey(zernioId.parse(profileId)),
    JSON.stringify({ ownerId: scope.ownerId }), workspaceId,
  ]) === 1;
}

// Only trusted server code may pass the IDs verified by the provider. A legacy
// native-only row can be upgraded by its existing owner after that verification.
export async function bindVerifiedProviderAccount(
  principal: McpPrincipal, workspaceId: string, binding: VerifiedThreadsBinding,
): Promise<boolean> {
  const check = activeBindingCheck(principal, workspaceId, binding);
  return await cmdRaw(['EVAL', bindLua, check.keys.length, ...check.keys, ...check.args, check.legacy]) === 1;
}

async function ownedProviderRecord(principal: McpPrincipal, workspaceId: string, accountId: string, signal?: AbortSignal) {
  if (!mcpId.safeParse(workspaceId).success || !nativeThreadsBinding.shape.accountId.safeParse(accountId).success) {
    return null;
  }
  const stored = providerThreadsBinding.safeParse(await get<unknown>(threadsBindingKey(accountId), signal));
  if (!stored.success || stored.data.ownerId !== principal.userId ||
      stored.data.workspaceId !== workspaceId || stored.data.accountId !== accountId) return null;
  return stored.data;
}

function providerIds(record: ProviderRecord): VerifiedThreadsBinding {
  return { profileId: record.profileId, accountId: record.providerAccountId, platformUserId: record.accountId };
}

export const resolveProviderBinding = (async (
  principal: McpPrincipal, workspaceId: string, nativeAccountId: string, signal?: AbortSignal,
) => {
  const record = await ownedProviderRecord(principal, workspaceId, nativeAccountId, signal);
  if (!record || record.state !== 'active') return null;
  const binding = providerIds(record);
  const check = activeBindingCheck(principal, workspaceId, binding);
  return await cmdRaw([
    'EVAL', activeBindingLua + 'return activeBinding() and 1 or 0', check.keys.length,
    ...check.keys, ...check.args,
  ], signal) === 1 ? binding : null;
}) satisfies AnalyticsDependencies['resolveProviderBinding'];

// Keep permanent tombstones for both IDs. A retried callback, legacy SET NX,
// or a second profile cannot claim either identifier after revocation.
export async function revokeProviderBinding(
  principal: McpPrincipal, workspaceId: string, nativeAccountId: string,
): Promise<boolean> {
  const record = await ownedProviderRecord(principal, workspaceId, nativeAccountId);
  if (!record) return false;
  const check = activeBindingCheck(principal, workspaceId, providerIds(record));
  return await cmdRaw([
    'EVAL', revokeLua, check.keys.length, ...check.keys, ...check.args, check.revoked, 'revoked:' + nativeAccountId,
  ]) === 1;
}
