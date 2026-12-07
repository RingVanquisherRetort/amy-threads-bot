import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { buildHistoryStorageUpdate } from './analytics/history-storage';
import {
  HISTORY_STORAGE_INPUT_SCHEMA, MAX_INCOMING_PAGE, MAX_STORED_RECORDS, STORAGE_SOURCE, type StoredHistoryRecord,
} from './analytics/history-storage-types';
import { formatInstant, parseInstant } from './analytics/time';
import { mcpId, threadsAccountId, type McpPrincipal } from './mcp-auth';
import { activeBindingCheck, activeBindingLua, resolveProviderBinding, verifiedThreadsBinding } from './mcp-bindings';
import { cmdRaw } from './redis';
import type { VerifiedThreadsBinding } from './providers/zernio-threads';

export const MAX_HISTORY_BYTES = 256 * 1024;
const MAX_ATTEMPTS = 3;
const TIMEOUT_MS = 5000;
const SCHEMA = 'ohv.mcp.history.redis/1';
const revisionPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

const scopeSchema = z.object({
  workspaceId: mcpId.refine(value => value === value.toLowerCase()), platform: z.literal('threads'), accountRef: threadsAccountId,
}).strict();
const envelope = z.object({
  schema: z.literal(SCHEMA),
  scope: scopeSchema,
  source: z.object({ provider: z.literal(STORAGE_SOURCE.provider), semantics: z.literal(STORAGE_SOURCE.semantics) }).strict(),
  binding: verifiedThreadsBinding.strict(),
  revision: z.string().regex(revisionPattern),
  reportAt: z.string(),
  cutoffAt: z.string(),
  records: z.array(z.unknown()).max(MAX_STORED_RECORDS),
}).strict();

const policySchema = z.object({
  reportAt: z.string(), cutoffAt: z.string(),
  maxRecords: z.number().int().min(1).max(MAX_STORED_RECORDS),
  maxBytes: z.number().int().min(1).max(MAX_HISTORY_BYTES),
}).strict();

export type HistoryPolicy = Readonly<z.infer<typeof policySchema>>;
type Scope = z.infer<typeof scopeSchema>;
type Envelope = z.infer<typeof envelope>;
type FailureCode = 'disabled' | 'invalid_input' | 'account_unavailable' | 'corrupt' |
  'limit_exceeded' | 'policy_regression' | 'conflict' | 'unavailable';
type Failure = { ok: false; code: FailureCode };
type Success = { ok: true; revision: string | null; listing: { completenessProven: false } };
type ReadResult = Failure | (Success & { records: StoredHistoryRecord[] });
type UpdateResult = Failure | (Success & { changed: boolean });

const failure = (code: FailureCode): Failure => ({ ok: false, code });
const success = (revision: string | null): Success => ({ ok: true, revision, listing: { completenessProven: false } });

const checkedReadLua = activeBindingLua + `
local function history()
  if not activeBinding() then return 'account_unavailable' end
  local ttl = redis.call('PTTL', KEYS[5])
  if ttl == -2 then return 'empty' end
  if ttl ~= -1 or redis.call('TYPE', KEYS[5]).ok ~= 'string' then return 'corrupt' end
  if redis.call('STRLEN', KEYS[5]) > tonumber(ARGV[5]) then return 'limit_exceeded' end
  return 'present', redis.call('GET', KEYS[5])
end
`;

const readLua = checkedReadLua + `
local status, raw = history()
if status == 'present' then return {status, raw} end
return {status}
`;

// The full previous value includes its unique revision. Even a data-identical
// replacement with another revision fails this comparison.
const compareLua = checkedReadLua + `
local status, raw = history()
if status == 'empty' then
  if ARGV[6] ~= '' then return 'corrupt' end
elseif status == 'present' then
  if raw ~= ARGV[6] then return 'conflict' end
else
  return status
end
if ARGV[7] ~= '' then
  if #ARGV[7] > tonumber(ARGV[5]) then return 'limit_exceeded' end
  redis.call('SET', KEYS[5], ARGV[7])
end
return 'ok'
`;

function normalizePolicy(input: HistoryPolicy): HistoryPolicy | null {
  const parsed = policySchema.safeParse(input);
  if (!parsed.success) return null;
  const report = parseInstant(parsed.data.reportAt), cutoff = parseInstant(parsed.data.cutoffAt);
  if (report === null || cutoff === null || cutoff > report) return null;
  const reportAt = formatInstant(report), cutoffAt = formatInstant(cutoff);
  if (parseInstant(reportAt) === null || parseInstant(cutoffAt) === null) return null;
  return { ...parsed.data, reportAt, cutoffAt };
}

function build(scope: Scope, policy: Pick<HistoryPolicy, 'reportAt' | 'cutoffAt' | 'maxRecords'>,
  existing: unknown[], incoming: unknown[] = []) {
  return buildHistoryStorageUpdate({
    schema: HISTORY_STORAGE_INPUT_SCHEMA, scope, source: STORAGE_SOURCE,
    reportAt: policy.reportAt, cutoffAt: policy.cutoffAt, maxRecords: policy.maxRecords, existing, incoming,
  });
}

function parseEnvelope(raw: string, scope: Scope, binding: Envelope['binding']): Envelope | null {
  try {
    const json: unknown = JSON.parse(raw);
    if (JSON.stringify(json) !== raw) return null;
    const parsed = envelope.safeParse(json);
    if (!parsed.success) return null;
    const stored = parsed.data;
    if (!isDeepStrictEqual(stored.scope, scope) || !isDeepStrictEqual(stored.binding, binding)) return null;
    const canonical = build(scope, { ...stored, maxRecords: MAX_STORED_RECORDS }, stored.records);
    if (canonical.status !== 'ok' || !canonical.retention || canonical.changed ||
        canonical.retention.reportAt !== stored.reportAt || canonical.retention.cutoffAt !== stored.cutoffAt ||
        !isDeepStrictEqual(canonical.records, stored.records)) return null;
    return stored;
  } catch {
    return null;
  }
}

function storageFailure(code: unknown): Failure {
  switch (code) {
    case 'account_unavailable': case 'corrupt': case 'limit_exceeded': case 'conflict':
      return failure(code);
    default: return failure('unavailable');
  }
}

type Read = { kind: 'read' };
type Update = { kind: 'update'; incomingJson: string };

function access(principal: McpPrincipal, workspaceId: string, nativeAccountId: string,
  inputPolicy: HistoryPolicy, operation: Read, expectedBinding?: VerifiedThreadsBinding): Promise<ReadResult>;
function access(principal: McpPrincipal, workspaceId: string, nativeAccountId: string,
  inputPolicy: HistoryPolicy, operation: Update, expectedBinding?: VerifiedThreadsBinding): Promise<UpdateResult>;
async function access(
  principal: McpPrincipal, workspaceId: string, nativeAccountId: string,
  inputPolicy: HistoryPolicy, operation: Read | Update, expectedBinding?: VerifiedThreadsBinding,
): Promise<ReadResult | UpdateResult> {
  if (process.env.OHV_MCP_HISTORY_REDIS_ENABLED !== '1') return failure('disabled');
  try {
    const owner = mcpId.safeParse(principal?.userId);
    const parsedScope = scopeSchema.safeParse({ workspaceId, platform: 'threads', accountRef: nativeAccountId });
    const policy = normalizePolicy(inputPolicy);
    if (!owner.success || !parsedScope.success || !policy) return failure('invalid_input');

    const updating = operation.kind === 'update';
    let incoming: unknown[] = [];
    if (updating) {
      const { incomingJson } = operation;
      if (typeof incomingJson !== 'string') return failure('invalid_input');
      if (Buffer.byteLength(incomingJson) > policy.maxBytes) return failure('limit_exceeded');
      let parsed: unknown;
      try { parsed = JSON.parse(incomingJson); } catch { return failure('invalid_input'); }
      if (!Array.isArray(parsed) || parsed.length > MAX_INCOMING_PAGE) return failure('invalid_input');
      incoming = parsed;
    }

    const scope = parsedScope.data;
    const actor = { userId: owner.data };
    const expected = expectedBinding === undefined ? undefined : verifiedThreadsBinding.strict().parse(expectedBinding);
    const signal = AbortSignal.timeout(TIMEOUT_MS);
    const binding = await resolveProviderBinding(actor, workspaceId, nativeAccountId, signal);
    if (!binding || binding.platformUserId !== nativeAccountId || (expected && !isDeepStrictEqual(binding, expected))) return failure('account_unavailable');
    const check = activeBindingCheck(actor, workspaceId, binding);
    const keys = [...check.keys, `ohv:mcp:history:zernio:1:${workspaceId}:${nativeAccountId}`];

    const run = async (script: string, ...args: string[]): Promise<unknown> => {
      signal.throwIfAborted();
      const result = await cmdRaw(['EVAL', script, keys.length, ...keys, ...check.args, policy.maxBytes, ...args], signal);
      signal.throwIfAborted();
      return result;
    };

    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const observed = await run(readLua);
      if (!Array.isArray(observed)) return failure('unavailable');

      let stored: Envelope | null = null, raw = '';
      if (observed[0] === 'present') {
        if (typeof observed[1] !== 'string') return failure('unavailable');
        raw = observed[1];
        if (Buffer.byteLength(raw) > policy.maxBytes) return failure('limit_exceeded');
        stored = parseEnvelope(raw, scope, binding);
        if (!stored) return failure('corrupt');
        if (policy.reportAt < stored.reportAt || policy.cutoffAt < stored.cutoffAt) return failure('policy_regression');
      } else if (observed[0] !== 'empty') {
        return storageFailure(observed[0]);
      }

      const next = build(scope, policy, stored?.records ?? [], incoming);
      if (next.status !== 'ok' || !next.records) {
        return failure(next.reasons.some(reason => reason.code === 'record_limit_exceeded') ? 'limit_exceeded' : 'invalid_input');
      }

      let revision = stored?.revision ?? null;
      let replacement = '';
      if (updating && (!stored || next.changed || stored.reportAt !== policy.reportAt || stored.cutoffAt !== policy.cutoffAt)) {
        revision = randomUUID();
        replacement = JSON.stringify({
          schema: SCHEMA, scope, source: STORAGE_SOURCE, binding, revision,
          reportAt: policy.reportAt, cutoffAt: policy.cutoffAt, records: next.records,
        } satisfies Envelope);
        if (Buffer.byteLength(replacement) > policy.maxBytes) return failure('limit_exceeded');
      }

      const compared = await run(compareLua, raw, replacement);
      if (compared === 'ok') {
        return updating ? { ...success(revision), changed: replacement !== '' } :
          { ...success(revision), records: next.records };
      }
      if (compared !== 'conflict' || !updating) return storageFailure(compared);
    }
    return failure('conflict');
  } catch {
    return failure('unavailable');
  }
}

export function readThreadsHistory(
  principal: McpPrincipal, workspaceId: string, nativeAccountId: string, policy: HistoryPolicy, expectedBinding?: VerifiedThreadsBinding,
): Promise<ReadResult> {
  return access(principal, workspaceId, nativeAccountId, policy, { kind: 'read' }, expectedBinding);
}

// The caller supplies one bounded JSON array of provider-mapped observations.
// Capturing plain JSON before the first await keeps all CAS retries identical.
export function updateThreadsHistory(
  principal: McpPrincipal, workspaceId: string, nativeAccountId: string, policy: HistoryPolicy, incomingJson: string, expectedBinding?: VerifiedThreadsBinding,
): Promise<UpdateResult> {
  return access(principal, workspaceId, nativeAccountId, policy, { kind: 'update', incomingJson }, expectedBinding);
}
