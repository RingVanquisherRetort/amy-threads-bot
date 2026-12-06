import { handleAccountMcp } from '../../../lib/mcp-accounts';
import { oauthEnabled } from '../../../lib/mcp-oauth';
import { handleDemoMcp } from '../../../lib/mcp-demo';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

async function handle(request: Request) {
  if (oauthEnabled() || process.env.OHV_MCP_AUTH_ENABLED === '1') return handleAccountMcp(request);
  return handleDemoMcp(request, process.env.OHV_MCP_DEMO_ENABLED === '1');
}

export { handle as POST, handle as GET, handle as DELETE };
