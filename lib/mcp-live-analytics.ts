// Disabled by default. Offline configuration readiness is not live approval.
// The only public integration is an OAuth-only read tool behind an explicit flag.
import { authenticateMcp } from './mcp-auth';
import { readOwnedThreadsAnalytics, type OwnedAnalyticsResult } from './mcp-analytics';
import { resolveProviderBinding } from './mcp-bindings';
import { createReserveRequest } from './mcp-budget';
import { checkPilotConfiguration } from './mcp-pilot-preflight';
import { createZernioThreadsProvider } from './providers/zernio-threads';

export function pilotAnalyticsEnabled(env: Readonly<NodeJS.ProcessEnv> = process.env): boolean {
  return env.OHV_MCP_ANALYTICS_ENABLED === '1' && env.OHV_MCP_OAUTH_ENABLED === '1' &&
    checkPilotConfiguration(env).configurationReady;
}

export async function readPilotAnalytics(request: Request, args: unknown): Promise<OwnedAnalyticsResult> {
  if (!pilotAnalyticsEnabled()) return { ok: false, code: 'unauthorized' };
  const result = await readOwnedThreadsAnalytics(request, args, {
    resolveProviderBinding,
    createProvider: (principal, workspaceId, binding) => {
      const reserve = createReserveRequest(principal, workspaceId, { kind: 'bound', binding });
      return createZernioThreadsProvider({
        enabled: pilotAnalyticsEnabled(),
        apiKey: process.env.ZERNIO_API_KEY ?? '',
        reserveRequest: async operation => {
          // Recheck identity, flags, and Redis-owned binding/quota before EACH GET.
          if (!pilotAnalyticsEnabled()) return false;
          const current = await authenticateMcp(request);
          if (!current || current.userId !== principal.userId || !pilotAnalyticsEnabled()) return false;
          return reserve(operation);
        },
      });
    },
  });
  return pilotAnalyticsEnabled() ? result : { ok: false, code: 'unauthorized' };
}
