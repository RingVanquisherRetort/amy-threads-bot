import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';

export function mcpResponse(body: string | null, status: number, headers?: Record<string, string>) {
  return new Response(body, { status, headers: { ...headers, 'Cache-Control': 'no-store' } });
}

export function rejectMcpRequest(request: Request): Response | null {
  // Origin limits browser access; server-to-server clients may omit it.
  const origin = request.headers.get('origin');
  if (origin && origin !== 'https://chatgpt.com' && origin !== 'https://chat.openai.com' && origin !== new URL(request.url).origin) {
    return mcpResponse('Forbidden origin', 403);
  }
  if (request.method !== 'POST') {
    return mcpResponse(null, 405, { Allow: 'POST' });
  }
  return null;
}

export async function serveMcp(request: Request, server: McpServer): Promise<Response> {
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
    maxRequestBodySize: 16_384,
  });
  try {
    await server.connect(transport);
    const response = await transport.handleRequest(request);
    response.headers.set('Cache-Control', 'no-store');
    return response;
  } finally {
    await server.close();
  }
}
