import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { mcpResponse, rejectMcpRequest, serveMcp } from './mcp-http';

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
  if (!enabled) return mcpResponse('Not found', 404);
  return rejectMcpRequest(request) ?? serveMcp(request, createDemoServer());
}
