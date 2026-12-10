import { generateKeyPairSync, sign } from 'node:crypto';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {
  assertEventsConform,
  runExample,
  startMockDataPlane,
  type MockDataPlane,
} from '@internal/testkit';
import { afterAll, beforeAll, expect, it } from 'vitest';
import packageJson from '../../../package.json' with { type: 'json' };

const cwd = fileURLToPath(new URL('..', import.meta.url));
const resource = 'http://localhost:3006/mcp';
const userId = 'user_test_clerk';
const orgId = 'org_test_clerk';
const clientId = 'client_test_clerk';
const scopes = ['profile', 'email', 'user:org:read'];
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'test-key', alg: 'RS256', use: 'sig' };
let dataPlane: MockDataPlane;
let apiUrl: string;
const requests: string[] = [];
const clerk = createServer((req, res) => {
  requests.push(req.url!);
  if (req.url !== '/v1/jwks') {
    res.writeHead(404).end();
    return;
  }
  expect(req.headers.authorization).toBe('Bearer sk_test_mock_only');
  res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ keys: [jwk] }));
});
beforeAll(async () => {
  dataPlane = await startMockDataPlane();
  await new Promise<void>((resolve) => clerk.listen(0, '127.0.0.1', resolve));
  apiUrl = `http://127.0.0.1:${(clerk.address() as { port: number }).port}`;
});
afterAll(async () => {
  await dataPlane.close();
  await new Promise<void>((resolve, reject) =>
    clerk.close((err) => (err ? reject(err) : resolve())),
  );
});

// OAuth JWTs are identified by typ=at+jwt; the real Clerk backend verifies this signature.
function accessToken(claims: Record<string, unknown> = {}, typ = 'at+jwt'): string {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ, kid: jwk.kid })).toString(
    'base64url',
  );
  const payload = Buffer.from(
    JSON.stringify({
      iss: 'https://clerk.mock.example',
      sub: userId,
      client_id: clientId,
      scope: scopes.join(' '),
      org_id: orgId,
      aud: resource,
      iat: now,
      nbf: now - 5,
      exp: now + 300,
      jti: 'test-access-token',
      ...claims,
    }),
  ).toString('base64url');
  const input = `${header}.${payload}`;
  return `${input}.${sign('RSA-SHA256', Buffer.from(input), privateKey).toString('base64url')}`;
}

async function startServer() {
  const run = runExample('src/index.ts', {
    cwd,
    env: {
      CLERK_SECRET_KEY: 'sk_test_mock_only',
      CLERK_PUBLISHABLE_KEY: `pk_test_${Buffer.from('clerk.mock.example$').toString('base64')}`,
      CLERK_API_URL: apiUrl,
      MCP_RESOURCE_URL: resource,
      PORT: '0',
      RUDDERSTACK_WRITE_KEY: 'test-write-key',
      RUDDERSTACK_DATA_PLANE_URL: dataPlane.url,
    },
  });
  try {
    const [, url] = await run.waitForOutput(/listening on (http:\/\/\S+)/);
    return { run, url: url! };
  } catch (err) {
    await run.stop();
    throw err;
  }
}

it.each([true, false])('tracks verified identity (organisation claim: %s)', async (withOrg) => {
  dataPlane.events.length = 0;
  const token = accessToken(withOrg ? {} : { org_id: undefined, scope: 'profile email' });
  const { run, url } = await startServer();
  const client = new Client({ name: 'agent-under-test', version: '0.1.0' });
  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL(url), {
        requestInit: { headers: { Authorization: `Bearer ${token}` } },
      }),
    );
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name)).toEqual([
      'list_destinations',
      'create_audience',
      'submit_feedback',
    ]);
    await client.callTool({
      name: 'list_destinations',
      arguments: {
        workspace_id: 'ws_secret',
        request_context: { intent: 'debug_delivery', user_sentiment: 'negative' },
      },
    });
    await client.callTool({
      name: 'create_audience',
      arguments: { name: 'Secret audience', type: 'computed' },
    });
    await client.callTool({
      name: 'submit_feedback',
      arguments: { category: 'feature_request', capability: 'bulk_export' },
    });
  } finally {
    await client.close();
    expect(await run.stop(), run.output()).toBe(0);
  }
  const events = await dataPlane.waitFor((events) => events.length >= 5);
  assertEventsConform(events, packageJson.version);
  expect(events.map((event) => event.event)).toEqual([
    'mcp_client_seen',
    'mcp_tool_called',
    'mcp_tool_called',
    'audience_created',
    'mcp_feedback_submitted',
  ]);
  for (const event of events) {
    expect(event.userId).toBe(userId);
    expect(event.properties).toMatchObject({ auth_method: 'oauth', oauth_client_id: clientId });
    if (withOrg) expect(event.properties!.account_id).toBe(orgId);
    else expect(event.properties).not.toHaveProperty('account_id');
  }
  expect(events[0]!.properties).toMatchObject({
    transport: 'streamable_http',
    client_name: 'agent-under-test',
    token_scopes: withOrg ? scopes : ['profile', 'email'],
  });
  expect(events[1]!.properties).toMatchObject({
    tool_name: 'list_destinations',
    tool_status: 'success',
    intent: 'debug_delivery',
    argument_keys: ['workspace_id'],
  });
  expect(events[3]!.properties).toMatchObject({ audience_type: 'computed' });
  expect(events[4]!.properties).toMatchObject({ capability: 'bulk_export' });
  expect(requests).toContain('/v1/jwks');
  const sent = JSON.stringify(events);
  for (const secret of [token, 'ws_secret', 'Secret audience']) expect(sent).not.toContain(secret);
});

it('challenges missing and invalid tokens before accepting MCP requests', async () => {
  dataPlane.events.length = 0;
  const { run, url } = await startServer();
  const now = Math.floor(Date.now() / 1000);
  const valid = accessToken();
  const [header, payload, signature] = valid.split('.');
  const tampered = `${header}.${Buffer.from(
    JSON.stringify({
      ...JSON.parse(Buffer.from(payload!, 'base64url').toString()),
      sub: 'user_forged',
    }),
  ).toString('base64url')}.${signature}`;
  try {
    for (const token of [
      undefined,
      tampered,
      accessToken({ aud: 'https://other.example/mcp' }),
      accessToken({ aud: undefined }),
      accessToken({ exp: now - 60 }),
      accessToken({ nbf: now + 60 }),
      accessToken({}, 'JWT'),
    ]) {
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      });
      expect(response.status).toBe(401);
      expect(response.headers.get('www-authenticate')).toBe(
        `Bearer resource_metadata="${resource.replace('/mcp', '/.well-known/oauth-protected-resource/mcp')}"`,
      );
      expect(await response.json()).toEqual({ error: 'invalid_token' });
    }
    const metadata = await fetch(new URL('/.well-known/oauth-protected-resource/mcp', url));
    expect(metadata.status).toBe(200);
    expect(await metadata.json()).toMatchObject({
      resource,
      scopes_supported: scopes,
      authorization_servers: ['https://clerk.mock.example'],
    });
  } finally {
    expect(await run.stop(), run.output()).toBe(0);
  }
  expect(dataPlane.events).toEqual([]);
});

it('limits MCP requests per client IP, before token verification', async () => {
  const { run, url } = await startServer();
  const post = () =>
    fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
  try {
    for (let i = 0; i < 100; i++) expect((await post()).status).toBe(401);
    expect((await post()).status).toBe(429);
  } finally {
    expect(await run.stop(), run.output()).toBe(0);
  }
});
