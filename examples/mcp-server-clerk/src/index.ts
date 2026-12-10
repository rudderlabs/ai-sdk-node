// A Clerk OAuth-protected MCP server over Streamable HTTP.
import { createClerkClient } from '@clerk/backend';
import { decodeJwt } from '@clerk/backend/jwt';
import { verifyClerkToken } from '@clerk/mcp-tools/server';
import {
  authServerMetadataHandlerClerk,
  protectedResourceHandlerClerk,
  streamableHttpHandler,
} from '@clerk/mcp-tools/express';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import Analytics from '@rudderstack/rudder-sdk-node';
import { wrapMcpServer, type McpAuthInfo } from '@rudderstack/ai/mcp';
import express from 'express';
import { rateLimit } from 'express-rate-limit';
import { z } from 'zod';

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    console.error(`Missing ${name}. Copy .env.example to .env and fill it in.`);
    process.exit(1);
  }
  return value;
}

const MCP_RESOURCE_URL = process.env.MCP_RESOURCE_URL ?? 'http://localhost:3006/mcp';
const RESOURCE_METADATA_URL = new URL('/.well-known/oauth-protected-resource/mcp', MCP_RESOURCE_URL)
  .href;
const clerkClient = createClerkClient({
  secretKey: requireEnv('CLERK_SECRET_KEY'),
  publishableKey: requireEnv('CLERK_PUBLISHABLE_KEY'),
  ...(process.env.CLERK_API_URL ? { apiUrl: process.env.CLERK_API_URL } : {}),
});
const analytics = new Analytics(requireEnv('RUDDERSTACK_WRITE_KEY'), {
  dataPlaneUrl: requireEnv('RUDDERSTACK_DATA_PLANE_URL'),
});

async function verifyMcpToken(request: Request): Promise<McpAuthInfo | undefined> {
  try {
    const requestState = await clerkClient.authenticateRequest(request, {
      acceptsToken: 'oauth_token',
      audience: MCP_RESOURCE_URL,
    });
    if (!requestState.isAuthenticated) return undefined;
    const auth = verifyClerkToken(requestState.toAuth(), requestState.token);
    if (!auth) return undefined;
    // Decode only after signature, expiry and audience verification. Clerk's helper omits org_id.
    const { org_id: orgId } = decodeJwt(auth.token).payload;
    return {
      ...auth,
      extra: { ...auth.extra, orgId: typeof orgId === 'string' ? orgId : undefined },
    };
  } catch {
    return undefined;
  }
}

function buildServer(): McpServer {
  const server = new McpServer({ name: 'workspace-mcp-clerk', version: '1.0.0' });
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
  return wrapMcpServer(server, {
    analytics,
    identify: (auth) => ({
      userId: auth?.extra?.userId as string,
      accountId: auth?.extra?.orgId as string,
    }),
    eventRules: {
      tools: {
        create_audience: {
          event: 'audience_created',
          properties: (args: { type: string }) => ({ audience_type: args.type }),
        },
      },
    },
    requestContext: { intents: ['debug_delivery', 'build_audience'] },
    feedbackRequests: { capabilities: ['bulk_export', 'edit_permissions'] },
  });
}

const app = express();
app.use(express.json());
// Token verification runs on every request, authenticated or not, so cap requests per client IP.
app.post('/mcp', rateLimit({ windowMs: 60_000, limit: 100 }), async (req, res) => {
  const auth = await verifyMcpToken(
    new Request(MCP_RESOURCE_URL, {
      headers: { authorization: req.get('authorization') ?? '' },
    }),
  );
  if (!auth) {
    res
      .status(401)
      .set('WWW-Authenticate', `Bearer resource_metadata="${RESOURCE_METADATA_URL}"`)
      .json({ error: 'invalid_token' });
    return;
  }
  Object.assign(req, { auth });
  await streamableHttpHandler(buildServer)(req, res);
});
app.all('/mcp', (_, res) => {
  res.status(405).set('Allow', 'POST').json({ error: 'method_not_allowed' });
});
app.get(
  '/.well-known/oauth-protected-resource/mcp',
  protectedResourceHandlerClerk({
    resource: MCP_RESOURCE_URL,
    scopes_supported: ['profile', 'email', 'user:org:read'],
  }),
);
app.get('/.well-known/oauth-authorization-server', authServerMetadataHandlerClerk);
const http = app.listen(Number(process.env.PORT ?? 3006), (err) => {
  if (err) throw err;
  const { port } = http.address() as { port: number };
  console.error(`MCP server listening on http://localhost:${port}/mcp`);
});

async function shutdown(): Promise<void> {
  http.close();
  await analytics.flush().catch((err: unknown) => {
    console.error(`RudderStack flush failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });
  process.exit();
}
process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());
