import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { get, setnx, setWithTtl } from './redis';

const id = z.string().uuid();
export const threadsAccountId = z.string().regex(/^[1-9][0-9]{0,31}$/);

const workspace = z.object({ ownerId: id }).strict();
const binding = workspace.extend({ workspaceId: id, accountId: threadsAccountId });
const session = z.object({ userId: id, expiresAt: z.number().int().positive() }).strict();
const sessionLifetimeSeconds = 15 * 60;

export type McpPrincipal = Readonly<{ userId: string }>;

const workspaceKey = (workspaceId: string) => `ohv:mcp:workspace:${workspaceId}`;
const bindingKey = (accountId: string) => `ohv:mcp:threads:${accountId}`;
const sessionKey = (token: string) =>
  `ohv:mcp:session:${createHash('sha256').update(token).digest('hex')}`;

// Call only from trusted server code after verifying the user's identity.
// The MCP route never issues a session or accepts a caller-supplied user ID.
export async function issueMcpSession(verifiedUserId: string): Promise<string> {
  const userId = id.parse(verifiedUserId);
  const token = randomBytes(32).toString('base64url');
  await setWithTtl(sessionKey(token), {
    userId, expiresAt: Date.now() + sessionLifetimeSeconds * 1000,
  }, sessionLifetimeSeconds);
  return token;
}

export async function authenticateMcp(request: Request): Promise<McpPrincipal | null> {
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
  if (!id.safeParse(workspaceId).success) return false;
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
  const record = binding.parse({ ownerId: principal.userId, workspaceId, accountId: verifiedAccountId });
  if (!await ownsWorkspace(principal, workspaceId)) return false;

  // A single atomic key per Threads account prevents concurrent claims.
  if (await setnx(bindingKey(record.accountId), record)) return true;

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

  const stored = binding.safeParse(await get<unknown>(bindingKey(accountId)));
  if (!stored.success || stored.data.workspaceId !== workspaceId ||
      stored.data.ownerId !== principal.userId || stored.data.accountId !== accountId) {
    return null;
  }

  return { accountId };
}
