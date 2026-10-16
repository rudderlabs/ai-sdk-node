// An MCP server tracked with wrapMcpServer, over stdio (`npm start`) or Streamable HTTP
// (`npm run start:http`). Over stdio, stdout carries the protocol: log to stderr only.
import { createServer } from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import Analytics from '@rudderstack/rudder-sdk-node';
import { wrapMcpServer, type McpAuthInfo } from '@rudderstack/ai/mcp';
import { z } from 'zod';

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

/** Demo token check standing in for your OAuth middleware: one token, one user and workspace. */
function verifyToken(header: string | undefined): McpAuthInfo | undefined {
  const token = header?.replace(/^Bearer /, '');
  if (!token || token !== process.env.MCP_DEMO_TOKEN) return undefined;
  return {
    token,
    clientId: 'mcpc_demo_client',
    scopes: ['workspace:read', 'audiences:write'],
    extra: { sub: 'oauth|8812', workspaceId: 'workspace_acme' },
  };
}

function buildServer(): McpServer {
  const server = new McpServer({ name: 'workspace-mcp', version: '1.4.0' });
  server.registerTool(
    'list_destinations',
    {
      description: 'Lists the destinations of a workspace, one page at a time.',
      inputSchema: { workspace_id: z.string(), page_size: z.number().int().optional() },
    },
    async ({ page_size = 2 }) => ({
      content: [{ type: 'text', text: `${page_size} destinations` }],
      structuredContent: {
        destinations: ['warehouse', 'crm'].slice(0, page_size),
        nextCursor: 'p2',
      },
    }),
  );
  server.registerTool(
    'create_audience',
    {
      description: 'Creates an audience.',
      inputSchema: { name: z.string(), type: z.enum(['computed', 'static']) },
    },
    async ({ type }) => ({
      content: [{ type: 'text', text: JSON.stringify({ id: 'aud_1', type }) }],
    }),
  );
  wrapMcpServer(server, {
    analytics,
    // The OAuth subject is the user, the workspace claim the account. Over stdio there is no
    // OAuth: the local user runs the server.
    identify: (auth) =>
      auth
        ? { userId: auth.extra?.sub as string, accountId: auth.extra?.workspaceId as string }
        : { userId: process.env.MCP_LOCAL_USER_ID },
    eventRules: {
      tools: {
        create_audience: {
          event: 'audience_created',
          properties: (args: { type: string }) => ({ audience_type: args.type }),
        },
      },
    },
    requestContext: { intents: ['debug_delivery', 'build_audience'] },
    capabilityRequests: { capabilities: ['bulk_export', 'edit_permissions'] },
  });
  return server;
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
      const auth = verifyToken(req.headers.authorization);
      if (!auth) {
        res.writeHead(401).end();
        return;
      }
      (req as typeof req & { auth?: McpAuthInfo }).auth = auth;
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
  const port = Number(process.env.PORT ?? 3005);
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
