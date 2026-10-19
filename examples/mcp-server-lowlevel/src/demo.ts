// A scripted agent for `npm run demo`: one session over stdio, then one over Streamable HTTP, each
// with a successful tool call, a tool call refused with a protocol error, a resource read and a
// prompt. The server processes send the events; this script only drives them.
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';

const server = fileURLToPath(new URL('index.ts', import.meta.url));
const env = { ...(process.env as Record<string, string>), PORT: '0' };

async function session(transport: Transport): Promise<void> {
  const client = new Client({ name: 'example-agent', title: 'Example Agent', version: '1.0.0' });
  await client.connect(transport);
  // The calling agent's IDs: its answer's interaction_id and its trace, so the calls join it.
  const _meta = {
    'com.rudderstack/interaction_id': randomUUID(),
    traceparent: `00-${randomUUID().replaceAll('-', '')}-${randomUUID().replaceAll('-', '').slice(0, 16)}-01`,
  };
  // resource_name and invalid_arguments need the lists this process answered.
  await client.listTools();
  await client.listResourceTemplates();
  await client.callTool({
    name: 'get_delivery_status',
    arguments: { destination_id: 'dst_1', request_context: { intent: 'debug_delivery' } },
    _meta,
  });
  await client
    .callTool({ name: 'replay_failed_events', arguments: { destination_id: 'dst_1' }, _meta })
    .catch((error: unknown) => console.log(`replay refused: ${String(error)}`));
  await client.readResource({ uri: 'deliveries://dst_1', _meta });
  await client.getPrompt({ name: 'triage_failure', arguments: { destination_id: 'dst_1' }, _meta });
  await client.close();
}

// stdio: closing stdin stops the server, which flushes its events.
await session(
  new StdioClientTransport({ command: process.execPath, args: [server], env, stderr: 'inherit' }),
);

// Streamable HTTP: SIGTERM stops the server, which flushes its events.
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
await session(new StreamableHTTPClientTransport(url) as Transport);
http.kill('SIGTERM');
await new Promise((resolve) => http.on('exit', resolve));
console.log('demo: done (stdio and Streamable HTTP)');
