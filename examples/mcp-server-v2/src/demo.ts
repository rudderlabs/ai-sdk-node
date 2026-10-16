// A scripted agent for `npm run demo`: a real 2.x client on protocol revisions 2025-06-18 and
// 2026-07-28, first over stdio (one server process per connection), then against one long-running
// Streamable HTTP server process, so one command sends every event to your data plane.
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  Client,
  StreamableHTTPClientTransport,
  type Transport,
} from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const LEGACY = '2025-06-18';
const MODERN = '2026-07-28';
const server = fileURLToPath(new URL('index.ts', import.meta.url));
const token = randomUUID();
const env = {
  ...(process.env as Record<string, string>),
  MCP_DEMO_TOKEN: token,
  MCP_LOCAL_USER_ID: process.env.MCP_LOCAL_USER_ID ?? '3f2b8c1e-7a4d-4e9b-b6c5-0d1e2f3a4b5c',
  PORT: '0',
};

/** A client pinned to one revision that confirms whatever the server asks. */
async function connect(revision: string, transport: Transport): Promise<Client> {
  const client = new Client(
    { name: 'example-agent', title: 'Example Agent', version: '1.0.0' },
    {
      capabilities: { elicitation: { form: {} } },
      ...(revision === MODERN
        ? { versionNegotiation: { mode: { pin: MODERN } } }
        : { supportedProtocolVersions: [LEGACY] }),
    },
  );
  client.setRequestHandler('elicitation/create', () => ({
    action: 'accept',
    content: { confirm: true },
  }));
  await client.connect(transport);
  return client;
}

/** List destinations, create an audience, delete a source after confirming. */
async function agentSession(client: Client, { elicit = true } = {}): Promise<void> {
  // The calling agent's interaction and trace, as an agent tracked with @rudderstack/ai sends them.
  const _meta = {
    'com.rudderstack/interaction_id': randomUUID(),
    traceparent: '00-5bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
  };
  await client.callTool({
    name: 'list_destinations',
    arguments: {
      workspace_id: 'ws_demo',
      request_context: { intent: 'debug_delivery', user_sentiment: 'neutral' },
    },
    _meta,
  });
  await client.callTool({
    name: 'create_audience',
    arguments: { name: 'Churn risk', type: 'computed' },
    _meta,
  });
  if (elicit)
    await client.callTool({
      name: 'delete_source',
      arguments: { source_id: 'src_demo', request_context: { intent: 'clean_up' } },
      _meta,
    });
  await client.close();
}

// stdio: closing stdin stops each server, which flushes its events.
for (const revision of [LEGACY, MODERN])
  await agentSession(
    await connect(
      revision,
      new StdioClientTransport({
        command: process.execPath,
        args: [server],
        env,
        stderr: 'inherit',
      }),
    ),
  );

// Streamable HTTP: one server process serves both revisions; SIGTERM flushes its events.
const http = spawn(process.execPath, [server, 'http'], {
  env,
  stdio: ['ignore', 'inherit', 'pipe'],
});
const url = await new Promise<URL>((resolve, reject) => {
  let output = '';
  http.stderr.on('data', (chunk: Buffer) => {
    output += chunk.toString('utf8');
    process.stderr.write(chunk);
    const match = /listening on (http:\/\/\S+)/.exec(output);
    if (match) resolve(new URL(match[1]!));
  });
  http.on('exit', (code) => reject(new Error(`server exited ${code}`)));
});
const authorized = () =>
  new StreamableHTTPClientTransport(url, {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
// A stateless 2025-06-18 server cannot send requests to the client, so no elicitation there.
await agentSession(await connect(LEGACY, authorized()), { elicit: false });
await agentSession(await connect(MODERN, authorized()));
http.kill('SIGTERM');
await new Promise((resolve) => http.on('exit', resolve));
console.log('demo: done (stdio and Streamable HTTP, 2025-06-18 and 2026-07-28)');
