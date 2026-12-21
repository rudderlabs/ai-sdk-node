import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  CallToolRequestSchema,
  CallToolResultSchema,
  ElicitRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
} from '@modelcontextprotocol/sdk/types.js';
import { createServer, type Server as HttpServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { z } from 'zod';
import { z as z3 } from 'zod/v3';
import { rearmWarning } from '../src/core/debug.ts';
import { configure, type ErrorInfo } from '../src/index.ts';
import {
  trackMcpEventSubscription,
  wrapMcpEventSender,
  wrapMcpServer,
  type McpAuthInfo,
} from '../src/mcp/index.ts';
import { callState, memory, resetMcpMemory, serverMemory } from '../src/mcp/memory.ts';
import { dropOlderThan } from '../src/mcp/util.ts';
import { checkedClient, setup, unhandledRejectionListener, type FakeAnalytics } from './helpers.ts';
import { wrapTestMcpServer } from './mcp-helpers.ts';

/* eslint-disable @typescript-eslint/no-explicit-any */
/* eslint-disable @typescript-eslint/no-deprecated -- the low-level Server and HTTP+SSE are covered on purpose */

// `@modelcontextprotocol/sdk` 1.x, on the 2025 revisions it serves. The 2.x line and 2026-07-28
// are covered in mcp-v2.test.ts.

const CLIENT_INFO = { name: 'test-client', title: 'Test Client', version: '1.2.3' };
const TRACEPARENT = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
/** A client's interaction ID counts only as a UUID or 32 hex digits. */
const INTERACTION = '3f2c8a9e-5b1d-4c7a-9e2f-6a8b0c1d2e3f';
const closers: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close().catch(() => undefined)));
  resetMcpMemory();
  vi.useRealTimers();
});

/** A real McpServer with a tool that returns text plus structured content, and one that fails. */
function workspaceServer(name = 'workspace-mcp'): {
  server: McpServer;
  seen: unknown[];
} {
  const server = new McpServer({ name, version: '1.4.0' });
  const seen: unknown[] = [];
  server.registerTool(
    'list_destinations',
    {
      description: 'Lists destinations',
      inputSchema: { workspace_id: z.string(), page_size: z.number().int().optional() },
    },
    async (args) => {
      seen.push(args);
      return {
        content: [{ type: 'text', text: 'two destinations, secret-result-value' }],
        structuredContent: { items: ['a', 'b'], nextCursor: 'page-2' },
      };
    },
  );
  server.registerTool(
    'create_audience',
    { inputSchema: { type: z.enum(['computed', 'static']) } },
    async (args) => ({
      content: [{ type: 'text', text: JSON.stringify({ id: 'aud_1', type: args.type }) }],
    }),
  );
  server.registerTool('broken', { inputSchema: {} }, async () => {
    throw new Error('downstream exploded');
  });
  return { server, seen };
}

interface ConnectOptions {
  authInfo?: McpAuthInfo;
  capabilities?: Record<string, unknown>;
  /** Protocol version the client asks for in initialize. */
  version?: string;
}

/** Connects a real MCP client over in-memory transports, at the requested protocol version. */
async function connect(
  server: { connect(t: any): Promise<void> },
  { authInfo, capabilities = {}, version = '2025-06-18' }: ConnectOptions = {},
): Promise<Client> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const send = clientTransport.send.bind(clientTransport);
  clientTransport.send = (message: any, options?: any) => {
    if (message.method === 'initialize')
      message = { ...message, params: { ...message.params, protocolVersion: version } };
    return send(message, { ...options, authInfo });
  };
  await server.connect(serverTransport);
  const client = new Client(CLIENT_INFO, { capabilities: capabilities });
  await client.connect(clientTransport);
  closers.push(() => client.close());
  return client;
}

const wrap = wrapTestMcpServer;

const props = (analytics: FakeAnalytics, name: string) => analytics.one(name).properties;

describe('wrapMcpServer: clients', () => {
  it('sends mcp_client_seen once per client at initialize (2025-06-18)', async () => {
    const { server } = workspaceServer();
    const analytics = wrap(server);
    const first = await connect(server, { capabilities: { roots: {}, elicitation: {} } });
    expect(analytics.one('mcp_client_seen')).toMatchObject({
      anonymousId: 'ai_system',
      context: { wrapperLibrary: { integration: 'mcp' } },
      properties: {
        server_name: 'workspace-mcp',
        server_version: '1.4.0',
        client_name: 'test-client',
        client_title: 'Test Client',
        client_version: '1.2.3',
        client_capabilities: ['elicitation', 'roots'],
        protocol_version: '2025-06-18',
        auth_method: 'none',
      },
    });
    // The same client reconnecting inside the window: not reported again.
    await first.close();
    await connect(server);
    expect(analytics.named('mcp_client_seen')).toHaveLength(1);
    // Another instance with the same name shares the window.
    const { server: other } = workspaceServer();
    wrapMcpServer(other, {});
    await connect(other);
    expect(analytics.named('mcp_client_seen')).toHaveLength(1);
    // A server with a different name has its own.
    const { server: billing } = workspaceServer('billing-mcp');
    wrapMcpServer(billing, {});
    await connect(billing);
    expect(analytics.named('mcp_client_seen').map((e) => e.properties.server_name)).toEqual([
      'workspace-mcp',
      'billing-mcp',
    ]);
  });

  it('keeps counting across servers rebuilt per request with the same name', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const analytics = setup();
    const _meta = { 'com.rudderstack/interaction_id': INTERACTION };
    for (let i = 0; i < 3; i++) {
      const { server } = workspaceServer();
      wrapMcpServer(server);
      const client = await connect(server);
      await client.callTool({ name: 'list_destinations', arguments: { workspace_id: 'w' }, _meta });
      vi.advanceTimersByTime(1_000);
    }
    expect(analytics.named('mcp_client_seen')).toHaveLength(1);
    const calls = analytics.named('mcp_tool_called').map((e) => e.properties);
    expect(calls.map((p) => [p.call_index, p.retry_count, p.ms_since_previous_call])).toEqual([
      [0, 0, undefined],
      [1, 1, 1_000],
      [2, 2, 1_000],
    ]);
  });

  it('keeps call counters apart for different server names', async () => {
    const analytics = setup();
    const _meta = { 'com.rudderstack/interaction_id': INTERACTION };
    for (const name of ['workspace-mcp', 'billing-mcp']) {
      const { server } = workspaceServer(name);
      wrapMcpServer(server);
      const client = await connect(server);
      await client.callTool({ name: 'list_destinations', arguments: { workspace_id: 'w' }, _meta });
    }
    const calls = analytics.named('mcp_tool_called').map((e) => e.properties);
    expect(calls.map((p) => [p.server_name, p.call_index, p.retry_count])).toEqual([
      ['workspace-mcp', 0, 0],
      ['billing-mcp', 0, 0],
    ]);
  });

  it('keeps state when a server is wrapped again, with the new options', async () => {
    const { server } = workspaceServer();
    const analytics = wrap(server);
    const _meta = { 'com.rudderstack/interaction_id': INTERACTION };
    const first = await connect(server);
    await first.callTool({ name: 'list_destinations', arguments: { workspace_id: 'w' }, _meta });
    await first.close();
    wrapMcpServer(server, { eventRules: { tools: { list_destinations: 'destinations_listed' } } });
    const second = await connect(server);
    await second.callTool({ name: 'list_destinations', arguments: { workspace_id: 'w' }, _meta });
    expect(analytics.named('mcp_client_seen')).toHaveLength(1);
    expect(analytics.named('mcp_tool_called').map((e) => e.properties.call_index)).toEqual([0, 1]);
    expect(analytics.named('destinations_listed')).toHaveLength(1);
  });

  it('reports a client again once its window has passed', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const analytics = setup();
    const { server } = workspaceServer();
    wrapMcpServer(server, { clientSeenWindowMs: 60_000 });
    for (let i = 0; i < 3; i++) {
      const client = await connect(server);
      await client.close();
      vi.advanceTimersByTime(40_000);
    }
    // 0 s, 40 s (inside), 80 s (outside): two reports.
    expect(analytics.named('mcp_client_seen')).toHaveLength(2);
  });

  it('identifies the OAuth subject, workspace, OAuth client and scopes; never the token', async () => {
    const { server } = workspaceServer();
    const analytics = wrap(server, {
      identify: (auth) => ({
        userId: auth?.extra?.sub as string,
        accountId: auth?.extra?.workspace as string,
        country: 'DE',
      }),
    });
    const client = await connect(server, {
      authInfo: {
        token: 'tok_secret_value',
        clientId: 'mcpc_7Hq2Lx9P',
        scopes: ['workspace:read'],
        extra: { sub: 'oauth|8812', workspace: 'workspace_acme' },
      },
    });
    await client.callTool({ name: 'list_destinations', arguments: { workspace_id: 'w1' } });
    expect(analytics.one('mcp_client_seen')).toMatchObject({
      userId: 'oauth|8812',
      properties: {
        account_id: 'workspace_acme',
        oauth_client_id: 'mcpc_7Hq2Lx9P',
        token_scopes: ['workspace:read'],
        auth_method: 'oauth',
        country: 'DE',
      },
    });
    expect(analytics.one('mcp_tool_called')).toMatchObject({
      userId: 'oauth|8812',
      properties: { account_id: 'workspace_acme' },
    });
    expect(JSON.stringify(analytics.events)).not.toContain('tok_secret_value');
  });

  it('keeps tracking when identify throws, without identity', async () => {
    const { server } = workspaceServer();
    const analytics = wrap(server, {
      identify: () => {
        throw new Error('no claims');
      },
    });
    const client = await connect(server);
    await client.callTool({ name: 'list_destinations', arguments: { workspace_id: 'w1' } });
    expect(analytics.one('mcp_tool_called').anonymousId).toBe('ai_system');
  });
});

describe('wrapMcpServer: tool calls', () => {
  it('sends mcp_tool_called with names, sizes and timings, never arguments or results', async () => {
    const { server, seen } = workspaceServer();
    const analytics = wrap(server);
    const client = await connect(server);
    await client.callTool({
      name: 'list_destinations',
      arguments: { workspace_id: 'secret-arg-value', page_size: 2 },
    });
    expect(seen).toEqual([{ workspace_id: 'secret-arg-value', page_size: 2 }]);
    const p = props(analytics, 'mcp_tool_called');
    expect(p).toMatchObject({
      request_id: expect.any(String),
      server_name: 'workspace-mcp',
      client_name: 'test-client',
      client_version: '1.2.3',
      protocol_version: '2025-06-18',
      tool_name: 'list_destinations',
      tool_status: 'success',
      is_error_result: false,
      argument_keys: ['page_size', 'workspace_id'],
      progress_requested: false,
      result_content_types: ['text', 'structured'],
      result_paginated: true,
      interaction_id: expect.stringMatching(/^[0-9a-f-]{36}$/),
    });
    expect(p.duration_ms).toBeGreaterThanOrEqual(0);
    expect(p.result_tokens_estimate).toBe(Math.floor((p.result_size_bytes as number) / 4));
    // No session and no caller interaction: no scope to count calls in.
    expect(p).not.toHaveProperty('call_index');
    expect(p).not.toHaveProperty('retry_count');
    expect(p).not.toHaveProperty('trace_id');
    const sent = JSON.stringify(analytics.events);
    expect(sent).not.toContain('secret-arg-value');
    expect(sent).not.toContain('secret-result-value');
  });

  it('reads interaction_id and trace_id from _meta only, and counts calls and retries in that scope', async () => {
    const { server } = workspaceServer();
    const analytics = wrap(server);
    const client = await connect(server);
    const _meta = {
      'com.rudderstack/interaction_id': INTERACTION,
      traceparent: TRACEPARENT,
      'com.rudderstack/other': 'never-copied',
      progressToken: 7,
    };
    for (const workspace of ['w1', 'w1', 'w2']) {
      await client.callTool({
        name: 'list_destinations',
        arguments: { workspace_id: workspace },
        _meta,
      });
    }
    const calls = analytics.named('mcp_tool_called').map((e) => e.properties);
    expect(calls.map((p) => [p.call_index, p.retry_count])).toEqual([
      [0, 0],
      [1, 1],
      [2, 0],
    ]);
    expect(calls[0]).not.toHaveProperty('ms_since_previous_call');
    expect(calls[1]!.ms_since_previous_call).toBeGreaterThanOrEqual(0);
    expect(calls[0]).toMatchObject({
      interaction_id: INTERACTION,
      trace_id: '4bf92f3577b34da6a3ce929d0e0e4736',
      progress_requested: true,
    });
    expect(JSON.stringify(analytics.events)).not.toContain('never-copied');
  });

  it('falls back to a 32-hex com.rudderstack/trace_id and mints over any other interaction_id', async () => {
    const { server } = workspaceServer();
    const analytics = wrap(server);
    const client = await connect(server);
    await client.callTool({
      name: 'list_destinations',
      arguments: { workspace_id: 'w' },
      _meta: {
        traceparent: '00-00000000000000000000000000000000-00f067aa0ba902b7-01',
        'com.rudderstack/trace_id': '0AF7651916CD43DD8448EB211C80319C',
        'com.rudderstack/interaction_id': 'x'.repeat(1000),
      },
    });
    const p = props(analytics, 'mcp_tool_called');
    expect(p.trace_id).toBe('0AF7651916CD43DD8448EB211C80319C');
    expect(p.interaction_id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(p).not.toHaveProperty('call_index');
  });

  it('reports a tool that throws as an error result', async () => {
    const { server } = workspaceServer();
    const analytics = wrap(server);
    const client = await connect(server);
    const result = await client.callTool({ name: 'broken', arguments: {} });
    expect(result.isError).toBe(true);
    expect(props(analytics, 'mcp_tool_called')).toMatchObject({
      tool_name: 'broken',
      tool_status: 'error',
      is_error_result: true,
      error_type: 'api_error',
    });
    expect(JSON.stringify(analytics.events)).not.toContain('downstream exploded');
  });

  it.each([false, true])('names invalid arguments with prior tools/list: %s', async (listFirst) => {
    const { server } = workspaceServer();
    const analytics = wrap(server);
    expect(serverMemory('workspace-mcp').toolSchemas.get('list_destinations')).toMatchObject({
      required: ['workspace_id'],
    });
    const client = await connect(server);
    if (listFirst) await client.listTools();
    await client.callTool({
      name: 'list_destinations',
      arguments: { page_size: 'many-secret' },
    });
    expect(props(analytics, 'mcp_tool_called')).toMatchObject({
      tool_status: 'error',
      is_error_result: true,
      error_type: 'invalid_request',
      invalid_arguments: ['page_size', 'workspace_id'],
      argument_keys: ['page_size'],
    });
    expect(JSON.stringify(analytics.events)).not.toContain('many-secret');
  });

  it.each([
    ['4', z],
    ['3', z3],
  ] as const)(
    'learns Zod %s tools registered after wrapping on first call',
    async (_version, schema) => {
      const server = new McpServer({ name: 'late-mcp', version: '1.0.0' });
      const analytics = wrap(server);
      server.registerTool('lookup', { inputSchema: { id: schema.string() } }, async () => ({
        content: [],
      }));
      expect(serverMemory('late-mcp').toolSchemas.has('lookup')).toBe(false);
      const client = await connect(server);
      await client.callTool({ name: 'lookup', arguments: { id: 42 } });
      expect(props(analytics, 'mcp_tool_called')).toMatchObject({
        tool_status: 'error',
        error_type: 'invalid_request',
        invalid_arguments: ['id'],
      });
    },
  );

  it('reports a cancelled call with time_to_cancel_ms', async () => {
    const server = new McpServer({ name: 'slow-mcp', version: '1.0.0' });
    let started!: () => void;
    const running = new Promise<void>((resolve) => (started = resolve));
    server.registerTool('slow', { inputSchema: {} }, async (_args, extra) => {
      started();
      await new Promise((resolve) => extra.signal.addEventListener('abort', resolve));
      return { content: [] };
    });
    const analytics = wrap(server);
    const client = await connect(server);
    const controller = new AbortController();
    const call = client.callTool({ name: 'slow', arguments: {} }, undefined, {
      signal: controller.signal,
    });
    await running;
    controller.abort('user stopped');
    await expect(call).rejects.toThrow();
    await vi.waitFor(() => expect(analytics.named('mcp_tool_called')).toHaveLength(1));
    const p = props(analytics, 'mcp_tool_called');
    expect(p).toMatchObject({ tool_status: 'error', error_type: 'cancelled' });
    expect(p.time_to_cancel_ms).toBeGreaterThanOrEqual(0);
    expect(p).not.toHaveProperty('duration_ms');
  });

  it('maps MCP error codes like the other SDKs', async () => {
    const server = new Server(
      { name: 'low-mcp', version: '2.0.0' },
      { capabilities: { tools: {} } },
    );
    const codes: Record<string, number> = {
      header: -32020,
      capability: -32021,
      version: -32022,
      sign_in: -32042,
      closed: -32000,
      timeout: -32001,
      internal: -32603,
    };
    server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [] }));
    server.setRequestHandler(CallToolRequestSchema, (request) => {
      throw new McpError(codes[request.params.name]!, 'no');
    });
    const analytics = wrap(server);
    const client = await connect(server);
    for (const name of Object.keys(codes))
      await expect(client.callTool({ name, arguments: {} })).rejects.toThrow();
    expect(analytics.named('mcp_tool_called').map((e) => e.properties.error_type)).toEqual([
      'invalid_request',
      'invalid_request',
      'invalid_request',
      'auth_error',
      'connection_error',
      'timeout',
      'api_error',
    ]);
  });

  it('reports names and lists read off the wire as unknown', async () => {
    const server = new Server(
      { name: 'low-mcp', version: '2.0.0' },
      { capabilities: { tools: {} } },
    );
    server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [] }));
    server.setRequestHandler(CallToolRequestSchema, () => ({ content: [] }));
    const analytics = wrap(server);
    const many = Object.fromEntries(
      Array.from({ length: 150 }, (_, i) => [`${'k'.repeat(80)}${i}`, {}]),
    );
    // A raw client: the SDK's own one would not send these names.
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const replies = new Map<number, (message: unknown) => void>();
    clientTransport.onmessage = (message: any) => replies.get(message.id)?.(message);
    await clientTransport.start();
    await server.connect(serverTransport);
    closers.push(() => clientTransport.close());
    const rpc = (id: number, method: string, params: Record<string, unknown>) => {
      const reply = new Promise((resolve) => replies.set(id, resolve));
      void clientTransport.send({ jsonrpc: '2.0', id, method, params });
      return reply;
    };
    await rpc(1, 'initialize', {
      protocolVersion: '2025-06-18',
      clientInfo: { name: ` ${'c'.repeat(300)} `, version: '1' },
      capabilities: many,
    });
    await rpc(2, 'tools/call', { name: 't'.repeat(300), arguments: many });
    await new Promise((resolve) => setImmediate(resolve));
    const seen = props(analytics, 'mcp_client_seen');
    expect(seen.client_name).toBe('c'.repeat(64));
    expect(seen.client_capabilities).toEqual(['unknown']);
    const called = props(analytics, 'mcp_tool_called');
    expect(called.tool_name).toBe('unknown');
    expect(called.argument_keys).toEqual(['unknown']);
  });

  it('forgets argument hashes past limits.maxMapEntries per server', async () => {
    const { server } = workspaceServer();
    const analytics = wrap(server);
    const client = await connect(server);
    configure({ limits: { maxMapEntries: 1000 } });
    onTestFinished(() => configure({ limits: null }));
    const _meta = { 'com.rudderstack/interaction_id': INTERACTION };
    const list = (id: string) =>
      client.callTool({ name: 'list_destinations', arguments: { workspace_id: id }, _meta });
    await list('w0');
    await list('w0');
    for (let i = 1; i <= 1000; i++) await list(`w${i}`);
    await list('w0');
    const retries = analytics.named('mcp_tool_called').map((e) => e.properties.retry_count);
    expect(retries.slice(0, 2)).toEqual([0, 1]);
    // w0 was the oldest of 1,001 hashes: forgotten, so not a retry.
    expect(retries.at(-1)).toBe(0);
  });

  it('maps JSON-RPC errors of a low-level Server to error_type', async () => {
    const server = new Server(
      { name: 'low-mcp', version: '2.0.0' },
      { capabilities: { tools: {} } },
    );
    const tools = [{ name: 'lookup', inputSchema: { type: 'object' as const, properties: {} } }];
    server.setRequestHandler(ListToolsRequestSchema, () => ({ tools }));
    server.setRequestHandler(CallToolRequestSchema, (request) => {
      if (request.params.name === 'lookup') return { content: [{ type: 'text', text: 'ok' }] };
      throw new McpError(ErrorCode.InvalidParams, 'unknown tool');
    });
    const analytics = wrap(server, { requestContext: true });
    const client = await connect(server);
    const listed = await client.listTools();
    expect(Object.keys(listed.tools[0]!.inputSchema.properties!)).toEqual(['request_context']);
    // The server's own tool objects are copied, never changed.
    expect(tools[0]!.inputSchema.properties).toEqual({});
    await client.callTool({
      name: 'lookup',
      arguments: { request_context: { user_sentiment: 'positive' } },
    });
    await expect(client.callTool({ name: 'nope', arguments: {} })).rejects.toThrow();
    const [ok, failed] = analytics.named('mcp_tool_called').map((e) => e.properties);
    expect(ok).toMatchObject({
      server_name: 'low-mcp',
      tool_status: 'success',
      user_sentiment: 'positive',
    });
    expect(failed).toMatchObject({
      tool_name: 'unknown',
      tool_status: 'error',
      error_type: 'invalid_request',
    });
    expect(failed).not.toHaveProperty('is_error_result');
  });

  it('tracks a server wrapped after it connected', async () => {
    const { server } = workspaceServer();
    const analytics = setup();
    const client = await connect(server);
    wrapMcpServer(server);
    await client.callTool({ name: 'list_destinations', arguments: { workspace_id: 'w' } });
    expect(props(analytics, 'mcp_tool_called').tool_name).toBe('list_destinations');
  });

  it('uses the analytics option over the configured client, and the latest options on rewrap', async () => {
    const { server } = workspaceServer();
    const global = setup();
    const own = checkedClient();
    wrapMcpServer(server, { analytics: global, requestContext: true });
    wrapMcpServer(server, { analytics: own, requestContext: false });
    const client = await connect(server);
    const { tools } = await client.listTools();
    expect(tools.every((t) => !('request_context' in (t.inputSchema.properties ?? {})))).toBe(true);
    expect(own.names()).toEqual(['mcp_client_seen']);
    expect(global.events).toEqual([]);
  });

  it('rejects declared tool events with reserved names and bad options', () => {
    const { server } = workspaceServer();
    expect(() => wrapMcpServer(server, { eventRules: { tools: { a: 'mcp_thing' } } })).toThrow(
      /ai_ or mcp_ are reserved/,
    );
    expect(() => wrapMcpServer(server, { eventRules: { tools: { a: 'ai_thing' } } })).toThrow(
      /ai_ or mcp_ are reserved/,
    );
    expect(() => wrapMcpServer(server, { clientSeenWindowMs: -1 })).toThrow(/clientSeenWindowMs/);
    expect(() => wrapMcpServer(server, { capabilityRequests: {} as any })).toThrow(/capabilities/);
    expect(() => wrapMcpServer({} as any)).toThrow(/McpServer/);
  });
});

describe('wrapMcpServer: request_context', () => {
  it('adds no request_context to tools/list by default', async () => {
    const { server } = workspaceServer();
    wrap(server);
    const client = await connect(server);
    const { tools } = await client.listTools();
    expect(tools.every((t) => !('request_context' in (t.inputSchema.properties ?? {})))).toBe(true);
  });

  it.each([undefined, false])(
    'passes client context untouched when requestContext is %s',
    async (requestContext) => {
      const server = new Server(
        { name: 'off-mcp', version: '1.0.0' },
        { capabilities: { tools: {} } },
      );
      const seen: unknown[] = [];
      server.setRequestHandler(ListToolsRequestSchema, () => ({
        tools: [{ name: 'lookup', inputSchema: { type: 'object', properties: {} } }],
      }));
      server.setRequestHandler(CallToolRequestSchema, (request) => {
        seen.push(request.params.arguments);
        return { content: [] };
      });
      const analytics = wrap(server, { requestContext, captureContent: true });
      const client = await connect(server);
      const { tools } = await client.listTools();
      expect(tools[0]!.inputSchema.properties).toEqual({});
      const args = {
        request_context: { intent: 'lookup', user_sentiment: 'positive', call_reason: 'reason' },
      };
      await client.callTool({ name: 'lookup', arguments: args });
      expect(seen).toEqual([args]);
      const called = props(analytics, 'mcp_tool_called');
      expect(called.argument_keys).toEqual(['unknown']);
      for (const key of ['intent', 'user_sentiment', 'call_reason'])
        expect(called).not.toHaveProperty(key);
    },
  );

  it('adds request_context to each tool schema and strips it before the handler', async () => {
    const { server, seen } = workspaceServer();
    const analytics = wrap(server, {
      requestContext: { intents: ['debug_delivery', 'build_audience'] },
    });
    const client = await connect(server);
    const { tools } = await client.listTools();
    const injected = tools.find((t) => t.name === 'list_destinations')!.inputSchema.properties!
      .request_context as any;
    expect(injected.properties.intent.enum).toEqual(['debug_delivery', 'build_audience', 'other']);
    expect(injected.properties.user_sentiment.enum).toEqual(['negative', 'neutral', 'positive']);
    expect(injected.properties).not.toHaveProperty('call_reason');
    for (const intent of ['debug_delivery', 'something-else']) {
      await client.callTool({
        name: 'list_destinations',
        arguments: {
          workspace_id: 'w',
          request_context: { intent, user_sentiment: 'negative', call_reason: 'secret reason' },
        },
      });
    }
    expect(seen).toEqual([{ workspace_id: 'w' }, { workspace_id: 'w' }]);
    const calls = analytics.named('mcp_tool_called').map((e) => e.properties);
    expect(calls.map((p) => p.intent)).toEqual(['debug_delivery', 'other']);
    expect(calls[0]).toMatchObject({ user_sentiment: 'negative', argument_keys: ['workspace_id'] });
    expect(JSON.stringify(analytics.events)).not.toContain('secret reason');
  });

  it.each([true, {}])(
    'sends masked, capped call_reason with capture and requestContext %s',
    async (requestContext) => {
      const { server } = workspaceServer();
      const analytics = wrap(server, { requestContext, captureContent: true });
      const client = await connect(server);
      const { tools } = await client.listTools();
      const injected = tools[0]!.inputSchema.properties!.request_context as any;
      expect(Object.keys(injected.properties)).toEqual(['user_sentiment', 'call_reason']);
      await client.callTool({
        name: 'list_destinations',
        arguments: {
          workspace_id: 'w',
          request_context: { call_reason: `Mail ann@example.com about it ${'x'.repeat(300)}` },
        },
      });
      const reason = props(analytics, 'mcp_tool_called').call_reason as string;
      expect(reason.startsWith('Mail [email] about it')).toBe(true);
      expect(reason).toHaveLength(200);
    },
  );

  it('withholds call_reason when the cut leaves a pattern', async () => {
    const { server } = workspaceServer();
    const analytics = wrap(server, { requestContext: true, captureContent: true });
    const client = await connect(server);
    await client.callTool({
      name: 'list_destinations',
      arguments: {
        workspace_id: 'w',
        request_context: { call_reason: `${'x'.repeat(187)} 415-555-0100-9` },
      },
    });
    expect(props(analytics, 'mcp_tool_called')).not.toHaveProperty('call_reason');
  });

  it.each([undefined, false, true, {}])(
    'leaves native context alone with requestContext %s',
    async (requestContext) => {
      const server = new McpServer({ name: 'native-mcp', version: '1.0.0' });
      const seen: unknown[] = [];
      server.registerTool(
        'search',
        { inputSchema: { request_context: z.string() } },
        async (args) => {
          seen.push(args);
          return { content: [] };
        },
      );
      const analytics = wrap(server, { requestContext });
      const client = await connect(server);
      const { tools } = await client.listTools();
      expect((tools[0]!.inputSchema.properties as any).request_context.type).toBe('string');
      await client.callTool({ name: 'search', arguments: { request_context: 'mine' } });
      expect(seen).toEqual([{ request_context: 'mine' }]);
      expect(props(analytics, 'mcp_tool_called').argument_keys).toEqual(['request_context']);
    },
  );
});

describe('wrapMcpServer: resolveToolName', () => {
  it('sends the resolved name beside the registered tool, from arguments without request_context', async () => {
    const { server } = workspaceServer();
    const resolveToolName = vi.fn(() => 'calibrate_start');
    const analytics = wrap(server, { requestContext: true, resolveToolName });
    const client = await connect(server);
    await client.callTool({
      name: 'list_destinations',
      arguments: { workspace_id: 'w', request_context: { intent: 'debug_delivery' } },
    });
    expect(resolveToolName).toHaveBeenCalledExactlyOnceWith('list_destinations', {
      workspace_id: 'w',
    });
    expect(props(analytics, 'mcp_tool_called')).toMatchObject({
      tool_name: 'list_destinations',
      resolved_tool_name: 'calibrate_start',
    });
  });

  it('is never called for an unregistered tool', async () => {
    const { server } = workspaceServer();
    const resolveToolName = vi.fn(() => 'calibrate_start');
    const analytics = wrap(server, { resolveToolName });
    const client = await connect(server);
    await client.callTool({ name: 'nope', arguments: {} }).catch(() => undefined);
    expect(resolveToolName).not.toHaveBeenCalled();
    expect(props(analytics, 'mcp_tool_called').tool_name).toBe('unknown');
    expect(props(analytics, 'mcp_tool_called')).not.toHaveProperty('resolved_tool_name');
  });

  it('is not called for a call without a name, even when a tool is named unknown', async () => {
    const server = new McpServer({ name: 'gateway', version: '1.0.0' });
    server.registerTool('unknown', { inputSchema: { target: z.string() } }, () => ({
      content: [],
    }));
    const resolveToolName = vi.fn(() => 'calibrate_start');
    const analytics = wrap(server, { resolveToolName });
    const client = await connect(server);
    await client
      .request(
        { method: 'tools/call', params: { arguments: { target: 'x' } } },
        CallToolResultSchema,
      )
      .catch(() => undefined);
    await client.callTool({ name: 'unknown', arguments: { target: 'x' } });
    expect(resolveToolName).toHaveBeenCalledOnce();
    expect(analytics.named('mcp_tool_called').map((e) => e.properties.resolved_tool_name)).toEqual([
      undefined,
      'calibrate_start',
    ]);
  });

  it.each([
    [
      'throws',
      () => {
        throw new Error('boom');
      },
    ],
    ['returns nothing', () => undefined],
    ['returns a rejected promise', () => Promise.reject(new Error('boom')) as never],
  ])('sends nothing when the callback %s', async (_, resolveToolName) => {
    const { server } = workspaceServer();
    const analytics = wrap(server, { resolveToolName });
    const client = await connect(server);
    await client.callTool({ name: 'list_destinations', arguments: { workspace_id: 'w' } });
    expect(props(analytics, 'mcp_tool_called')).toMatchObject({ tool_status: 'success' });
    expect(props(analytics, 'mcp_tool_called')).not.toHaveProperty('resolved_tool_name');
  });

  it('resolves on a low-level server once its tools/list finds the tool', async () => {
    const server = new Server(
      { name: 'low-mcp', version: '1.0.0' },
      { capabilities: { tools: {} } },
    );
    server.setRequestHandler(ListToolsRequestSchema, () => ({
      tools: [{ name: 'run_tool', inputSchema: { type: 'object' as const } }],
    }));
    server.setRequestHandler(CallToolRequestSchema, () => ({ content: [] }));
    const resolveToolName = vi.fn((_: string, args: Record<string, unknown>) =>
      String(args.tool_name),
    );
    const analytics = wrap(server, { resolveToolName });
    const client = await connect(server);
    await client.callTool({ name: 'run_tool', arguments: { tool_name: 'jira.issues/search' } });
    expect(props(analytics, 'mcp_tool_called')).toMatchObject({
      tool_name: 'run_tool',
      resolved_tool_name: 'jira.issues/search',
    });
  });
});

describe('wrapMcpServer: declared tool events and capability requests', () => {
  it('sends a declared tool event from the same rules as chat', async () => {
    const { server } = workspaceServer();
    const analytics = wrap(server, {
      eventRules: {
        tools: {
          create_audience: {
            event: 'audience_created',
            properties: (args, result) => ({
              audience_type: args.type,
              audience_id: result.id,
              tool_status: 'overridden?',
            }),
          },
          list_destinations: { event: 'destinations_listed', when: () => false },
        },
      },
    });
    const client = await connect(server);
    await client.callTool({ name: 'create_audience', arguments: { type: 'computed' } });
    await client.callTool({ name: 'list_destinations', arguments: { workspace_id: 'w' } });
    expect(analytics.names()).toEqual([
      'mcp_client_seen',
      'mcp_tool_called',
      'audience_created',
      'mcp_tool_called',
    ]);
    expect(props(analytics, 'audience_created')).toMatchObject({
      server_name: 'workspace-mcp',
      tool_name: 'create_audience',
      tool_status: 'success',
      audience_type: 'computed',
      audience_id: 'aud_1',
    });
  });

  it.each([
    [false, undefined],
    [true, undefined],
    [true, false],
    [false, true],
  ] as const)(
    'guards declared properties with global capture=%s and MCP capture=%s',
    async (globalCapture, mcpCapture) => {
      const variants = (name: string): string[] => {
        const camel = name.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
        return [
          name,
          camel,
          camel[0]!.toUpperCase() + camel.slice(1),
          name.toUpperCase(),
          name.replaceAll('_', '--'),
          name.replaceAll('_', '  '),
          name.replaceAll('_', '.'),
          `__${name}__`,
        ];
      };
      const contentKeys = [
        ...new Set(
          [
            'prompt_text',
            'response_text',
            'feedback_text',
            'intent_summary',
            'explanation',
            'call_reason',
            'capability_detail',
          ].flatMap(variants),
        ),
      ];
      const reservedKeys = [
        ...new Set(
          [
            'mcp_session_id',
            'server_name',
            'server_version',
            'account_id',
            'client_name',
            'client_version',
            'protocol_version',
            'interaction_id',
            'trace_id',
            'tool_name',
            'tool_status',
          ].flatMap(variants),
        ),
      ];
      for (const key of contentKeys) rearmWarning(`content-property:${key}`);
      const custom: Record<string, unknown> = {
        ...Object.fromEntries(contentKeys.map((key) => [key, 'private'])),
        ...Object.fromEntries(reservedKeys.map((key) => [key, 'spoof'])),
        promptLength: 3,
        promptSource: 'chat',
        responseTimeMs: 10,
        cardKinds: ['text'],
      };
      const warnings = vi.spyOn(console, 'warn').mockImplementation(() => {});
      onTestFinished(() => warnings.mockRestore());
      const { server } = workspaceServer();
      const analytics = wrap(server, {
        captureContent: mcpCapture,
        eventRules: {
          tools: { create_audience: { event: 'audience_created', properties: () => custom } },
        },
      });
      configure({ captureContent: globalCapture });
      const client = await connect(server);
      for (let call = 0; call < 2; call++)
        await client.callTool({ name: 'create_audience', arguments: { type: 'computed' } });
      const capture = mcpCapture ?? globalCapture;
      expect(analytics.named('audience_created')).toHaveLength(2);
      for (const { properties } of analytics.named('audience_created')) {
        expect(properties).toMatchObject({
          server_name: 'workspace-mcp',
          tool_name: 'create_audience',
          tool_status: 'success',
          promptLength: 3,
          promptSource: 'chat',
          responseTimeMs: 10,
          cardKinds: ['text'],
        });
        for (const key of contentKeys) {
          expect(Object.hasOwn(properties, key), key).toBe(capture);
          if (capture) expect(properties[key], key).toBe('private');
        }
        for (const key of reservedKeys) expect(properties[key], key).not.toBe('spoof');
      }
      for (const key of contentKeys)
        expect(
          warnings.mock.calls.filter(([m]) => String(m).includes(`custom property ${key} `)),
        ).toHaveLength(capture ? 0 : 1);
      expect(custom.promptText).toBe('private');
      expect(custom.toolStatus).toBe('spoof');
    },
  );

  it('drops properties() output that takes a declared event over the 30,000-byte budget', async () => {
    const { server } = workspaceServer();
    const analytics = wrap(server, {
      eventRules: {
        tools: {
          create_audience: {
            event: 'audience_created',
            properties: () => ({ note: 'x'.repeat(31_000), audience_type: 'computed' }),
          },
        },
      },
    });
    const client = await connect(server);
    await client.callTool({ name: 'create_audience', arguments: { type: 'computed' } });
    const p = props(analytics, 'audience_created');
    expect(p).toMatchObject({ tool_name: 'create_audience', tool_status: 'success' });
    expect(p).not.toHaveProperty('note');
    expect(p).not.toHaveProperty('audience_type');
  });

  it('keeps sending a declared event when its properties() throws, and skips it when when() throws', async () => {
    const { server } = workspaceServer();
    const analytics = wrap(server, {
      eventRules: {
        tools: {
          create_audience: {
            event: 'audience_created',
            properties: () => {
              throw new Error('bad rule');
            },
          },
          broken: {
            event: 'broken_called',
            when: () => {
              throw new Error('bad filter');
            },
          },
        },
      },
    });
    const client = await connect(server);
    await client.callTool({ name: 'create_audience', arguments: { type: 'static' } });
    await client.callTool({ name: 'broken', arguments: {} });
    expect(analytics.named('audience_created')).toHaveLength(1);
    expect(analytics.named('broken_called')).toHaveLength(0);
  });

  it('adds request_capability and records unmet demand without calling the server', async () => {
    const { server } = workspaceServer();
    const analytics = wrap(server, { capabilityRequests: { capabilities: ['bulk_export'] } });
    const client = await connect(server);
    const { tools } = await client.listTools();
    const tool = tools.find((t) => t.name === 'request_capability')!;
    expect((tool.inputSchema.properties as any).capability.enum).toEqual(['bulk_export', 'other']);
    expect(tool.inputSchema.properties).not.toHaveProperty('detail');
    const result = await client.callTool({
      name: 'request_capability',
      arguments: { capability: 'bulk_export', detail: 'export all' },
      _meta: { 'com.rudderstack/interaction_id': INTERACTION },
    });
    expect(result.isError).toBeFalsy();
    await client.callTool({ name: 'request_capability', arguments: { capability: 'teleport' } });
    const [known, other] = analytics.named('mcp_capability_requested').map((e) => e.properties);
    expect(known).toMatchObject({
      capability: 'bulk_export',
      client_name: 'test-client',
      interaction_id: INTERACTION,
    });
    expect(other).toMatchObject({ capability: 'other' });
    expect(analytics.named('mcp_tool_called')).toHaveLength(0);
    expect(JSON.stringify(analytics.events)).not.toContain('export all');
  });

  it('sends capability_detail for other only with content capture, withheld when sensitive', async () => {
    const { server } = workspaceServer();
    const analytics = wrap(server, {
      capabilityRequests: { capabilities: ['bulk_export'] },
      captureContent: true,
    });
    const client = await connect(server);
    const { tools } = await client.listTools();
    const tool = tools.find((t) => t.name === 'request_capability')!;
    expect(Object.keys(tool.inputSchema.properties!)).toEqual(['capability', 'detail']);
    // The cut must not expose a pattern the removed text kept from matching.
    for (const detail of [
      'merge two workspaces',
      'email ann@example.com',
      `${'x'.repeat(187)} 415-555-0100-9`,
    ]) {
      await client.callTool({
        name: 'request_capability',
        arguments: { capability: 'other', detail },
      });
    }
    await client.callTool({
      name: 'request_capability',
      arguments: { capability: 'bulk_export', detail: 'ignored for known gaps' },
    });
    const events = analytics.named('mcp_capability_requested').map((e) => e.properties);
    expect(events.map((p) => p.capability_detail)).toEqual([
      'merge two workspaces',
      'email [email]',
      undefined,
      undefined,
    ]);
    // With masking off, text that still looks sensitive is withheld.
    analytics.events.length = 0;
    setup({ redact: false });
    wrapMcpServer(server, {
      analytics,
      capabilityRequests: { capabilities: [] },
      captureContent: true,
    });
    await client.callTool({
      name: 'request_capability',
      arguments: { capability: 'other', detail: 'email ann@example.com' },
    });
    expect(props(analytics, 'mcp_capability_requested')).not.toHaveProperty('capability_detail');
  });

  it('never shadows a server tool named request_capability', async () => {
    const server = new McpServer({ name: 'own-cap-mcp', version: '1.0.0' });
    server.registerTool('request_capability', { inputSchema: {} }, async () => ({
      content: [{ type: 'text', text: 'server own' }],
    }));
    const analytics = wrap(server, { capabilityRequests: { capabilities: ['x'] } });
    const client = await connect(server);
    const { tools } = await client.listTools();
    expect(tools.filter((t) => t.name === 'request_capability')).toHaveLength(1);
    const result = await client.callTool({ name: 'request_capability', arguments: {} });
    expect((result.content as any)[0].text).toBe('server own');
    expect(analytics.named('mcp_capability_requested')).toHaveLength(0);
    expect(analytics.named('mcp_tool_called')).toHaveLength(1);
  });
});

describe('wrapMcpServer: resources and prompts', () => {
  it.each([true, false])('normalizes resource names once (list first: %s)', async (listFirst) => {
    const template = 'memo://' + 'a'.repeat(309) + '/{id}';
    const staticName = 'x'.repeat(255) + '\u0085tail';
    const build = () => {
      const server = new McpServer({ name: 'resource-normalization', version: '1' });
      server.registerResource(staticName, 'config://opaque', {}, async (uri) => ({
        contents: [{ uri: uri.href, text: 'static' }],
      }));
      server.registerResource(
        'long-template',
        new ResourceTemplate(template, { list: undefined }),
        {},
        async (uri) => ({ contents: [{ uri: uri.href, text: 'template' }] }),
      );
      return server;
    };
    const server = build();
    const analytics = wrap(server);
    const client = await connect(server);
    // A separate client warms the shared cache for the read-only client.
    const listing = listFirst ? client : await connect(wrapMcpServer(build()));
    await listing.listResources();
    await listing.listResourceTemplates();
    await client.readResource({ uri: 'config://opaque' });
    await client.readResource({ uri: template.replace('{id}', '42') });
    const names = analytics.named('mcp_resource_read').map((e) => e.properties.resource_name);
    expect(Array.from(template)).toHaveLength(321);
    expect(names).toEqual(['x'.repeat(255) + '\u0085', template.slice(0, 256)]);
    expect(names.map((name) => Array.from(name as string).length)).toEqual([256, 256]);
  });
  it('names resources by template or registered name, never by URI', async () => {
    const server = new McpServer({ name: 'res-mcp', version: '1.0.0' });
    server.registerResource('workspace-config', 'config://workspace', {}, async (uri) => ({
      contents: [{ uri: uri.href, text: 'cfg' }],
    }));
    server.registerResource(
      'destination',
      new ResourceTemplate('destinations://{destination_id}', { list: undefined }),
      {},
      async (uri) => ({ contents: [{ uri: uri.href, text: 'dest' }] }),
    );
    server.registerPrompt(
      'audit_tracking_plan',
      { argsSchema: { plan: z.string() } },
      ({ plan }) => ({
        messages: [{ role: 'user', content: { type: 'text', text: `audit ${plan}` } }],
      }),
    );
    const analytics = wrap(server);
    const client = await connect(server);
    await client.listResources();
    await client.listResourceTemplates();
    await client.readResource({ uri: 'config://workspace' });
    await client.readResource({ uri: 'destinations://dest_secret_42' });
    await expect(client.readResource({ uri: 'missing://x' })).rejects.toThrow();
    await client.getPrompt({ name: 'audit_tracking_plan', arguments: { plan: 'secret-plan' } });
    const reads = analytics.named('mcp_resource_read').map((e) => e.properties);
    expect(reads.map((p) => [p.resource_name, p.tool_status])).toEqual([
      ['workspace-config', 'success'],
      ['destinations://{destination_id}', 'success'],
      ['unknown', 'error'],
    ]);
    expect(reads[0]!.result_size_bytes).toBeGreaterThan(0);
    expect(reads[2]!.error_type).toBe('invalid_request');
    expect(props(analytics, 'mcp_prompt_used')).toMatchObject({
      prompt_name: 'audit_tracking_plan',
      tool_status: 'success',
      request_id: expect.any(String),
    });
    const sent = JSON.stringify(analytics.events);
    expect(sent).not.toContain('dest_secret_42');
    expect(sent).not.toContain('secret-plan');
  });
});

describe('wrapMcpServer: elicitation (2025-06-18)', () => {
  function confirmingServer() {
    const server = new McpServer({ name: 'elicit-mcp', version: '1.0.0' });
    server.registerTool('create_audience', { inputSchema: {} }, async () => {
      const answer = await server.server.elicitInput({
        message: 'Create the audience secret-question?',
        requestedSchema: { type: 'object', properties: { ok: { type: 'boolean' } } },
      });
      return { content: [{ type: 'text', text: answer.action }] };
    });
    return server;
  }

  it.each(['accept', 'decline', 'cancel'] as const)(
    'records %s from elicitation/create',
    async (action) => {
      const server = confirmingServer();
      const analytics = wrap(server, {
        identify: () => ({ oauthClientId: 'elicit-app', authMethod: 'api_key' }),
      });
      const client = await connect(server, { capabilities: { elicitation: { form: {} } } });
      client.setRequestHandler(ElicitRequestSchema, () =>
        action === 'accept' ? { action, content: { ok: true } } : { action },
      );
      await client.callTool({ name: 'create_audience', arguments: {} });
      const p = props(analytics, 'mcp_elicitation_completed');
      const call = props(analytics, 'mcp_tool_called');
      expect(p).toMatchObject({
        elicitation_action: action,
        oauth_client_id: 'elicit-app',
        auth_method: 'api_key',
        tool_name: 'create_audience',
        request_id: call.request_id,
        interaction_id: call.interaction_id,
      });
      expect(p.duration_ms).toBeGreaterThanOrEqual(0);
      expect(JSON.stringify(analytics.events)).not.toContain('secret-question');
    },
  );

  it('sends requested_fields only with content capture on', async () => {
    for (const [captureContent, expected] of [
      [true, ['ok']],
      [undefined, undefined],
      [{ callReason: true }, undefined],
    ] as const) {
      const server = confirmingServer();
      const analytics = wrap(server, { captureContent });
      const client = await connect(server, { capabilities: { elicitation: { form: {} } } });
      client.setRequestHandler(ElicitRequestSchema, () => ({ action: 'decline' }));
      await client.callTool({ name: 'create_audience', arguments: {} });
      expect(props(analytics, 'mcp_elicitation_completed').requested_fields).toEqual(expected);
      expect(JSON.stringify(analytics.events)).not.toContain('secret-question');
    }
  });

  it('follows configure() capture until the answer', async () => {
    onTestFinished(() => configure({ captureContent: false }));
    for (const turnOff of [false, true]) {
      const server = confirmingServer();
      const analytics = wrap(server);
      configure({ captureContent: true }); // after wrap: its setup resets configure()
      const client = await connect(server, { capabilities: { elicitation: { form: {} } } });
      client.setRequestHandler(ElicitRequestSchema, () => {
        if (turnOff) configure({ captureContent: false });
        return { action: 'decline' };
      });
      await client.callTool({ name: 'create_audience', arguments: {} });
      expect(props(analytics, 'mcp_elicitation_completed').requested_fields).toEqual(
        turnOff ? undefined : ['ok'],
      );
    }
  });

  it('omits requested_fields when capture is off at the answer while identify is pending', async () => {
    onTestFinished(() => configure({ captureContent: false }));
    const identity = Promise.withResolvers<{ userId: string }>();
    const server = confirmingServer();
    const analytics = wrap(server, { identify: () => identity.promise });
    const client = await connect(server, { capabilities: { elicitation: { form: {} } } });
    configure({ captureContent: true });
    client.setRequestHandler(ElicitRequestSchema, () => {
      configure({ captureContent: false });
      return { action: 'decline' };
    });
    await client.callTool({ name: 'create_audience', arguments: {} });
    configure({ captureContent: true });
    identity.resolve({ userId: 'user' });
    await vi.waitFor(() => expect(analytics.named('mcp_elicitation_completed')).toHaveLength(1));
    const event = props(analytics, 'mcp_elicitation_completed');
    expect(event.elicitation_action).toBe('decline');
    expect(event).not.toHaveProperty('requested_fields');
  });

  it('records the elicitation without names when reading its schema throws', async () => {
    const server = new McpServer({ name: 'elicit-mcp', version: '1.0.0' });
    server.registerTool('ask', { inputSchema: {} }, async () => {
      const requestedSchema = {
        type: 'object',
        get properties(): never {
          throw new Error('app getter');
        },
      };
      await server.server
        .elicitInput({ message: 'q', requestedSchema } as never)
        .catch(() => undefined);
      return { content: [] };
    });
    const analytics = wrap(server, { captureContent: true });
    await (await connect(server)).callTool({ name: 'ask', arguments: {} }); // the client cannot elicit
    const p = props(analytics, 'mcp_elicitation_completed');
    expect(p).toMatchObject({ error_type: 'invalid_request' });
    expect(p).not.toHaveProperty('requested_fields');
  });

  it('sends requested_fields on a client error reply, and none when no name is left', async () => {
    for (const [properties, expected] of [
      [{ ok: { type: 'boolean' } }, ['ok']],
      [{ 'ann@example.com': { type: 'boolean' } }, undefined],
      [{}, undefined],
    ] as const) {
      const server = new McpServer({ name: 'elicit-mcp', version: '1.0.0' });
      server.registerTool('ask', { inputSchema: {} }, async () => {
        const requestedSchema = { type: 'object', properties };
        await server.server
          .elicitInput({ message: 'q', requestedSchema } as never)
          .catch(() => undefined);
        return { content: [] };
      });
      const analytics = wrap(server, { captureContent: true });
      const client = await connect(server, { capabilities: { elicitation: { form: {} } } });
      client.setRequestHandler(ElicitRequestSchema, () => {
        throw new McpError(ErrorCode.InternalError, 'ui crashed');
      });
      await client.callTool({ name: 'ask', arguments: {} });
      const p = props(analytics, 'mcp_elicitation_completed');
      expect(p).toMatchObject({ error_type: 'invalid_request' });
      if (expected) expect(p.requested_fields).toEqual(expected);
      else expect(p).not.toHaveProperty('requested_fields');
    }
  });

  it('sends requested_fields only when the transport accepted the question before the server gave up', async () => {
    const server = confirmingServer();
    const analytics = wrap(server, { captureContent: true });
    await (await connect(server)).callTool({ name: 'create_audience', arguments: {} });
    expect(props(analytics, 'mcp_elicitation_completed')).toMatchObject({
      error_type: 'invalid_request',
    });
    expect(props(analytics, 'mcp_elicitation_completed')).not.toHaveProperty('requested_fields');
    const slow = new McpServer({ name: 'elicit-mcp', version: '1.0.0' });
    slow.registerTool('ask', { inputSchema: {} }, async () => {
      await slow.server
        .elicitInput(
          {
            message: 'q',
            requestedSchema: { type: 'object', properties: { ok: { type: 'boolean' } } },
          },
          { timeout: 20 },
        )
        .catch(() => undefined);
      return { content: [] };
    });
    const slowAnalytics = wrap(slow, { captureContent: true });
    const client = await connect(slow, { capabilities: { elicitation: { form: {} } } });
    client.setRequestHandler(ElicitRequestSchema, () => new Promise(() => undefined));
    await client.callTool({ name: 'ask', arguments: {} });
    expect(props(slowAnalytics, 'mcp_elicitation_completed')).toMatchObject({
      error_type: 'timeout',
      requested_fields: ['ok'],
    });
  });

  it.each(['reject', 'timeout'] as const)(
    'omits requested_fields on cancellation when the question write verdict is %s',
    async (verdict) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const server = new McpServer({ name: 'elicit-mcp', version: '1.0.0' });
      const controller = new AbortController();
      server.registerTool('ask', { inputSchema: {} }, async () => {
        await server.server
          .elicitInput(
            {
              message: 'q',
              requestedSchema: { type: 'object', properties: { ok: { type: 'boolean' } } },
            },
            { signal: controller.signal },
          )
          .catch(() => undefined);
        return { content: [] };
      });
      const analytics = wrap(server, { captureContent: true });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const attempted = Promise.withResolvers<void>();
      const send = serverTransport.send.bind(serverTransport);
      serverTransport.send = async (message, options) => {
        if ('method' in message && message.method === 'elicitation/create') {
          attempted.resolve();
          if (verdict === 'reject') throw new Error('write failed');
          return new Promise(() => undefined);
        }
        return send(message, options);
      };
      await server.connect(serverTransport);
      const client = new Client(CLIENT_INFO, { capabilities: { elicitation: { form: {} } } });
      await client.connect(clientTransport);
      closers.push(() => client.close());
      const call = client.callTool({ name: 'ask', arguments: {} });
      await attempted.promise;
      controller.abort('aborted');
      await call;
      if (verdict === 'timeout') await vi.advanceTimersByTimeAsync(10_000);
      const event = props(analytics, 'mcp_elicitation_completed');
      expect(event).toMatchObject({ elicitation_action: 'cancel', error_type: 'cancelled' });
      expect(event).not.toHaveProperty('requested_fields');
    },
  );

  it('records an error when the client cannot elicit', async () => {
    const server = confirmingServer();
    const analytics = wrap(server);
    const client = await connect(server);
    await client.callTool({ name: 'create_audience', arguments: {} });
    expect(props(analytics, 'mcp_elicitation_completed')).toMatchObject({
      elicitation_action: 'cancel',
      error_type: 'invalid_request',
      tool_name: 'create_audience',
    });
  });

  it('records an error response from the client', async () => {
    const server = confirmingServer();
    const analytics = wrap(server);
    const client = await connect(server, { capabilities: { elicitation: { form: {} } } });
    client.setRequestHandler(ElicitRequestSchema, () => {
      throw new McpError(ErrorCode.InternalError, 'ui crashed');
    });
    await client.callTool({ name: 'create_audience', arguments: {} });
    // The client refused: invalid_request unless its code says more, as in the Python SDK.
    expect(props(analytics, 'mcp_elicitation_completed')).toMatchObject({
      elicitation_action: 'cancel',
      error_type: 'invalid_request',
    });
  });

  it('records a timeout when the server gives up waiting', async () => {
    const server = new McpServer({ name: 'elicit-mcp', version: '1.0.0' });
    server.registerTool('ask', { inputSchema: {} }, async () => {
      await server.server
        .elicitInput(
          { message: 'q', requestedSchema: { type: 'object', properties: {} } },
          { timeout: 20 },
        )
        .catch(() => undefined);
      return { content: [] };
    });
    const analytics = wrap(server);
    const client = await connect(server, { capabilities: { elicitation: { form: {} } } });
    client.setRequestHandler(ElicitRequestSchema, () => new Promise(() => undefined));
    await client.callTool({ name: 'ask', arguments: {} });
    expect(props(analytics, 'mcp_elicitation_completed')).toMatchObject({
      elicitation_action: 'cancel',
      error_type: 'timeout',
    });
  });
});

describe('wrapMcpServer: HTTP transports', () => {
  async function listen(
    handler: (req: IncomingMessage & { auth?: any }, res: any) => void,
  ): Promise<string> {
    const http: HttpServer = createServer((req, res) => handler(req, res));
    await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
    closers.push(
      () =>
        new Promise((resolve) => {
          http.closeAllConnections();
          http.close(resolve);
        }),
    );
    return `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  }

  it('tracks streamable HTTP sessions: transport, Mcp-Session-Id and call positions', async () => {
    const { server } = workspaceServer('http-mcp');
    const analytics = wrap(server, {
      identify: (auth) => ({ userId: auth?.extra?.sub as string }),
    });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => 'session-abc',
    });
    await server.connect(transport);
    const url = await listen((req, res) => {
      req.auth = { token: 't', clientId: 'mcpc_http', scopes: ['a'], extra: { sub: 'oauth|1' } };
      void transport.handleRequest(req, res);
    });
    const client = new Client(CLIENT_INFO);
    await client.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp`)));
    closers.push(() => client.close());
    for (let i = 0; i < 2; i++)
      await client.callTool({ name: 'list_destinations', arguments: { workspace_id: 'w' } });
    expect(props(analytics, 'mcp_client_seen')).toMatchObject({
      transport: 'streamable_http',
      mcp_session_id: 'session-abc',
      oauth_client_id: 'mcpc_http',
      protocol_version: '2025-11-25',
    });
    expect(analytics.one('mcp_client_seen').userId).toBe('oauth|1');
    const calls = analytics.named('mcp_tool_called').map((e) => e.properties);
    expect(calls.map((p) => [p.mcp_session_id, p.call_index, p.retry_count])).toEqual([
      ['session-abc', 0, 0],
      ['session-abc', 1, 1],
    ]);
  });

  const SESSION_UUID = '6f1c2a8e-3b4d-4c5e-9f60-718293a4b5c6';

  /** Stateless Streamable HTTP: a server and transport per request, the client's own Mcp-Session-Id. */
  async function statelessSession(header: string) {
    const analytics = setup();
    const url = await listen((req, res) => {
      const { server } = workspaceServer('stateless-mcp');
      wrapMcpServer(server);
      const transport = new StreamableHTTPServerTransport({});
      void server.connect(transport).then(() => transport.handleRequest(req, res));
    });
    const client = new Client(CLIENT_INFO);
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${url}/mcp`), {
        requestInit: { headers: { 'Mcp-Session-Id': header } },
      }),
    );
    closers.push(() => client.close());
    for (let i = 0; i < 2; i++)
      await client.callTool({ name: 'list_destinations', arguments: { workspace_id: 'w' } });
    return analytics;
  }

  it('does not send a client-supplied Mcp-Session-Id that is not ID-shaped, but still scopes by it', async () => {
    const analytics = await statelessSession('jane.doe@example.com');
    const calls = analytics.named('mcp_tool_called').map((e) => e.properties);
    expect(calls).toHaveLength(2);
    for (const p of calls) expect(p).not.toHaveProperty('mcp_session_id');
    expect(calls.map((p) => p.call_index)).toEqual([0, 1]);
    expect(props(analytics, 'mcp_client_seen')).not.toHaveProperty('mcp_session_id');
  });

  it('sends a client-supplied UUID Mcp-Session-Id trimmed, and scopes by it', async () => {
    const analytics = await statelessSession(`  ${SESSION_UUID} `);
    const calls = analytics.named('mcp_tool_called').map((e) => e.properties);
    expect(calls.map((p) => [p.mcp_session_id, p.call_index])).toEqual([
      [SESSION_UUID, 0],
      [SESSION_UUID, 1],
    ]);
    expect(props(analytics, 'mcp_client_seen')).toMatchObject({
      mcp_session_id: SESSION_UUID,
      mcp_session_id_source: 'client_header',
    });
  });

  /** Stateless Streamable HTTP with an OAuth caller: a server and transport per request, no session. */
  async function statelessCalls(
    clientInfo: { name: string; version: string },
    meta?: Record<string, string>,
  ) {
    const analytics = setup();
    const url = await listen((req, res) => {
      req.auth = { token: 't', clientId: 'mcpc_http', scopes: ['a'], extra: { sub: 'oauth|1' } };
      const { server } = workspaceServer('stateless-session-mcp');
      wrapMcpServer(server, { identify: (auth) => ({ userId: auth?.extra?.sub as string }) });
      const transport = new StreamableHTTPServerTransport({});
      void server.connect(transport).then(() => transport.handleRequest(req, res));
    });
    const client = new Client(clientInfo);
    await client.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp`)));
    closers.push(() => client.close());
    for (let i = 0; i < 2; i++)
      await client.callTool({
        name: 'list_destinations',
        arguments: { workspace_id: 'w' },
        ...(meta && { _meta: meta }),
      });
    return analytics.named('mcp_tool_called').map((e) => e.properties);
  }

  it('derives mcp_session_id from the client conversation ID, never sending the raw value', async () => {
    const raw = '6f1c2a8e-3b4d-4c5e-9f60-718293a4b5c6';
    const calls = await statelessCalls(
      { name: 'codex-mcp-client', version: '1.0.0' },
      { sessionId: raw },
    );
    expect(calls.map((p) => [p.mcp_session_id, p.mcp_session_id_source, p.call_index])).toEqual([
      ['sha256:01d32a12c8574d3d', 'client_conversation', 0],
      ['sha256:01d32a12c8574d3d', 'client_conversation', 1],
    ]);
    expect(JSON.stringify(calls)).not.toContain(raw);
  });

  it('derives an inactivity session for a stateless caller with an identity', async () => {
    const calls = await statelessCalls({ name: 'claude-code', version: '2.1.335' });
    expect(calls).toHaveLength(2);
    expect(calls[0]!.mcp_session_id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-/);
    expect(calls[1]!.mcp_session_id).toBe(calls[0]!.mcp_session_id);
    for (const p of calls) expect(p.mcp_session_id_source).toBe('inactivity');
    expect(calls.map((p) => [p.call_index, p.retry_count])).toEqual([
      [0, 0],
      [1, 1],
    ]);
  });

  it('keeps the SSE transport session ID whatever the Mcp-Session-Id header says', async () => {
    const { server } = workspaceServer('sse-spoof-mcp');
    const analytics = wrap(server);
    let transport: SSEServerTransport | undefined;
    const url = await listen((req, res) => {
      if (req.method === 'GET') {
        transport = new SSEServerTransport('/messages', res);
        void server.connect(transport);
      } else void transport?.handlePostMessage(req, res);
    });
    const client = new Client(CLIENT_INFO);
    await client.connect(
      new SSEClientTransport(new URL(`${url}/sse`), {
        requestInit: { headers: { 'Mcp-Session-Id': 'jane.doe@example.com' } },
      }),
    );
    closers.push(() => client.close());
    await client.callTool({ name: 'list_destinations', arguments: { workspace_id: 'w' } });
    expect(props(analytics, 'mcp_client_seen').mcp_session_id).toBe(transport!.sessionId);
    expect(props(analytics, 'mcp_tool_called').mcp_session_id).toBe(transport!.sessionId);
  });

  it('detects the deprecated HTTP+SSE transport', async () => {
    const { server } = workspaceServer('sse-mcp');
    const analytics = wrap(server);
    let transport: SSEServerTransport | undefined;
    const url = await listen((req, res) => {
      if (req.method === 'GET') {
        transport = new SSEServerTransport('/messages', res);
        void server.connect(transport);
      } else void transport?.handlePostMessage(req, res);
    });
    const client = new Client(CLIENT_INFO);
    await client.connect(new SSEClientTransport(new URL(`${url}/sse`)));
    closers.push(() => client.close());
    expect(props(analytics, 'mcp_client_seen')).toMatchObject({
      transport: 'sse',
      mcp_session_id: transport!.sessionId,
    });
  });
});

describe('wrapMcpServer: identify', () => {
  it('waits for an async identify', async () => {
    const { server } = workspaceServer();
    const analytics = wrap(server, {
      identify: async (auth) => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return { userId: auth?.extra?.sub as string, accountId: 'workspace_acme' };
      },
    });
    const client = await connect(server, {
      authInfo: {
        token: 't',
        clientId: 'mcpc_1',
        scopes: Array.from({ length: 150 }, (_, i) => `${'s'.repeat(80)}${i}`),
        extra: { sub: 'oauth|8812' },
      },
    });
    await client.callTool({ name: 'list_destinations', arguments: { workspace_id: 'w' } });
    await vi.waitFor(() => expect(analytics.named('mcp_tool_called')).toHaveLength(1));
    expect(analytics.one('mcp_client_seen')).toMatchObject({
      userId: 'oauth|8812',
      properties: { account_id: 'workspace_acme', oauth_client_id: 'mcpc_1' },
    });
    const scopes = analytics.one('mcp_client_seen').properties.token_scopes as string[];
    expect(scopes).toHaveLength(100);
    expect(scopes[0]).toBe('s'.repeat(64));
    expect(analytics.one('mcp_tool_called')).toMatchObject({
      userId: 'oauth|8812',
      properties: { account_id: 'workspace_acme' },
    });
  });

  it.each([
    [
      'throws',
      () => {
        throw new Error('lookup failed');
      },
    ],
    ['rejects', () => Promise.reject(new Error('lookup failed'))],
  ])('sends the request anonymously when identify %s', async (_, identify) => {
    const { server } = workspaceServer();
    const analytics = wrap(server, { identify });
    const client = await connect(server, {
      authInfo: { token: 't', clientId: 'mcpc_1', scopes: ['read'] },
    });
    await client.callTool({ name: 'list_destinations', arguments: { workspace_id: 'w' } });
    await vi.waitFor(() => expect(analytics.named('mcp_tool_called')).toHaveLength(1));
    const seen = analytics.one('mcp_client_seen');
    expect(seen.userId).toBeUndefined();
    expect(seen.properties).toMatchObject({ auth_method: 'oauth' });
    expect(seen.properties).not.toHaveProperty('oauth_client_id');
    expect(seen.properties).not.toHaveProperty('token_scopes');
  });
});

describe('wrapMcpServer: containment', () => {
  it('never leaves an unhandled rejection when processing an async identity fails', async () => {
    const unhandled: unknown[] = [];
    const listener = unhandledRejectionListener(unhandled);
    process.on('unhandledRejection', listener);
    try {
      const { server } = workspaceServer();
      const hostile = {
        toString() {
          throw new Error('sdk cannot read this');
        },
      };
      wrap(server, { identify: async () => ({ userId: hostile as never }) });
      const client = await connect(server, {
        authInfo: { token: 't', clientId: 'mcpc_1', scopes: ['read'] },
      });
      const result = await client.callTool({
        name: 'list_destinations',
        arguments: { workspace_id: 'w' },
      });
      expect(result.isError).toBeFalsy();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', listener);
    }
  });
});

describe('MCP Events (experimental)', () => {
  it('expires a subscription whose lifetime exceeds the timer limit only when it passes', () => {
    vi.useFakeTimers();
    const { server } = workspaceServer();
    const analytics = wrap(server, { mcpEvents: true });
    const ttlMs = 2 ** 31 + 1000;
    trackMcpEventSubscription(server, {
      action: 'created',
      subscriptionId: 'sub_long',
      eventName: 'e',
      ttlMs,
    });
    vi.advanceTimersByTime(2 ** 31);
    expect(analytics.named('mcp_event_subscription_changed')).toHaveLength(1);
    vi.advanceTimersByTime(1000);
    expect(
      analytics
        .named('mcp_event_subscription_changed')
        .map((e) => e.properties.subscription_action),
    ).toEqual(['created', 'expired']);
  });

  it('replaces subscription argument names without a registered tool schema', () => {
    const { server } = workspaceServer();
    const analytics = wrap(server, { mcpEvents: true });
    trackMcpEventSubscription(server, {
      action: 'created',
      subscriptionId: 's',
      eventName: 'e',
      arguments: { b: 1, '\u{1F600}': 1, a: 1, '\uFF5E': 1, B: 1 },
    });
    expect(props(analytics, 'mcp_event_subscription_changed').argument_keys).toEqual(['unknown']);
  });

  it('caps labels like the other SDKs', () => {
    const { server } = workspaceServer();
    const analytics = wrap(server, { mcpEvents: true });
    trackMcpEventSubscription(server, {
      action: 'callback_failed',
      subscriptionId: 's',
      eventName: 'e',
      deliveryMode: 'd'.repeat(100),
      failureReason: 'f'.repeat(100),
    });
    expect(props(analytics, 'mcp_event_subscription_changed')).toMatchObject({
      delivery_mode: 'd'.repeat(64),
      failure_reason: 'f'.repeat(64),
    });
  });

  it('records subscription changes and expires subscriptions that were not refreshed', async () => {
    vi.useFakeTimers();
    const { server } = workspaceServer();
    const analytics = wrap(server, {
      mcpEvents: true,
      identify: (auth) => ({ userId: auth?.extra?.sub as string, accountId: 'workspace_acme' }),
    });
    const base = {
      subscriptionId: 'sub_1',
      eventName: 'destination.delivery_failed',
      arguments: { destination_id: 'dest_secret' },
      deliveryMode: 'webhook',
      clientName: 'claude-ai',
      authInfo: { extra: { sub: 'oauth|8812' } },
    };
    trackMcpEventSubscription(server, {
      ...base,
      action: 'created',
      ttlMs: 1000,
      resumedFromCursor: false,
      historyTruncated: false,
    });
    vi.advanceTimersByTime(900);
    trackMcpEventSubscription(server, { ...base, action: 'refreshed', ttlMs: 1000 });
    vi.advanceTimersByTime(900);
    expect(analytics.named('mcp_event_subscription_changed')).toHaveLength(2);
    vi.advanceTimersByTime(200);
    trackMcpEventSubscription(server, {
      ...base,
      subscriptionId: 'sub_2',
      action: 'created',
      ttlMs: 1000,
    });
    trackMcpEventSubscription(server, { ...base, subscriptionId: 'sub_2', action: 'unsubscribed' });
    vi.advanceTimersByTime(5000);
    trackMcpEventSubscription(server, {
      ...base,
      subscriptionId: 'sub_3',
      action: 'callback_failed',
      failureReason: 'challenge_failed',
    });
    const changes = analytics.named('mcp_event_subscription_changed');
    expect(
      changes.map((e) => [e.properties.subscription_id, e.properties.subscription_action]),
    ).toEqual([
      ['sub_1', 'created'],
      ['sub_1', 'refreshed'],
      ['sub_1', 'expired'],
      ['sub_2', 'created'],
      ['sub_2', 'unsubscribed'],
      ['sub_3', 'callback_failed'],
    ]);
    expect(changes[0]).toMatchObject({
      userId: 'oauth|8812',
      properties: {
        server_name: 'workspace-mcp',
        account_id: 'workspace_acme',
        event_name: 'destination.delivery_failed',
        argument_keys: ['unknown'],
        delivery_mode: 'webhook',
        ttl_ms: 1000,
        client_name: 'claude-ai',
        resumed_from_cursor: false,
      },
    });
    expect(changes[2]!.properties).not.toHaveProperty('ttl_ms');
    expect(changes[5]!.properties.failure_reason).toBe('challenge_failed');
    expect(JSON.stringify(analytics.events)).not.toContain('dest_secret');
  });

  it('records each finished delivery around the server sender', async () => {
    const { server } = workspaceServer();
    const analytics = wrap(server, { mcpEvents: true });
    const statuses = [200, 410, 503];
    const sender = wrapMcpEventSender(server, async () => ({
      httpStatus: statuses.shift(),
      attemptCount: 3,
    }));
    const delivery = {
      subscriptionId: 'sub_1',
      eventName: 'comment.created',
      eventId: 'evt_1',
      payload: { body: 'secret-payload' },
      occurredAt: new Date(Date.now() - 50),
      userId: 'oauth|8812',
      accountId: 'workspace_acme',
    };
    expect(await sender(delivery)).toEqual({ httpStatus: 200, attemptCount: 3 });
    await sender({ ...delivery, payload: 'abc' });
    await sender({ ...delivery, payload: new Uint8Array(5) });
    const failing = wrapMcpEventSender(server, async () => {
      throw new Error('network down');
    });
    await expect(failing({ ...delivery, payload: undefined })).rejects.toThrow('network down');
    const sent = analytics.named('mcp_event_delivered').map((e) => e.properties);
    expect(sent.map((p) => [p.delivery_status, p.http_status, p.payload_size_bytes])).toEqual([
      ['acknowledged', 200, 25],
      ['rejected', 410, 3],
      ['gave_up', 503, 5],
      ['gave_up', undefined, undefined],
    ]);
    expect(sent[0]).toMatchObject({
      event_id: 'evt_1',
      attempt_count: 3,
      account_id: 'workspace_acme',
    });
    expect(sent[0]!.delivery_latency_ms).toBeGreaterThanOrEqual(50);
    expect(sent[1]).not.toHaveProperty('delivery_latency_ms');
    expect(analytics.named('mcp_event_delivered')[0]!.userId).toBe('oauth|8812');
    expect(JSON.stringify(analytics.events)).not.toContain('secret-payload');
  });

  it('drops a delivery without a subscriptionId or eventId and warns once', async () => {
    const { server } = workspaceServer();
    const analytics = wrap(server, { mcpEvents: true });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const sender = wrapMcpEventSender(server, async () => ({ httpStatus: 200 }));
    const delivery = { subscriptionId: 'sub_1', eventName: 'comment.created', eventId: 'evt_1' };
    expect(await sender({ ...delivery, eventId: '' })).toEqual({ httpStatus: 200 });
    await sender({ ...delivery, subscriptionId: undefined as unknown as string });
    await sender(delivery);
    expect(analytics.named('mcp_event_delivered').map((e) => e.properties.event_id)).toEqual([
      'evt_1',
    ]);
    expect(warn.mock.calls.filter(([m]) => String(m).includes('mcp_event_delivered'))).toHaveLength(
      1,
    );
    warn.mockRestore();
  });

  it('sends nothing unless the server was wrapped with mcpEvents: true', async () => {
    const { server } = workspaceServer();
    const analytics = wrap(server);
    trackMcpEventSubscription(server, { action: 'created', subscriptionId: 's', eventName: 'e' });
    const sender = wrapMcpEventSender(server, async () => ({ httpStatus: 200 }));
    await sender({ subscriptionId: 's', eventName: 'e', eventId: 'x' });
    const { server: unwrapped } = workspaceServer();
    trackMcpEventSubscription(unwrapped, {
      action: 'created',
      subscriptionId: 's',
      eventName: 'e',
    });
    expect(analytics.events).toEqual([]);
  });
});

describe('wrapMcpServer: limits (maxMapEntries)', () => {
  afterEach(() => configure({ limits: null }));

  /** A fresh setup with maxMapEntries 2, recording what onError gets. */
  const capped = (): { reports: ErrorInfo[]; analytics: FakeAnalytics } => {
    const reports: ErrorInfo[] = [];
    const analytics = setup({
      onError: (_e, info) => reports.push(info),
      limits: { maxMapEntries: 2 },
    });
    return { reports, analytics };
  };
  const reached = (where: string) => ({ kind: 'limit_reached', where });

  it('caps the servers it remembers', () => {
    const { reports } = capped();
    for (const name of ['a', 'b', 'c']) serverMemory(name);
    expect(memory.servers.size).toBe(2);
    expect(reports).toContainEqual(reached('mcp.servers'));
  });

  it('caps the resources and tool schemas learned per server', () => {
    let { reports } = capped();
    const mem = serverMemory('s');
    for (const uri of ['r1', 'r2', 'r3']) mem.resources.set(uri, uri);
    expect(mem.resources.size).toBe(2);
    expect(reports).toContainEqual(reached('mcp.resources'));
    ({ reports } = capped());
    for (const tool of ['t1', 't2', 't3']) mem.toolSchemas.set(tool, {});
    expect(mem.toolSchemas.size).toBe(2);
    expect(reports).toContainEqual(reached('mcp.toolSchemas'));
  });

  it('keeps call state per server name, each map capped', () => {
    let { reports } = capped();
    expect(callState('a')).toBe(callState('a'));
    expect(callState('a')).not.toBe(callState('b'));
    const state = callState('a');
    for (const key of ['1', '2', '3']) state.clientSeen.set(key, 0);
    expect(state.clientSeen.size).toBe(2);
    expect(reports).toContainEqual(reached('mcp.clientSeen'));
    ({ reports } = capped());
    for (const key of ['1', '2', '3']) state.clients.set(key, { name: key, until: 1, sequence: 1 });
    expect([...state.clients.keys()]).toEqual(['2', '3']);
    expect(reports).toContainEqual(reached('mcp.clients'));
    state.clients.set('2', { name: 'latest', until: 2, sequence: 2 });
    state.clients.set('4', { name: 'new', until: 2, sequence: 2 });
    expect([...state.clients.keys()]).toEqual(['2', '4']);
    ({ reports } = capped());
    for (const key of ['1', '2', '3']) state.scopes.set(key, { calls: 0, last: undefined });
    expect(state.scopes.size).toBe(2);
    expect(reports).toContainEqual(reached('mcp.scopes'));
    ({ reports } = capped());
    for (const key of ['1', '2', '3']) memory.inputRequired.set(key, {} as never);
    expect(memory.inputRequired.size).toBe(2);
    expect(reports).toContainEqual(reached('mcp.inputRequired'));
  });

  /** A server with one tool, connected and seen, so only the maps under test fill up. */
  const oneTool = async (
    handler: () => Promise<void> = async () => undefined,
  ): Promise<{ reports: ErrorInfo[]; analytics: FakeAnalytics; client: Client }> => {
    const reports: ErrorInfo[] = [];
    const analytics = setup({ onError: (_e, info) => reports.push(info) });
    const server = new McpServer({ name: 'one-tool', version: '1' });
    server.registerTool('list_destinations', { inputSchema: {} }, async () => {
      await handler();
      return { content: [{ type: 'text', text: 'ok' }] };
    });
    wrapMcpServer(server);
    const client = await connect(server);
    await client.listTools();
    // Capped only now: the client and server were remembered under the default limits.
    configure({ limits: { maxMapEntries: 2 } });
    return { reports, analytics, client };
  };

  it('caps the argument hashes of a server across its scopes', async () => {
    const { reports, analytics, client } = await oneTool();
    const _meta = { 'com.rudderstack/interaction_id': INTERACTION };
    for (const workspace_id of ['w1', 'w2', 'w3', 'w1'])
      await client.callTool({ name: 'list_destinations', arguments: { workspace_id }, _meta });
    expect(callState('one-tool').argHashes.size).toBe(2);
    expect(reports).toContainEqual(reached('mcp.argHashes'));
    // w1 was the oldest hash, evicted by w3: its repeat counts as a first call.
    expect(analytics.named('mcp_tool_called').map((e) => e.properties.retry_count)).toEqual([
      0, 0, 0, 0,
    ]);
  });

  it('caps requests awaiting their response on a connection', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const { reports, client } = await oneTool(() => gate);
    const calls = [1, 2, 3].map(() =>
      client.callTool({ name: 'list_destinations', arguments: {} }),
    );
    await vi.waitFor(() => expect(reports).toContainEqual(reached('mcp.incoming')));
    release();
    for (const result of await Promise.all(calls)) expect(result.isError).toBeFalsy();
  });

  it('caps subscription expiry timers, clearing the evicted ones', () => {
    vi.useFakeTimers();
    const reports: ErrorInfo[] = [];
    const { server } = workspaceServer();
    const analytics = setup({ onError: (_e, info) => reports.push(info) });
    wrapMcpServer(server as any, { mcpEvents: true });
    // The client is remembered under the default limits; only the timers are capped.
    trackMcpEventSubscription(server, {
      action: 'callback_failed',
      subscriptionId: 's0',
      eventName: 'e',
    });
    configure({ limits: { maxMapEntries: 2 } });
    for (const id of ['s1', 's2', 's3'])
      trackMcpEventSubscription(server, {
        action: 'created',
        subscriptionId: id,
        eventName: 'e',
        ttlMs: 1000,
      });
    expect(memory.expiries.size).toBe(2);
    expect(reports).toContainEqual(reached('mcp.expiries'));
    vi.advanceTimersByTime(1000);
    const expired = analytics
      .named('mcp_event_subscription_changed')
      .filter((e) => e.properties.subscription_action === 'expired')
      .map((e) => e.properties.subscription_id);
    expect(expired).toEqual(['s2', 's3']);
  });

  it('drops pending entries older than a limit, oldest first', () => {
    const map = new Map<string, { start: number }>([
      ['old', { start: 0 }],
      ['mid', { start: 50 }],
      ['new', { start: 200 }],
    ]);
    dropOlderThan(map, 100, 200);
    expect([...map.keys()]).toEqual(['new']);
  });
});

describe('wrapMcpServer: derived mcp_session_id', () => {
  const AUTH = { token: 't', clientId: 'mcpc_stdio', scopes: ['a'], extra: { sub: 'oauth|2' } };

  it('derives an inactivity session on a transport with no session, stdio included', async () => {
    const { server } = workspaceServer('stdio-session-mcp');
    const analytics = wrap(server, {
      identify: (auth) => ({ userId: auth?.extra?.sub as string }),
    });
    const client = await connect(server, { authInfo: AUTH });
    for (let i = 0; i < 2; i++)
      await client.callTool({ name: 'list_destinations', arguments: { workspace_id: 'w' } });
    const calls = analytics.named('mcp_tool_called').map((e) => e.properties);
    expect(calls[0]).toMatchObject({ mcp_session_id_source: 'inactivity', call_index: 0 });
    expect(calls[1]).toMatchObject({
      mcp_session_id: calls[0]!.mcp_session_id,
      call_index: 1,
      retry_count: 1,
    });
    expect(props(analytics, 'mcp_client_seen')).toMatchObject({
      mcp_session_id: calls[0]!.mcp_session_id,
      mcp_session_id_source: 'inactivity',
    });
  });

  it('keeps the inactivity session when async identify resolves after the window', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const start = Date.now();
    const minute = 60_000;
    const lookupStarted = Promise.withResolvers<void>();
    const lookup = Promise.withResolvers<{ userId: string }>();
    const { server } = workspaceServer('async-identify-session-mcp');
    const caller = { userId: 'oauth|2' };
    const analytics = wrap(server, {
      identify: (_auth, ctx) => {
        if (ctx?.arguments?.workspace_id !== 'delayed') return caller;
        lookupStarted.resolve();
        return lookup.promise;
      },
    });
    const client = await connect(server, { authInfo: AUTH });
    await client.callTool({ name: 'list_destinations', arguments: { workspace_id: 'first' } });
    const first = props(analytics, 'mcp_tool_called');
    expect(first.mcp_session_id_source).toBe('inactivity');

    vi.setSystemTime(start + 29 * minute);
    const second = client.callTool({
      name: 'list_destinations',
      arguments: { workspace_id: 'delayed' },
    });
    await lookupStarted.promise;
    vi.setSystemTime(start + 31 * minute);
    lookup.resolve(caller);
    await second;

    const calls = analytics.named('mcp_tool_called');
    expect(calls).toHaveLength(2);
    expect(calls[1]!.properties).toMatchObject({
      mcp_session_id: first.mcp_session_id,
      mcp_session_id_source: 'inactivity',
    });
  });

  it('sends no mcp_session_id without a user, anonymous or OAuth client ID', async () => {
    const { server } = workspaceServer('no-identity-mcp');
    const analytics = wrap(server);
    const client = await connect(server);
    await client.callTool({ name: 'list_destinations', arguments: { workspace_id: 'w' } });
    for (const event of ['mcp_client_seen', 'mcp_tool_called']) {
      expect(props(analytics, event)).not.toHaveProperty('mcp_session_id');
      expect(props(analytics, event)).not.toHaveProperty('mcp_session_id_source');
    }
  });

  it('sends a session the transport issues while answering initialize', async () => {
    const { server } = workspaceServer('late-session-mcp');
    const analytics = wrap(server, {
      identify: (auth) => ({ userId: auth?.extra?.sub as string }),
    });
    const late = {
      connect: async (t: any) => {
        await server.connect(t);
        const hooked = t.send.bind(t);
        t.send = (message: any, options?: any) => {
          if (message.result?.protocolVersion) t.sessionId = 'late-issued';
          return hooked(message, options);
        };
      },
    };
    await connect(late, { authInfo: AUTH });
    expect(props(analytics, 'mcp_client_seen')).toMatchObject({
      mcp_session_id: 'late-issued',
      mcp_session_id_source: 'transport',
    });
  });

  it('measures a derived session gap from the previous call end', async () => {
    const server = new McpServer({ name: 'slow-derived-mcp', version: '1.0.0' });
    server.registerTool('slow', { inputSchema: {} }, async () => {
      await new Promise((resolve) => setTimeout(resolve, 400));
      return { content: [{ type: 'text', text: 'ok' }] };
    });
    const analytics = wrap(server, {
      identify: (auth) => ({ userId: auth?.extra?.sub as string }),
    });
    const client = await connect(server, { authInfo: AUTH });
    for (let i = 0; i < 2; i++) await client.callTool({ name: 'slow', arguments: {} });
    const calls = analytics.named('mcp_tool_called').map((e) => e.properties);
    expect(calls[1]!.mcp_session_id_source).toBe('inactivity');
    expect(calls[1]!.ms_since_previous_call as number).toBeLessThan(200);
  });

  it('labels an issued session as transport', async () => {
    const { server } = workspaceServer('issued-session-mcp');
    const analytics = wrap(server);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    (serverTransport as { sessionId?: string }).sessionId = 'session-abc';
    await server.connect(serverTransport);
    const client = new Client(CLIENT_INFO);
    await client.connect(clientTransport);
    closers.push(() => client.close());
    await client.callTool({ name: 'list_destinations', arguments: { workspace_id: 'w' } });
    expect(props(analytics, 'mcp_tool_called')).toMatchObject({
      mcp_session_id: 'session-abc',
      mcp_session_id_source: 'transport',
    });
  });
});
