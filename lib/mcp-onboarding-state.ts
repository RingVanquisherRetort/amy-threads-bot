import { z } from 'zod';
import { mcpId, threadsAccountId, zernioId } from './mcp-auth';

export const intentToken = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
export const intentDigest = z.string().regex(/^[a-f0-9]{64}$/);
export const intentKey = (digest: string) => 'ohv:mcp:connect:intent:' + intentDigest.parse(digest);
export const profileIntentKey = (profileId: string) => 'ohv:mcp:connect:profile:' + zernioId.parse(profileId);
export const INTENT_TTL_SECONDS = 600;
const base = z.object({ ownerId: mcpId, workspaceId: mcpId, profileId: zernioId });
const verifying = base.extend({ accountId: zernioId });
const preview = verifying.extend({
  platformUserId: threadsAccountId, username: z.string().regex(/^[a-zA-Z0-9._]{1,64}$/),
  confirmationHash: intentDigest,
});
export const intentState = z.discriminatedUnion('phase', [
  base.extend({ phase: z.literal('issued') }).strict(),
  verifying.extend({ phase: z.literal('verifying') }).strict(),
  preview.extend({ phase: z.literal('preview') }).strict(),
  preview.extend({ phase: z.literal('confirming') }).strict(),
]);
export type IntentState = z.infer<typeof intentState>;
export type IntentProof = Readonly<{ digest: string; state: IntentState }>;

// Parse before serializing so field order is deterministic for Redis CAS.
export const intentRecord = (state: IntentState) => JSON.stringify(intentState.parse(state));
