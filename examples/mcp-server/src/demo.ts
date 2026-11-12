// A scripted agent for `npm run demo`: starts the server over stdio, then over Streamable HTTP,
// and makes the same calls on each, so one command sends every event to your data plane.
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';

const server = fileURLToPath(new URL('index.ts', import.meta.url));
const token = randomUUID();
const env = {
  ...(process.env as Record<string, string>),
  MCP_DEMO_TOKEN: token,
  MCP_LOCAL_USER_ID: process.env.MCP_LOCAL_USER_ID ?? '3f2b8c1e-7a4d-4e9b-b6c5-0d1e2f3a4b5c',
  PORT: '0',
};

/** What an agent does: list tools, call two with context and join IDs, ask for a missing one. */
async function agentSession(client: Client): Promise<void> {
  await client.listTools();
  // The calling agent's interaction and trace, as an agent tracked with @rudderstack/ai sends them.
  const _meta = {
    'com.rudderstack/interaction_id': randomUUID(),
    traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
  };
  await client.callTool({
    name: 'list_destinations',
    arguments: {
      workspace_id: 'ws_demo',
      request_context: { intent: 'debug_delivery', user_sentiment: 'negative' },
    },
    _meta,
  });
  await client.callTool({
    name: 'create_audience',
    arguments: { name: 'Churn risk', type: 'computed' },
    _meta,
  });
  await client.callTool({
    name: 'submit_feedback',
    arguments: { category: 'feature_request', capability: 'bulk_export' },
    _meta,
  });
  await client.close();
}

const agent = () => new Client({ name: 'example-agent', title: 'Example Agent', version: '1.0.0' });

// stdio: closing stdin stops the server, which flushes its events.
await agentSession(
  await connect(
    new StdioClientTransport({ command: process.execPath, args: [server], env, stderr: 'inherit' }),
  ),
);

// Streamable HTTP: SIGTERM stops the server, which flushes its events.
const http = spawn(process.execPath, [server, 'http'], {
  env,
  stdio: ['ignore', 'inherit', 'pipe'],
});
const url = await new Promise<string>((resolve, reject) => {
  let output = '';
  http.stderr.on('data', (chunk: Buffer) => {
    output += chunk.toString('utf8');
    process.stderr.write(chunk);
    const match = /listening on (http:\/\/\S+)/.exec(output);
    if (match) resolve(match[1]!);
  });
  http.on('exit', (code) => reject(new Error(`server exited ${code}`)));
});
await agentSession(
  await connect(
    new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    }),
  ),
);
http.kill('SIGTERM');
await new Promise((resolve) => http.on('exit', resolve));
console.log('demo: done (stdio and Streamable HTTP sessions)');

async function connect(transport: Transport): Promise<Client> {
  const client = agent();
  await client.connect(transport);
  return client;
}
