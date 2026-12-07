// OHV-MCP-006E: internal, bounded, binding-scoped durable attempts.
// A claimed/held date never expires or automatically becomes retryable.
import { randomUUID } from 'node:crypto';
import { activeBindingCheck, activeBindingLua } from './mcp-bindings';
import { mcpId, threadsAccountId, type McpPrincipal } from './mcp-auth';
import { parseInstant, formatInstant } from './analytics/time';
import type { VerifiedThreadsBinding } from './providers/zernio-threads';
import { cmdRaw } from './redis';

export const MAX_COLLECTION_DATES = 128;
const MAX_ROW_BYTES = 100;
const TIMEOUT = 5000;
const HEADER = 'binding';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
type State = 'claimed' | 'recorded' | 'blocked' | 'hold';
export type CollectionClaim = Readonly<{ publicationDate: string; token: string; attemptedAtMs: number; deadlineMs: number }>;
type Attempt = { publicationDate: string; attemptedAt: string; state: State };
type Code = 'account_unavailable' | 'corrupt' | 'unavailable' | 'held' | 'cooldown' | 'expired' | 'limit_exceeded';
type Failure = { ok: false; code: Code };
const fail = (code: Code): Failure => ({ ok: false, code });
const dateMs = (date: string) => /^\d{4}-\d{2}-\d{2}$/.test(date) ? parseInstant(date + 'T00:00:00Z') : null;
const validMs = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 && n <= 7_289_654_400_000;

export function collectionJournalKey(workspaceId: string, nativeId: string): string {
  if (!mcpId.safeParse(workspaceId).success || workspaceId !== workspaceId.toLowerCase() ||
      !threadsAccountId.safeParse(nativeId).success) throw new Error('invalid_scope');
  return `ohv:mcp:collection:1:${workspaceId}:${nativeId}`;
}

function row(claim: CollectionClaim, state: State = 'claimed'): string {
  const ms = dateMs(claim.publicationDate);
  if (!uuid.test(claim.token) || !validMs(claim.attemptedAtMs) || !validMs(claim.deadlineMs) ||
      ms === null || claim.attemptedAtMs < ms || claim.attemptedAtMs > claim.deadlineMs) throw new Error('invalid_claim');
  return state + '|' + claim.token + '|' + claim.attemptedAtMs + '|' + claim.deadlineMs;
}

// All journal operations share the same canonical binding predicate.
const journalLua = activeBindingLua + `
local key = KEYS[5]
local function nowMs()
  local t = redis.call('TIME')
  return tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
end
local function journal()
  if not activeBinding() then return 'account_unavailable' end
  local ttl = redis.call('PTTL', key)
  if ttl == -2 then return 'empty' end
  if ttl ~= -1 or redis.call('TYPE', key).ok ~= 'hash' then return 'corrupt' end
  if redis.call('HLEN', key) > ${MAX_COLLECTION_DATES + 1} then return 'limit_exceeded' end
  if redis.call('HSTRLEN', key, '${HEADER}') ~= #ARGV[2] or redis.call('HGET', key, '${HEADER}') ~= ARGV[2] then return 'corrupt' end
  return 'present'
end
local function decode(raw)
  if not raw or #raw > ${MAX_ROW_BYTES} then return nil end
  local state, token, at, deadline = string.match(raw, '^([a-z]+)|([0-9a-f%-]+)|(%d+)|(%d+)$')
  if not state or (state ~= 'claimed' and state ~= 'recorded' and state ~= 'blocked' and state ~= 'hold') or #token ~= 36
    or #at > 13 or #deadline > 13 or tostring(tonumber(at)) ~= at or tostring(tonumber(deadline)) ~= deadline
    or tonumber(at) > tonumber(deadline) or string.sub(token,9,9) ~= '-' or string.sub(token,14,14) ~= '-'
    or string.sub(token,19,19) ~= '-' or string.sub(token,24,24) ~= '-'
    or string.sub(token,15,15) ~= '4' or not string.match(string.sub(token,20,20), '[89ab]') then return nil end
  local compact, dashes = string.gsub(token, '-', '')
  if #compact ~= 32 or dashes ~= 4 then return nil end
  return state, tonumber(at)
end
`;
const readLua = journalLua + `
local status = journal()
if status ~= 'empty' and status ~= 'present' then return {status} end
local now = nowMs()
local out = {'ok', tostring(now)}
if status == 'present' then
  for _, field in ipairs(redis.call('HKEYS', key)) do
    if field ~= '${HEADER}' then
      if #field ~= 10 or redis.call('HSTRLEN', key, field) > ${MAX_ROW_BYTES} then return {'corrupt'} end
      local raw = redis.call('HGET', key, field)
      local state, at = decode(raw)
      if not state or at > now then return {'corrupt'} end
      table.insert(out, field)
      table.insert(out, raw)
    end
  end
end
return out
`;
const claimLua = journalLua + `
local status = journal()
if status ~= 'empty' and status ~= 'present' then return {status} end
local now = nowMs()
local planned, deadline = tonumber(ARGV[7]), tonumber(ARGV[8])
if now < planned or now > deadline then return {'expired'} end
local date, token = ARGV[5], ARGV[6]
if status == 'present' then
  if redis.call('HSTRLEN', key, date) > ${MAX_ROW_BYTES} then return {'corrupt'} end
  local existing = redis.call('HGET', key, date)
  if existing then
    local state, at = decode(existing)
    if not state or at > now then return {'corrupt'} end
    if state ~= 'recorded' and state ~= 'blocked' then return {'held'} end
    if at >= planned or now - at < tonumber(ARGV[9]) then return {'cooldown'} end
  elseif redis.call('HLEN', key) >= ${MAX_COLLECTION_DATES + 1} then return {'limit_exceeded'} end
end
redis.call('HSET', key, '${HEADER}', ARGV[2], date, 'claimed|' .. token .. '|' .. tostring(now) .. '|' .. ARGV[8])
return {'ok', tostring(now)}
`;
const finishLua = journalLua + `
local status = journal()
if status ~= 'present' then return 0 end
if redis.call('HSTRLEN', key, ARGV[5]) ~= #ARGV[6] or redis.call('HGET', key, ARGV[5]) ~= ARGV[6] then return 0 end
redis.call('HSET', key, ARGV[5], ARGV[7])
return 1
`;

function failure(code: unknown): Failure {
  switch (code) {
    case 'account_unavailable': case 'corrupt': case 'held': case 'cooldown': case 'expired': case 'limit_exceeded': return fail(code);
    default: return fail('unavailable');
  }
}

// Used in the SAME Lua invocation as the existing atomic quota debit.
// No lease expiry permits another worker to take over an unknown attempt.
export function collectionReservationGuard(workspaceId: string, binding: VerifiedThreadsBinding, claim: CollectionClaim) {
  return {
    key: collectionJournalKey(workspaceId, binding.platformUserId),
    args: [claim.publicationDate, row(claim), String(claim.deadlineMs), String(claim.attemptedAtMs)],
    lua: `
local journalKey = KEYS[5]
if redis.call('PTTL', journalKey) ~= -1 or redis.call('TYPE', journalKey).ok ~= 'hash'
  or redis.call('HLEN', journalKey) > ${MAX_COLLECTION_DATES + 1}
  or redis.call('HSTRLEN', journalKey, '${HEADER}') ~= #ARGV[2]
  or redis.call('HGET', journalKey, '${HEADER}') ~= ARGV[2]
  or redis.call('HSTRLEN', journalKey, ARGV[5]) ~= #ARGV[6]
  or redis.call('HGET', journalKey, ARGV[5]) ~= ARGV[6] then return 0 end
local clock = redis.call('TIME')
local currentMs = tonumber(clock[1]) * 1000 + math.floor(tonumber(clock[2]) / 1000)
if currentMs > tonumber(ARGV[7]) or currentMs < tonumber(ARGV[8]) then return 0 end
`,
  };
}

export function createCollectionJournal(principal: McpPrincipal, workspaceId: string, binding: VerifiedThreadsBinding) {
  const check = activeBindingCheck(principal, workspaceId, binding);
  const keys = [...check.keys, collectionJournalKey(workspaceId, binding.platformUserId)];
  const run = (script: string, ...args: string[]) =>
    cmdRaw(['EVAL', script, keys.length, ...keys, ...check.args, ...args], AbortSignal.timeout(TIMEOUT));

  return {
    async read(): Promise<Failure | { ok: true; reportAtMs: number; attempts: Attempt[] }> {
      try {
        const res: unknown = await run(readLua);
        if (!Array.isArray(res)) return fail('unavailable');
        if (res[0] !== 'ok') return failure(res[0]);
        const now = Number(res[1]);
        if (typeof res[1] !== 'string' || !validMs(now) || res.length < 2 || res.length % 2 !== 0 ||
            res.length > 2 + MAX_COLLECTION_DATES * 2) return fail('corrupt');
        const attempts: Attempt[] = [];
        const seen = new Set<string>();
        for (let i = 2; i < res.length; i += 2) {
          const field = res[i], raw = res[i+1];
          if (typeof field !== 'string' || typeof raw !== 'string' || seen.has(field)) return fail('corrupt');
          const start = dateMs(field);
          const parts = /^(claimed|recorded|blocked|hold)\|([0-9a-f-]{36})\|(\d{1,13})\|(\d{1,13})$/.exec(raw);
          const at = Number(parts?.[3]);
          const deadline = Number(parts?.[4]);
          if (start === null || !parts || !uuid.test(parts[2]) || !validMs(at) || at < start || at > now ||
              !validMs(deadline) || at > deadline || String(deadline) !== parts[4] || String(at) !== parts[3]) return fail('corrupt');
          seen.add(field);
          attempts.push({ publicationDate: field, attemptedAt: formatInstant(at), state: parts[1] as State });
        }
        attempts.sort((a,b) => a.publicationDate.localeCompare(b.publicationDate));
        return { ok: true, reportAtMs: now, attempts };
      } catch { return fail('unavailable'); }
    },

    async claim(date: string, plannedAtMs: number, deadlineMs: number, cooldownMinutes: number):
      Promise<Failure | { ok: true; claim: CollectionClaim }> {
      try {
        const start = dateMs(date);
        if (start === null || !validMs(plannedAtMs) || !validMs(deadlineMs) || start > plannedAtMs ||
            plannedAtMs > deadlineMs || !Number.isInteger(cooldownMinutes) || cooldownMinutes < 1 || cooldownMinutes > 1440)
          return fail('corrupt');
        const token = randomUUID();
        const res: unknown = await run(claimLua, date, token, String(plannedAtMs), String(deadlineMs), String(cooldownMinutes * 60_000));
        if (!Array.isArray(res)) return fail('unavailable');
        if (res[0] !== 'ok') return failure(res[0]);
        const at = Number(res[1]);
        if (typeof res[1] !== 'string' || !validMs(at) || at < plannedAtMs || at > deadlineMs) return fail('corrupt');
        return { ok: true, claim: Object.freeze({ publicationDate: date, token, attemptedAtMs: at, deadlineMs }) };
      } catch { return fail('unavailable'); }
    },

    async finish(claim: CollectionClaim, state: 'recorded' | 'blocked' | 'hold'): Promise<boolean> {
      try {
        if (state !== 'recorded' && state !== 'blocked' && state !== 'hold') return false;
        return await run(finishLua, claim.publicationDate, row(claim), row(claim, state)) === 1;
      } catch { return false; }
    },
  };
}
