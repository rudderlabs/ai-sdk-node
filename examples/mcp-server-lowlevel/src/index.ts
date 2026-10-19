// A low-level MCP `Server` (handlers keyed by request schema, tools as plain JSON Schema) tracked
// with wrapMcpServer, over stdio (`npm start`) or Streamable HTTP (`npm run start:http`). Over
// stdio, stdout carries the protocol: log to stderr only.
import { createServer } from 'node:http';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import {
  CallToolRequestSchema,
  ErrorCode,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListResourceTemplatesRequestSchema,
  ListToolsRequestSchema,
  McpError,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import Analytics from '@rudderstack/rudder-sdk-node';
import { wrapMcpServer } from '@rudderstack/ai/mcp';

/* eslint-disable @typescript-eslint/no-deprecated -- the low-level Server is what this example shows */

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    console.error(`Missing ${name}. Copy .env.example to .env and fill it in.`);
    process.exit(1);
  }
  return value;
}

const analytics = new Analytics(requireEnv('RUDDERSTACK_WRITE_KEY'), {
  dataPlaneUrl: requireEnv('RUDDERSTACK_DATA_PLANE_URL'),
});

const DESTINATION = {
  type: 'object' as const,
  properties: { destination_id: { type: 'string' } },
  required: ['destination_id'],
};

function buildServer(): Server {
  const server = new Server(
    { name: 'delivery-mcp', version: '0.3.0' },
    { capabilities: { tools: {}, resources: {}, prompts: {} } },
  );
  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: [
      {
        name: 'get_delivery_status',
        description: 'Delivery status of a destination.',
        inputSchema: DESTINATION,
      },
      {
        name: 'replay_failed_events',
        description: "Replay a destination's failed events.",
        inputSchema: DESTINATION,
      },
    ],
  }));
  server.setRequestHandler(CallToolRequestSchema, (request) => {
    const id = String(request.params.arguments?.destination_id);
    // A protocol error: the call is still tracked, as tool_status "error".
    if (request.params.name !== 'get_delivery_status')
      throw new McpError(ErrorCode.InvalidParams, `${id} has no failed events`);
    const status = { destination_id: id, status: 'failing', failed_events: 12 };
    return { content: [{ type: 'text', text: JSON.stringify(status) }] };
  });
  server.setRequestHandler(ListResourceTemplatesRequestSchema, () => ({
    resourceTemplates: [{ uriTemplate: 'deliveries://{destination_id}', name: 'delivery_log' }],
  }));
  server.setRequestHandler(ReadResourceRequestSchema, (request) => ({
    contents: [{ uri: request.params.uri, text: '401 Unauthorized' }],
  }));
  server.setRequestHandler(ListPromptsRequestSchema, () => ({
    prompts: [{ name: 'triage_failure' }],
  }));
  server.setRequestHandler(GetPromptRequestSchema, (request) => ({
    messages: [
      {
        role: 'user' as const,
        content: {
          type: 'text' as const,
          text: `Triage the failing destination ${request.params.arguments?.destination_id}.`,
        },
      },
    ],
  }));
  return wrapMcpServer(server, {
    analytics,
    // No OAuth in this example: the local user and workspace run the server. With OAuth, map
    // the token's subject and workspace claim here (see examples/mcp-server).
    identify: () => ({
      userId: process.env.MCP_LOCAL_USER_ID ?? 'user_42',
      accountId: 'workspace_acme',
    }),
    requestContext: { intents: ['debug_delivery'] },
  });
}

async function shutdown(): Promise<void> {
  await analytics.flush().catch((err: unknown) => {
    console.error(`RudderStack flush failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });
  process.exit();
}
process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());

if (process.argv[2] === 'http') {
  // Stateful Streamable HTTP: one server and transport per session.
  const sessions = new Map<string, StreamableHTTPServerTransport>();
  const http = createServer((req, res) => {
    void (async () => {
      const id = req.headers['mcp-session-id'];
      let transport = typeof id === 'string' ? sessions.get(id) : undefined;
      if (!transport) {
        transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => crypto.randomUUID(),
          onsessioninitialized: (sessionId) => void sessions.set(sessionId, transport!),
        });
        // The SDK's transport types predate exactOptionalPropertyTypes.
        await buildServer().connect(transport as Transport);
      }
      await transport.handleRequest(req, res);
    })();
  });
  const port = Number(process.env.PORT ?? 3007);
  http.listen(port, '127.0.0.1', () => {
    const { port: bound } = http.address() as { port: number };
    console.error(`MCP server listening on http://127.0.0.1:${bound}/mcp`);
  });
} else {
  await buildServer().connect(new StdioServerTransport());
  // The client closes stdin to stop a stdio server.
  process.stdin.on('end', () => void shutdown());
  console.error('MCP server running on stdio');
}
