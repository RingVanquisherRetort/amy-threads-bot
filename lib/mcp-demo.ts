import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { z } from 'zod';

const STATUS = {
  product: 'Охватыч',
  status: 'connected',
  mode: 'demo',
  threadsConnected: false,
  liveData: false,
  publishingEnabled: false,
} as const;

function createDemoServer() {
  const server = new McpServer({ name: 'ohvatych', version: '0.1.0' });
  server.registerTool('ohvatych_connection_test', {
    title: 'Проверка подключения Охватыча',
    description: 'Проверяет только соединение с демонстрационным сервером Охватыча. Не читает аккаунты Threads, не возвращает реальные метрики и не публикует ничего.',
    inputSchema: z.object({}).strict(),
    outputSchema: {
      product: z.literal('Охватыч'),
      status: z.literal('connected'),
      mode: z.literal('demo'),
      threadsConnected: z.literal(false),
      liveData: z.literal(false),
      publishingEnabled: z.literal(false),
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  }, async () => ({
    content: [{ type: 'text', text: 'Охватыч: MCP-соединение работает. Деморежим; Threads не подключён, публикации отключены.' }],
    structuredContent: { ...STATUS },
  }));
  return server;
}

// No account data, provider calls, writes or background work. This is intentionally
// a stateless and unauthenticated *demo* only; real tools must use authenticated tenancy.
export async function handleDemoMcp(request: Request, enabled: boolean): Promise<Response> {
  if (!enabled) return new Response('Not found', { status: 404, headers: { 'Cache-Control': 'no-store' } });

  // Reject browser requests from unrelated origins. Server-to-server MCP requests
  // generally omit Origin. This gate is not an authentication mechanism.
  const origin = request.headers.get('origin');
  if (origin && origin !== 'https://chatgpt.com' && origin !== 'https://chat.openai.com' && origin !== new URL(request.url).origin) {
    return new Response('Forbidden origin', { status: 403, headers: { 'Cache-Control': 'no-store' } });
  }
  // Stateless demo has no standalone event stream or session to delete.
  if (request.method !== 'POST') {
    return new Response(null, { status: 405, headers: { Allow: 'POST', 'Cache-Control': 'no-store' } });
  }

  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
    maxRequestBodySize: 16_384,
  });
  const server = createDemoServer();
  try {
    await server.connect(transport);
    const response = await transport.handleRequest(request);
    response.headers.set('Cache-Control', 'no-store');
    return response;
  } finally {
    await server.close();
  }
}
