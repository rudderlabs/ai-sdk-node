// An MCP server on @modelcontextprotocol/server 2.x tracked with wrapMcpServer, serving protocol
// revisions 2025-06-18 and 2026-07-28 over stdio (`npm start`) or stateless Streamable HTTP
// (`npm run start:http`). Over stdio, stdout carries the protocol: log to stderr only.
import { createServer } from 'node:http';
import {
  McpServer,
  createMcpHandler,
  inputRequired,
  type AuthInfo,
} from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import Analytics from '@rudderstack/rudder-sdk-node';
import { wrapMcpServer } from '@rudderstack/ai/mcp';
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
function verifyToken(header: string | null): AuthInfo | undefined {
  const token = header?.replace(/^Bearer /, '');
  if (!token || token !== process.env.MCP_DEMO_TOKEN) return undefined;
  return {
    token,
    clientId: 'mcpc_demo_client',
    scopes: ['workspace:read', 'audiences:write'],
    extra: { sub: 'oauth|8812', workspaceId: 'workspace_acme' },
  };
}

/** The 2.x entries build servers from a factory: wrap each one with the same options. */
function buildServer(): McpServer {
  const server = new McpServer({ name: 'workspace-mcp', version: '2.0.0' });
  server.registerTool(
    'list_destinations',
    {
      description: 'Lists the destinations of a workspace, one page at a time.',
      inputSchema: z.object({ workspace_id: z.string(), page_size: z.number().int().optional() }),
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
      inputSchema: z.object({ name: z.string(), type: z.enum(['computed', 'static']) }),
    },
    async ({ type }) => ({
      content: [{ type: 'text', text: JSON.stringify({ id: 'aud_1', type }) }],
    }),
  );
  // Asks the user to confirm. On 2026-07-28 the client answers by retrying with inputResponses;
  // on 2025-06-18 the SDK sends elicitation/create itself.
  server.registerTool(
    'delete_source',
    {
      description: 'Deletes a source after the user confirms.',
      inputSchema: z.object({ source_id: z.string() }),
    },
    async ({ source_id }, ctx) => {
      const answer = ctx.mcpReq.inputResponses?.confirm as { action?: string } | undefined;
      if (!answer)
        return inputRequired({
          inputRequests: {
            confirm: inputRequired.elicit({
              message: `Delete source ${source_id}?`,
              requestedSchema: { type: 'object', properties: { confirm: { type: 'boolean' } } },
            }),
          },
          requestState: `delete:${source_id}`,
        });
      return { content: [{ type: 'text', text: `${source_id}: ${answer.action ?? 'cancel'}` }] };
    },
  );
  return wrapMcpServer(server, {
    analytics,
    // The OAuth subject is the user, the workspace claim the account. serveStdio passes no auth:
    // the local user runs the server.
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
    requestContext: { intents: ['debug_delivery', 'build_audience', 'clean_up'] },
  });
}

if (process.argv[2] === 'http') {
  // Stateless Streamable HTTP: the handler builds a server per request, for both revisions.
  const handler = createMcpHandler(buildServer);
  const http = createServer((req, res) => {
    void (async () => {
      const auth = verifyToken(req.headers.authorization ?? null);
      if (!auth) {
        res.writeHead(401).end();
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      // The client closing the request stream cancels its call (2026-07-28).
      const aborted = new AbortController();
      res.on('close', () => aborted.abort());
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers))
        if (typeof v === 'string') headers.set(k, v);
      const request = new Request(`http://${req.headers.host}${req.url}`, {
        method: req.method!,
        headers,
        signal: aborted.signal,
        ...(chunks.length && { body: Buffer.concat(chunks) }),
      });
      const response = await handler.fetch(request, { authInfo: auth });
      res.writeHead(response.status, Object.fromEntries(response.headers));
      if (response.body) for await (const chunk of response.body) res.write(chunk);
      res.end();
    })().catch(() => res.destroy());
  });
  const shutdown = async () => {
    await handler.close();
    await analytics.flush().catch((err: unknown) => {
      console.error(
        `RudderStack flush failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      process.exitCode = 1;
    });
    process.exit();
  };
  process.on('SIGTERM', () => void shutdown());
  process.on('SIGINT', () => void shutdown());
  const port = Number(process.env.PORT ?? 3006);
  http.listen(port, '127.0.0.1', () => {
    const { port: bound } = http.address() as { port: number };
    console.error(`MCP server listening on http://127.0.0.1:${bound}/mcp`);
  });
} else {
  // One server per connection, pinned to the revision the client opens with.
  const handle = serveStdio(buildServer);
  const shutdown = async () => {
    await handle.close();
    await analytics.flush().catch((err: unknown) => {
      console.error(
        `RudderStack flush failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      process.exitCode = 1;
    });
    process.exit();
  };
  process.on('SIGTERM', () => void shutdown());
  process.on('SIGINT', () => void shutdown());
  // The client closes stdin to stop a stdio server.
  process.stdin.on('end', () => void shutdown());
  console.error('MCP server running on stdio');
}
