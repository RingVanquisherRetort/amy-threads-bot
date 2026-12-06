import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { authenticateMcp, getOwnedThreadsAccount, threadsAccountId, type McpPrincipal } from './mcp-auth';
import { mcpResponse, rejectMcpRequest, serveMcp } from './mcp-http';

function createAccountServer(principal: McpPrincipal) {
  const server = new McpServer({ name: 'ohvatych', version: '0.1.0' });
  server.registerTool('ohvatych_get_threads_account', {
    title: 'Проверка привязки аккаунта Threads',
    description: 'Возвращает идентификатор аккаунта, привязанного к вашему рабочему пространству.',
    inputSchema: z.object({ workspaceId: z.string().uuid(), accountId: threadsAccountId }).strict(),
    outputSchema: { accountId: threadsAccountId },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  }, async ({ workspaceId, accountId }) => {
    try {
      const account = await getOwnedThreadsAccount(principal, workspaceId, accountId);
      if (account) {
        return {
          content: [{ type: 'text', text: 'Привязка аккаунта подтверждена.' }],
          structuredContent: account,
        };
      }
    } catch {
      return {
        isError: true,
        content: [{ type: 'text', text: 'Проверка привязки временно недоступна.' }],
      };
    }
    return {
      isError: true,
      content: [{ type: 'text', text: 'Аккаунт недоступен.' }],
    };
  });
  return server;
}

export async function handleAccountMcp(request: Request): Promise<Response> {
  const rejected = rejectMcpRequest(request);
  if (rejected) return rejected;

  let principal: McpPrincipal | null;
  try {
    principal = await authenticateMcp(request);
  } catch {
    return mcpResponse('Authentication unavailable', 503);
  }
  if (!principal) return mcpResponse('Unauthorized', 401, { 'WWW-Authenticate': 'Bearer' });

  return serveMcp(request, createAccountServer(principal));
}
