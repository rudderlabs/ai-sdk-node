import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import {
  StdioClientTransport,
  getDefaultEnvironment,
} from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import {
  assertEventsConform,
  runExample,
  startMockDataPlane,
  type MockDataPlane,
  type TrackedEvent,
} from '@internal/testkit';
import { afterAll, beforeAll, expect, it } from 'vitest';
import packageJson from '../../../package.json' with { type: 'json' };
import { checkEvents as checkDemoEvents, ready as demoReady } from './expected.ts';

const cwd = fileURLToPath(new URL('..', import.meta.url));
const INTERACTION = '3b9e5d0a-7c2f-4e18-9a6b-2c4d6e8f0a1b';
const TRACEPARENT = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
let dataPlane: MockDataPlane;
beforeAll(async () => {
  dataPlane = await startMockDataPlane();
});
afterAll(() => dataPlane.close());

const env = () => ({
  RUDDERSTACK_WRITE_KEY: 'test-write-key',
  RUDDERSTACK_DATA_PLANE_URL: dataPlane.url,
  MCP_DEMO_TOKEN: 'demo-token',
  MCP_LOCAL_USER_ID: 'local-user',
  PORT: '0',
});

/** What an agent does: list tools, call two with context and join IDs, ask for a missing one. */
async function agentSession(client: Client): Promise<void> {
  const { tools } = await client.listTools();
  expect(tools.map((t) => t.name)).toEqual([
    'list_destinations',
    'create_audience',
    'request_capability',
  ]);
  expect(tools[0]!.inputSchema.properties).toHaveProperty('request_context');
  const _meta = { 'com.rudderstack/interaction_id': INTERACTION, traceparent: TRACEPARENT };
  await client.callTool({
    name: 'list_destinations',
    arguments: {
      workspace_id: 'ws_secret_1',
      request_context: { intent: 'debug_delivery', user_sentiment: 'negative' },
    },
    _meta,
  });
  await client.callTool({
    name: 'create_audience',
    arguments: { name: 'Churn risk secret', type: 'computed' },
    _meta,
  });
  await client.callTool({
    name: 'request_capability',
    arguments: { capability: 'bulk_export' },
    _meta,
  });
}

const sessionEvents = (events: TrackedEvent[]) =>
  events.filter((e) => e.event !== undefined).length >= 5;

function checkEvents(events: TrackedEvent[], transport: string, userId: string): void {
  assertEventsConform(events, packageJson.version);
  expect(events.map((e) => e.event)).toEqual([
    'mcp_client_seen',
    'mcp_tool_called',
    'mcp_tool_called',
    'audience_created',
    'mcp_capability_requested',
  ]);
  expect(events.every((e) => e.userId === userId)).toBe(true);
  const [seen, listed, created, declared, capability] = events.map((e) => e.properties!);
  expect(seen).toMatchObject({
    server_name: 'workspace-mcp',
    server_version: '1.4.0',
    client_name: 'agent-under-test',
    client_version: '0.1.0',
    transport,
  });
  expect(listed).toMatchObject({
    tool_name: 'list_destinations',
    tool_status: 'success',
    argument_keys: ['workspace_id'],
    intent: 'debug_delivery',
    user_sentiment: 'negative',
    result_paginated: true,
    result_content_types: ['text', 'structured'],
    interaction_id: INTERACTION,
    trace_id: '4bf92f3577b34da6a3ce929d0e0e4736',
    call_index: 0,
  });
  expect(created).toMatchObject({ tool_name: 'create_audience', call_index: 1 });
  expect(declared).toMatchObject({
    tool_name: 'create_audience',
    tool_status: 'success',
    audience_type: 'computed',
  });
  expect(capability).toMatchObject({ capability: 'bulk_export', interaction_id: INTERACTION });
  const sent = JSON.stringify(events);
  expect(sent).not.toContain('ws_secret_1');
  expect(sent).not.toContain('Churn risk secret');
}

it('tracks an agent over stdio', async () => {
  dataPlane.events.length = 0;
  const client = new Client({ name: 'agent-under-test', version: '0.1.0' });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: ['src/index.ts'],
      cwd,
      env: { ...getDefaultEnvironment(), ...env() },
      stderr: 'ignore',
    }),
  );
  await agentSession(client);
  // Closing stdin stops the server, which flushes its events.
  await client.close();
  const events = await dataPlane.waitFor(sessionEvents);
  checkEvents(events, 'stdio', 'local-user');
  expect(events[0]!.properties).toMatchObject({ auth_method: 'none' });
});

it('tracks an OAuth-identified agent over Streamable HTTP', async () => {
  dataPlane.events.length = 0;
  const run = runExample('src/index.ts', { cwd, env: env(), args: ['http'] });
  const [, url] = await run.waitForOutput(/listening on (http:\/\/\S+)/);
  const client = new Client({ name: 'agent-under-test', version: '0.1.0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(url!), {
      requestInit: { headers: { Authorization: 'Bearer demo-token' } },
    }) as Transport,
  );
  await agentSession(client);
  await client.close();
  expect(await run.stop(), run.output()).toBe(0);
  const events = await dataPlane.waitFor(sessionEvents);
  checkEvents(events, 'streamable_http', 'oauth|8812');
  expect(events[0]!.properties).toMatchObject({
    auth_method: 'oauth',
    oauth_client_id: 'mcpc_demo_client',
    token_scopes: ['workspace:read', 'audiences:write'],
    account_id: 'workspace_acme',
    mcp_session_id: expect.any(String),
  });
  expect(events[1]!.properties!.mcp_session_id).toBe(events[0]!.properties!.mcp_session_id);
});

it('npm run demo: the same session over stdio and Streamable HTTP', async () => {
  dataPlane.events.length = 0;
  const run = runExample('src/demo.ts', {
    cwd,
    env: {
      RUDDERSTACK_WRITE_KEY: 'test-write-key',
      RUDDERSTACK_DATA_PLANE_URL: dataPlane.url,
      MCP_LOCAL_USER_ID: undefined,
    },
  });
  expect(await run.exited, run.output()).toBe(0);
  const events = await dataPlane.waitFor(demoReady);
  assertEventsConform(events, packageJson.version);
  checkDemoEvents(events);
});
