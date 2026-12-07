import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { profileBody, profileVersion, revision, utc, hasInference } from './editorial/author-profile';
import { parseEditorialScope, sameEditorialScope, type EditorialScope } from './editorial/scope';
import { activeBindingCheck, activeBindingLua, verifiedThreadsBinding } from './mcp-bindings';
import { mcpId, type McpPrincipal } from './mcp-auth';
import type { VerifiedThreadsBinding } from './providers/zernio-threads';

// Integration must propagate the signal through the resolver AND the HTTP request.
type Transport = {
  resolveProviderBinding(p: McpPrincipal, ws: string, id: string, signal: AbortSignal): Promise<VerifiedThreadsBinding | null>;
  cmdRaw(args: (string | number)[], signal: AbortSignal): Promise<unknown>;
};
const cap = 32 * 1024;
const stored = z.object({ ownerId: mcpId, binding: verifiedThreadsBinding.strict(), profile: profileVersion }).strict();
const script = activeBindingLua + `
if not activeBinding() then return {'denied'} end
local ttl = redis.call('PTTL', KEYS[5])
local raw = false
if ttl ~= -2 then
  if ttl ~= -1 or redis.call('TYPE', KEYS[5]).ok ~= 'string'
    or redis.call('STRLEN', KEYS[5]) > 32768 then return {'corrupt'} end
  raw = redis.call('GET', KEYS[5])
  if raw == '' then return {'corrupt'} end
end
if ARGV[5] == 'read' then
  if raw then return {'present',raw} end
  return {'empty'}
end
if (raw or '') ~= ARGV[6] then return {'stale'} end
if ARGV[7] ~= '' then
  if #ARGV[7] > 32768 then return {'too_large'} end
  redis.call('SET', KEYS[5], ARGV[7])
end
return {'ok'}
`;
type Action = { kind: 'read' } | { kind: 'propose'; expected: string | null; proposal: unknown; now: string } |
  { kind: 'confirm'; expected: string; now: string };
type Code = 'disabled' | 'invalid' | 'denied' | 'corrupt' | 'stale' | 'too_large' | 'unavailable' | 'inference_pending';
type Result = { ok: false; code: Code } | { ok: true; profile: z.infer<typeof profileVersion> | null };
const fail = (code: Code): Result => ({ ok: false, code });
const redisFailure = (tag: unknown) => fail(tag === 'denied' || tag === 'corrupt' || tag === 'stale' ||
  tag === 'too_large' ? tag : 'unavailable');

export function createAuthorProfileStore(transport: Transport) {
  async function access(principal: McpPrincipal, selection: EditorialScope, action: Action): Promise<Result> {
    if (process.env.OHV_MCP_AUTHOR_PROFILE_ENABLED !== '1') return fail('disabled');
    try {
      const scope = parseEditorialScope(selection);
      const owner = mcpId.safeParse(principal?.userId);
      if (!scope || !owner.success) return fail('invalid');
      if (action.kind !== 'read' && (!utc.safeParse(action.now).success ||
          (!(action.kind === 'propose' && action.expected === null) && !revision.safeParse(action.expected).success))) return fail('invalid');
      const proposal = action.kind === 'propose' ? profileBody.safeParse(action.proposal) : null;
      if (proposal && !proposal.success) return fail('invalid');
      const actor = { userId: owner.data };
      const signal = AbortSignal.timeout(5000);
      const binding = await transport.resolveProviderBinding(actor, scope.workspaceId, scope.accountRef, signal);
      if (!binding || binding.platformUserId !== scope.accountRef) return fail('denied');
      const check = activeBindingCheck(actor, scope.workspaceId, binding);
      const key = `ohv:mcp:editorial:profile:1:${scope.workspaceId}:${scope.accountRef}`;
      const command = async (...args: string[]) => {
        signal.throwIfAborted();
        const result = await transport.cmdRaw(['EVAL', script, 5, ...check.keys, key, ...check.args, ...args], signal);
        signal.throwIfAborted();
        if (!Array.isArray(result)) throw Error();
        return result;
      };
      const result = await command('read');
      let raw = '', profile: z.infer<typeof profileVersion> | null = null;
      if (result[0] === 'present') {
        raw = result[1];
        if (typeof raw !== 'string' || Buffer.byteLength(raw) > cap) return fail('corrupt');
        let json: unknown;
        try { json = JSON.parse(raw); } catch { return fail('corrupt'); }
        const decoded = stored.safeParse(json);
        if (!decoded.success || decoded.data.ownerId !== actor.userId || JSON.stringify(json) !== raw || !sameEditorialScope(decoded.data.profile.scope, scope) ||
            decoded.data.binding.accountId !== binding.accountId || decoded.data.binding.profileId !== binding.profileId ||
            decoded.data.binding.platformUserId !== scope.accountRef) return fail('corrupt');
        profile = decoded.data.profile;
      } else if (result[0] !== 'empty') return redisFailure(result[0]);

      let replacement = '';
      if (action.kind !== 'read') {
        if ((profile?.revision ?? null) !== action.expected) return fail('stale');
        if (profile && Date.parse(action.now) < Date.parse(profile.updatedAt)) return fail('invalid');
        if (action.kind === 'confirm' && !profile?.proposed) return fail('stale');
        if (action.kind === 'confirm' && profile?.proposed && hasInference(profile.proposed)) return fail('inference_pending');
        profile = {
          schema: 'ohv.editorial.profile/1', scope, revision: randomUUID(), updatedAt: action.now,
          confirmed: action.kind === 'confirm' ? profile!.proposed : profile?.confirmed ?? null,
          proposed: proposal?.success ? proposal.data : null,
        };
        replacement = JSON.stringify({ ownerId: actor.userId, binding, profile });
        if (Buffer.byteLength(replacement) > cap) return fail('too_large');
      }
      const [tag] = await command('compare', raw, replacement);
      return tag === 'ok' ? { ok: true, profile } : redisFailure(tag);
    } catch { return fail('unavailable'); }
  }

  return {
    readAuthorProfile: (p: McpPrincipal, scope: EditorialScope) => access(p, scope, { kind: 'read' }),
    proposeAuthorProfile: (p: McpPrincipal, scope: EditorialScope, expected: string | null, proposal: unknown, now: string) =>
      access(p, scope, { kind: 'propose', expected, proposal, now }),
    // Trusted caller has verified an explicit owner decision for this exact revision.
    confirmAuthorProfile: (p: McpPrincipal, scope: EditorialScope, expected: string, now: string) =>
      access(p, scope, { kind: 'confirm', expected, now }),
  };
}
