import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { authenticateMcp, getOwnedThreadsAccount, threadsAccountId, type McpPrincipal } from './mcp-auth';
import { oauthEnabled, oauthConfig, oauthChallenge, OAUTH_SCOPE, verifyOAuth } from './mcp-oauth';
import { mcpResponse, rejectMcpRequest, serveMcp } from './mcp-http';
import { ownedAnalyticsInput } from './mcp-analytics';
import { resolveProviderBinding } from './mcp-bindings';
import { pilotAnalyticsEnabled, readPilotAnalytics } from './mcp-live-analytics';

function createAccountServer(principal: McpPrincipal, oauthRequest?: Request) {
  const server = new McpServer({ name: 'ohvatych', version: '0.1.0' });
  server.registerTool('ohvatych_get_threads_account', {
    title: 'Проверка привязки аккаунта Threads',
    description: 'Возвращает идентификатор аккаунта, привязанного к вашему рабочему пространству.',
    inputSchema: z.object({ workspaceId: z.string().uuid(), accountId: threadsAccountId }).strict(),
    outputSchema: { accountId: threadsAccountId },
    ...(oauthRequest ? { _meta: { securitySchemes: [{ type: 'oauth2', scopes: [OAUTH_SCOPE] }] } } : {}),
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  }, async ({ workspaceId, accountId }) => {
    try {
      const account = oauthRequest && pilotAnalyticsEnabled()
        ? await resolveProviderBinding(principal, workspaceId, accountId).then(binding => binding ? { accountId } : null)
        : await getOwnedThreadsAccount(principal, workspaceId, accountId);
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
  if (oauthRequest && pilotAnalyticsEnabled()) {
    server.registerTool('ohvatych_get_threads_analytics', {
      title: 'Статистика публикаций Threads',
      description: 'Читает накопленные метрики собственных публикаций за даты UTC (до 30 дней, до 25 постов). Не сравнивает недели, не публикует и не изменяет данные. Полнота и время обновления могут быть неизвестны.',
      inputSchema: ownedAnalyticsInput,
      _meta: { securitySchemes: [{ type: 'oauth2', scopes: [OAUTH_SCOPE] }] },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    }, async args => {
      const result = await readPilotAnalytics(oauthRequest, args);
      if (!result.ok) return {
        isError: true, content: [{ type: 'text', text: 'Аналитика недоступна: ' + result.code }],
      };
      return {
        content: [{ type: 'text', text: 'Получен ограниченный отчёт по накопленным метрикам. Учитывайте ограничения и число публикаций без измерения.' }],
        structuredContent: result,
      };
    });
  }
  return server;
}

export async function handleAccountMcp(request: Request): Promise<Response> {
  const rejected = rejectMcpRequest(request);
  if (rejected) return rejected;

  if (oauthEnabled()) {
    const config = oauthConfig();
    if (!config) return mcpResponse('Authentication unavailable', 503);
    const result = await verifyOAuth(request, config);
    if (result.kind === 'unavailable') return mcpResponse('Authentication unavailable', 503);
    if (result.kind !== 'authenticated') {
      return mcpResponse(result.kind === 'insufficient_scope' ? 'Insufficient scope' : 'Unauthorized',
        result.kind === 'insufficient_scope' ? 403 : 401,
        { 'WWW-Authenticate': oauthChallenge(config, result.kind) });
    }
    return serveMcp(request, createAccountServer({ userId: result.userId }, request));
  }
  let principal: McpPrincipal | null;
  try {
    principal = await authenticateMcp(request);
  } catch {
    return mcpResponse('Authentication unavailable', 503);
  }
  if (!principal) return mcpResponse('Unauthorized', 401, { 'WWW-Authenticate': 'Bearer' });

  return serveMcp(request, createAccountServer(principal));
}
