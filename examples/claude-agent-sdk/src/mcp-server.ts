import { createServer } from 'node:http';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';

function orderServer(): McpServer {
  const server = new McpServer({ name: 'orders-example', version: '1.0.0' });
  server.registerTool(
    'lookup_order',
    {
      description: 'Look up the status of an order by its number',
      inputSchema: { orderId: z.string() },
    },
    async ({ orderId }) => ({
      content: [
        { type: 'text', text: JSON.stringify({ orderId, status: 'shipped', eta: 'in 2 days' }) },
      ],
    }),
  );
  return server;
}

async function serveStdio(): Promise<void> {
  await orderServer().connect(new StdioServerTransport());
}

async function serveHttp(): Promise<void> {
  const port = Number(process.env.MCP_HTTP_PORT ?? 0);
  const http = createServer((request, response) => {
    void (async () => {
      if (request.url !== '/mcp') {
        response.writeHead(404).end();
        return;
      }
      const server = orderServer();
      const transport = new StreamableHTTPServerTransport();
      response.on('close', () => void server.close());
      try {
        // MCP SDK 1.32.1's Transport declarations conflict under exactOptionalPropertyTypes.
        await server.connect(transport as Transport);
        await transport.handleRequest(request, response);
      } catch (error) {
        console.error(error);
        if (!response.headersSent) response.writeHead(500).end();
      }
    })();
  });
  await new Promise<void>((resolve, reject) => {
    http.once('error', reject);
    http.listen(port, '127.0.0.1', () => resolve());
  });
  const address = http.address();
  if (!address || typeof address === 'string')
    throw new Error('MCP HTTP server has no TCP address');
  console.log(`MCP_HTTP_URL=http://127.0.0.1:${address.port}/mcp`);
  const close = () => http.close(() => process.exit(0));
  process.once('SIGTERM', close);
  process.once('SIGINT', close);
}

const transport = process.argv[2];
if (transport === 'stdio') await serveStdio();
else if (transport === 'http') await serveHttp();
else throw new Error('Usage: node src/mcp-server.ts stdio|http');
