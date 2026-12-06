import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { get, setnx, setWithTtl } from './redis';
import { oauthEnabled, oauthConfig, verifyOAuth } from './mcp-oauth';

export const mcpId = z.string().uuid();
export const threadsAccountId = z.string().regex(/^[1-9][0-9]{0,31}$/);

const workspace = z.object({ ownerId: mcpId }).strict();
export const nativeThreadsBinding = workspace.extend({ workspaceId: mcpId, accountId: threadsAccountId });
export const zernioId = z.string().regex(/^[a-f0-9]{24}$/);
export const providerThreadsBinding = nativeThreadsBinding.extend({
  profileId: zernioId, providerAccountId: zernioId, state: z.enum(['active', 'revoked']),
});
const ownedThreadsBinding = z.union([
  nativeThreadsBinding, providerThreadsBinding.refine(record => record.state === 'active'),
]);
const session = z.object({ userId: mcpId, expiresAt: z.number().int().positive() }).strict();
const sessionLifetimeSeconds = 15 * 60;

export type McpPrincipal = Readonly<{ userId: string }>;

export const workspaceKey = (workspaceId: string) => `ohv:mcp:workspace:${workspaceId}`;
export const threadsBindingKey = (accountId: string) => `ohv:mcp:threads:${accountId}`;
const sessionKey = (token: string) =>
  `ohv:mcp:session:${createHash('sha256').update(token).digest('hex')}`;

// Call only from trusted server code after verifying the user's identity.
// The MCP route never issues a session or accepts a caller-supplied user ID.
export async function issueMcpSession(verifiedUserId: string): Promise<string> {
  const userId = mcpId.parse(verifiedUserId);
  const token = randomBytes(32).toString('base64url');
  await setWithTtl(sessionKey(token), {
    userId, expiresAt: Date.now() + sessionLifetimeSeconds * 1000,
  }, sessionLifetimeSeconds);
  return token;
}

export async function authenticateMcp(request: Request): Promise<McpPrincipal | null> {
  if (oauthEnabled()) {
    const config = oauthConfig();
    if (!config) throw new Error('Authentication unavailable');
    const result = await verifyOAuth(request, config);
    if (result.kind === 'unavailable') throw new Error('Authentication unavailable');
    return result.kind === 'authenticated' ? { userId: result.userId } : null;
  }
  const authorization = request.headers.get('authorization') ?? '';
  const token = /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(authorization)?.[1];
  if (!token) return null;

  const stored = session.safeParse(await get<unknown>(sessionKey(token)));
  if (!stored.success || stored.data.expiresAt <= Date.now()) return null;

  return { userId: stored.data.userId };
}

// Provision an owner-only workspace from a server-authenticated principal.
export async function createWorkspace(principal: McpPrincipal): Promise<string> {
  const record = workspace.parse({ ownerId: principal.userId });
  const workspaceId = randomUUID();
  if (!await setnx(workspaceKey(workspaceId), record)) {
    throw new Error('Workspace could not be created');
  }
  return workspaceId;
}

async function ownsWorkspace(principal: McpPrincipal, workspaceId: string): Promise<boolean> {
  if (!mcpId.safeParse(workspaceId).success) return false;
  const stored = workspace.safeParse(await get<unknown>(workspaceKey(workspaceId)));
  return stored.success && stored.data.ownerId === principal.userId;
}

// verifiedAccountId must come from the provider's verified account identity.
// There is no MCP tool or HTTP route for linking an account in this stage.
export async function bindVerifiedThreadsAccount(
  principal: McpPrincipal,
  workspaceId: string,
  verifiedAccountId: string,
): Promise<boolean> {
  const record = nativeThreadsBinding.parse({ ownerId: principal.userId, workspaceId, accountId: verifiedAccountId });
  if (!await ownsWorkspace(principal, workspaceId)) return false;

  // A single atomic key per Threads account prevents concurrent claims.
  if (await setnx(threadsBindingKey(record.accountId), record)) return true;

  // A retry by the same owner in the same workspace is idempotent.
  return (await getOwnedThreadsAccount(principal, workspaceId, record.accountId)) !== null;
}

export async function getOwnedThreadsAccount(
  principal: McpPrincipal,
  workspaceId: string,
  accountId: string,
): Promise<{ accountId: string } | null> {
  if (!threadsAccountId.safeParse(accountId).success || !await ownsWorkspace(principal, workspaceId)) {
    return null;
  }

  const stored = ownedThreadsBinding.safeParse(await get<unknown>(threadsBindingKey(accountId)));
  if (!stored.success || stored.data.workspaceId !== workspaceId ||
      stored.data.ownerId !== principal.userId || stored.data.accountId !== accountId) {
    return null;
  }

  return { accountId };
}
