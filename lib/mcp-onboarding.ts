import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { authenticateMcp, mcpId, threadsAccountId, workspaceKey, zernioId, type McpPrincipal } from './mcp-auth';
import { activeBindingCheck, zernioProfileKey } from './mcp-bindings';
import { createReserveRequest } from './mcp-budget';
import { oauthEnabled } from './mcp-oauth';
import { cmdRaw, get } from './redis';
import { createZernioThreadsProvider } from './providers/zernio-threads';
import {
  intentToken, intentKey, profileIntentKey, intentState, intentRecord, INTENT_TTL_SECONDS, type IntentState,
} from './mcp-onboarding-state';

// Server orchestration only. Neither this module nor the profile resolver is a
// public MCP tool or HTTP route. The trusted UI must require human consent.
type TrustedOptions = {
  resolveAssignedProfile: (owner: McpPrincipal, workspaceId: string) => Promise<string | null>;
};
const beginInput = z.object({ workspaceId: mcpId }).strict();
const callbackInput = z.object({
  intent: intentToken, connected: z.literal('threads'), profileId: zernioId, accountId: zernioId,
}).strict();
const confirmInput = z.object({ intent: intentToken, confirmation: intentToken, accountId: threadsAccountId }).strict();
const token = () => randomBytes(32).toString('base64url');
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const enabled = () => typeof window === 'undefined' && oauthEnabled() &&
  process.env.OHV_MCP_THREADS_ONBOARDING_ENABLED === '1';

async function owner(request: Request): Promise<McpPrincipal | null> {
  if (!enabled()) return null;
  const principal = await authenticateMcp(request);
  return enabled() ? principal : null;
}
async function stillOwner(request: Request, principal: McpPrincipal) {
  return (await owner(request))?.userId === principal.userId;
}

const beginLua = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] or redis.call('GET', KEYS[2]) ~= ARGV[2]
  or redis.call('EXISTS', KEYS[3], KEYS[4]) ~= 0 then return 0 end
redis.call('MSET', KEYS[3], ARGV[3], KEYS[4], ARGV[4])
redis.call('EXPIRE', KEYS[3], ARGV[5])
redis.call('EXPIRE', KEYS[4], ARGV[5])
return 1
`;
const checkLua = `
local function authorized()
  return redis.call('GET', KEYS[1]) == ARGV[1]
    and redis.call('GET', KEYS[2]) == ARGV[2]
    and redis.call('GET', KEYS[3]) == ARGV[3]
    and redis.call('GET', KEYS[4]) == ARGV[4]
    and redis.call('PTTL', KEYS[3]) > 0
    and redis.call('PTTL', KEYS[4]) > 0
end
`;
const changeLua = checkLua + `
if not authorized() then return 0 end
redis.call('SET', KEYS[3], ARGV[5], 'KEEPTTL')
return 1
`;
const finishLua = checkLua + `
if not authorized() then return 0 end
local native = redis.call('GET', KEYS[5])
if (native and native ~= ARGV[5]) or redis.call('EXISTS', KEYS[6]) == 1 then return 0 end
redis.call('MSET', KEYS[5], ARGV[6], KEYS[6], ARGV[7])
redis.call('DEL', KEYS[3], KEYS[4])
return 1
`;
function check(hash: string, state: IntentState) {
  return {
    keys: [workspaceKey(state.workspaceId), zernioProfileKey(state.profileId), intentKey(hash), profileIntentKey(state.profileId)],
    args: [JSON.stringify({ ownerId: state.ownerId }), state.workspaceId, intentRecord(state), hash],
  };
}
async function transition(hash: string, state: IntentState, next: IntentState) {
  const { keys, args } = check(hash, state);
  return await cmdRaw(['EVAL', changeLua, keys.length, ...keys, ...args, intentRecord(next)]) === 1;
}
async function valid(hash: string, state: IntentState) {
  const { keys, args } = check(hash, state);
  return await cmdRaw(['EVAL', checkLua + 'return authorized() and 1 or 0', keys.length, ...keys, ...args]) === 1;
}
async function load(hash: string, principal: McpPrincipal) {
  const parsed = intentState.safeParse(await get<unknown>(intentKey(hash)));
  return parsed.success && parsed.data.ownerId === principal.userId ? parsed.data : null;
}
function provider(principal: McpPrincipal, hash: string, state: IntentState) {
  return createZernioThreadsProvider({
    enabled: enabled(), apiKey: process.env.ZERNIO_API_KEY ?? '',
    callbackUrl: process.env.OHV_MCP_THREADS_CALLBACK_URL,
    reserveRequest: createReserveRequest(principal, state.workspaceId, {
      kind: 'onboarding', profileId: state.profileId,
      verificationAccountId: 'accountId' in state ? state.accountId : undefined,
      intent: { digest: hash, state },
    }),
  });
}

// The resolver must return a dedicated, trusted, already assigned Zernio
// profile. No caller-supplied profile ID or automatic creation of paid profiles.
export async function beginThreadsConnection(request: Request, input: unknown, options: TrustedOptions):
  Promise<{ connectUrl: string } | null> {
  try {
    const data = beginInput.safeParse(input);
    if (!data.success) return null;
    const principal = await owner(request);
    if (!principal) return null;
    const workspaceId = data.data.workspaceId;
    // Do not call even the trusted allocator for somebody else's workspace.
    const expectedOwner = JSON.stringify({ ownerId: principal.userId });
    if (await cmdRaw(['GET', workspaceKey(workspaceId)]) !== expectedOwner) return null;
    const profileId = zernioId.parse(await options.resolveAssignedProfile(principal, workspaceId));
    const intent = token(), hash = digest(intent);
    const state: IntentState = { phase: 'issued', ownerId: principal.userId, workspaceId, profileId };
    const { keys, args } = check(hash, state);
    if (await cmdRaw(['EVAL', beginLua, keys.length, ...keys, ...args, INTENT_TTL_SECONDS]) !== 1) return null;
    const connectUrl = await provider(principal, hash, state).getConnectUrl({ profileId, intent });
    return await stillOwner(request, principal) && await valid(hash, state) ? { connectUrl } : null;
  } catch { return null; }
}

// The browser redirect is an untrusted hint, never a proof of ownership.
// Re-authenticate first, and verify exact identity from the provider.
export async function previewThreadsConnection(request: Request, input: unknown):
  Promise<{ accountId: string; username: string; confirmation: string } | null> {
  try {
    const data = callbackInput.safeParse(input);
    if (!data.success) return null;
    const principal = await owner(request);
    if (!principal) return null;
    const { intent, profileId, accountId } = data.data;
    const hash = digest(intent);
    const state = await load(hash, principal);
    if (!state || state.phase !== 'issued' || state.profileId !== profileId) return null;
    const next = { ...state, phase: 'verifying' as const, accountId };
    if (!await transition(hash, state, next)) return null;
    const account = await provider(principal, hash, next).verifyAccount({ profileId, accountId });
    if (!account.analyticsAccess || !await stillOwner(request, principal)) return null;
    const confirmation = token();
    const preview = { ...next, phase: 'preview' as const, platformUserId: account.platformUserId,
      username: account.username, confirmationHash: digest(confirmation) };
    if (!await transition(hash, next, preview)) return null;
    return { accountId: account.platformUserId, username: account.username, confirmation };
  } catch { return null; }
}

// Call only after a human sees the verified account and explicitly confirms.
// Consume intent and claim all binding indexes atomically; stale callbacks and
// concurrent confirmations cannot reassign either native or provider IDs.
export async function confirmThreadsConnection(request: Request, input: unknown):
  Promise<{ accountId: string; username: string } | null> {
  try {
    const data = confirmInput.safeParse(input);
    if (!data.success) return null;
    const principal = await owner(request);
    if (!principal) return null;
    const { intent, confirmation, accountId } = data.data;
    const hash = digest(intent);
    const state = await load(hash, principal);
    if (!state || state.phase !== 'preview' || state.platformUserId !== accountId ||
        state.confirmationHash !== digest(confirmation)) return null;
    const next = { ...state, phase: 'confirming' as const };
    if (!await transition(hash, state, next)) return null;
    const account = await provider(principal, hash, next).verifyAccount({
      profileId: next.profileId, accountId: next.accountId,
    });
    if (!account.analyticsAccess || account.platformUserId !== next.platformUserId ||
        account.username !== next.username || !await stillOwner(request, principal)) return null;
    const binding = activeBindingCheck(principal, next.workspaceId, account);
    const { keys, args } = check(hash, next);
    const claimed = await cmdRaw([
      'EVAL', finishLua, 6, ...keys, binding.keys[1], binding.keys[2],
      ...args, binding.legacy, binding.args[1], binding.args[2],
    ]);
    return claimed === 1 ? { accountId, username: account.username } : null;
  } catch { return null; }
}
