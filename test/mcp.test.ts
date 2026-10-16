import { createServer, type IncomingMessage, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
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
  ElicitRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
} from '@modelcontextprotocol/sdk/types.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { resetMcpMemory } from '../src/mcp/memory.ts';
import {
  trackMcpEventSubscription,
  wrapMcpEventSender,
  wrapMcpServer,
  type McpAuthInfo,
  type WrapMcpServerOptions,
} from '../src/mcp/index.ts';
import { checkedClient, setup, type FakeAnalytics } from './helpers.ts';

/* eslint-disable @typescript-eslint/no-explicit-any */
/* eslint-disable @typescript-eslint/no-deprecated -- the low-level Server and HTTP+SSE are covered on purpose */

const CLIENT_INFO = { name: 'test-client', title: 'Test Client', version: '1.2.3' };
const TRACEPARENT = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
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

/**
 * A stateless 2026-07-28 client simulated at the transport layer: no initialize, every request
 * carries the `io.modelcontextprotocol/*` envelope in `_meta` (`@modelcontextprotocol/sdk` 1.x has
 * no 2026-07-28 client).
 */
async function statelessClient(
  server: { connect(t: any): Promise<void> },
  authInfo?: McpAuthInfo,
): Promise<
  (method: string, params?: Record<string, any>, meta?: Record<string, unknown>) => Promise<any>
> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const waiting = new Map<number, (message: any) => void>();
  clientTransport.onmessage = (message: any) => waiting.get(message.id)?.(message);
  await clientTransport.start();
  await server.connect(serverTransport);
  closers.push(() => clientTransport.close());
  let id = 100;
  return (method, params = {}, meta = {}) => {
    const requestId = ++id;
    const response = new Promise<any>((resolve) => waiting.set(requestId, resolve));
    void clientTransport.send(
      {
        jsonrpc: '2.0',
        id: requestId,
        method,
        params: {
          ...params,
          _meta: {
            'io.modelcontextprotocol/protocolVersion': '2026-07-28',
            'io.modelcontextprotocol/clientInfo': {
              name: 'claude-ai',
              title: 'Claude',
              version: '0.9.2',
            },
            'io.modelcontextprotocol/clientCapabilities': { elicitation: {} },
            ...meta,
          },
        },
      },
      { authInfo } as any,
    );
    return response;
  };
}

function wrap(server: object, options: WrapMcpServerOptions = {}): FakeAnalytics {
  const analytics = setup();
  wrapMcpServer(server as any, options);
  return analytics;
}

const props = (analytics: FakeAnalytics, name: string) => analytics.one(name).properties;

describe('wrapMcpServer: clients', () => {
  it('sends mcp_client_seen once per client at initialize (2025-06-18)', async () => {
    const { server } = workspaceServer();
    const analytics = wrap(server);
    const first = await connect(server, { capabilities: { elicitation: {}, roots: {} } });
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
    const _meta = { 'com.rudderstack/interaction_id': 'int_shared' };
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
    const _meta = { 'com.rudderstack/interaction_id': 'int_shared' };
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
    const _meta = { 'com.rudderstack/interaction_id': 'int_shared' };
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
      argument_keys: ['workspace_id', 'page_size'],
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
      'com.rudderstack/interaction_id': 'int_1',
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
      interaction_id: 'int_1',
      trace_id: '4bf92f3577b34da6a3ce929d0e0e4736',
      progress_requested: true,
    });
    expect(JSON.stringify(analytics.events)).not.toContain('never-copied');
  });

  it('falls back to com.rudderstack/trace_id and caps opaque _meta values', async () => {
    const { server } = workspaceServer();
    const analytics = wrap(server);
    const client = await connect(server);
    await client.callTool({
      name: 'list_destinations',
      arguments: { workspace_id: 'w' },
      _meta: {
        traceparent: '00-00000000000000000000000000000000-00f067aa0ba902b7-01',
        'com.rudderstack/trace_id': 'lf-trace-1',
        'com.rudderstack/interaction_id': 'x'.repeat(1000),
      },
    });
    const p = props(analytics, 'mcp_tool_called');
    expect(p.trace_id).toBe('lf-trace-1');
    expect(p.interaction_id).toBe('x'.repeat(256));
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

  it('names the arguments that failed schema validation, never their values', async () => {
    const { server } = workspaceServer();
    const analytics = wrap(server);
    const client = await connect(server);
    await client.listTools();
    await client.callTool({
      name: 'list_destinations',
      arguments: { page_size: 'many-secret' },
    });
    expect(props(analytics, 'mcp_tool_called')).toMatchObject({
      tool_status: 'error',
      is_error_result: true,
      error_type: 'invalid_request',
      invalid_arguments: ['workspace_id', 'page_size'],
      argument_keys: ['page_size'],
    });
    expect(JSON.stringify(analytics.events)).not.toContain('many-secret');
  });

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

  it('caps names and lists read off the wire', async () => {
    const server = new Server(
      { name: 'low-mcp', version: '2.0.0' },
      { capabilities: { tools: {} } },
    );
    server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [] }));
    server.setRequestHandler(CallToolRequestSchema, () => ({ content: [] }));
    const analytics = wrap(server);
    const call = await statelessClient(server);
    const many = Object.fromEntries(
      Array.from({ length: 150 }, (_, i) => [`${'k'.repeat(80)}${i}`, {}]),
    );
    await call(
      'tools/call',
      { name: 't'.repeat(300), arguments: many },
      {
        'io.modelcontextprotocol/clientInfo': { name: ` ${'c'.repeat(300)} `, version: '1' },
        'io.modelcontextprotocol/clientCapabilities': { ...many, sampling: null },
      },
    );
    const seen = props(analytics, 'mcp_client_seen');
    expect(seen.client_name).toBe('c'.repeat(256));
    expect(seen.client_capabilities).toHaveLength(100);
    expect((seen.client_capabilities as string[]).every((c) => c.length === 64)).toBe(true);
    const called = props(analytics, 'mcp_tool_called');
    expect(called.tool_name).toBe('t'.repeat(256));
    expect(called.argument_keys).toHaveLength(100);
    expect((called.argument_keys as string[])[0]).toBe('k'.repeat(64));
  });

  it('forgets argument hashes past 1,000 per scope', async () => {
    const { server } = workspaceServer();
    const analytics = wrap(server);
    const client = await connect(server);
    const _meta = { 'com.rudderstack/interaction_id': 'int_hashes' };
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
    const analytics = wrap(server);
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
      tool_name: 'nope',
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
    wrapMcpServer(server, { analytics: global });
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

  it('sends call_reason only with content capture, masked and capped', async () => {
    const { server } = workspaceServer();
    const analytics = wrap(server, { captureContent: true });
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
  });

  it('leaves a tool that defines request_context itself alone', async () => {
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
    const analytics = wrap(server);
    const client = await connect(server);
    const { tools } = await client.listTools();
    expect((tools[0]!.inputSchema.properties as any).request_context.type).toBe('string');
    await client.callTool({ name: 'search', arguments: { request_context: 'mine' } });
    expect(seen).toEqual([{ request_context: 'mine' }]);
    expect(props(analytics, 'mcp_tool_called').argument_keys).toEqual(['request_context']);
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
      _meta: { 'com.rudderstack/interaction_id': 'int_9' },
    });
    expect(result.isError).toBeFalsy();
    await client.callTool({ name: 'request_capability', arguments: { capability: 'teleport' } });
    const [known, other] = analytics.named('mcp_capability_requested').map((e) => e.properties);
    expect(known).toMatchObject({
      capability: 'bulk_export',
      client_name: 'test-client',
      interaction_id: 'int_9',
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
    for (const detail of ['merge two workspaces', 'email ann@example.com']) {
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
      const analytics = wrap(server);
      const client = await connect(server, { capabilities: { elicitation: { form: {} } } });
      client.setRequestHandler(ElicitRequestSchema, () =>
        action === 'accept' ? { action, content: { ok: true } } : { action },
      );
      await client.callTool({ name: 'create_audience', arguments: {} });
      const p = props(analytics, 'mcp_elicitation_completed');
      const call = props(analytics, 'mcp_tool_called');
      expect(p).toMatchObject({
        elicitation_action: action,
        tool_name: 'create_audience',
        request_id: call.request_id,
        interaction_id: call.interaction_id,
      });
      expect(p.duration_ms).toBeGreaterThanOrEqual(0);
      expect(JSON.stringify(analytics.events)).not.toContain('secret-question');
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

describe('wrapMcpServer: stateless 2026-07-28 (simulated _meta envelope)', () => {
  /**
   * A low-level server whose tool first asks for confirmation with an input_required result.
   * The 1.x SDK strips `inputResponses` from the params a handler sees, so it answers by turn.
   */
  function inputRequiredServer() {
    let turn = 0;
    const server = new Server(
      { name: 'stateless-mcp', version: '3.0.0' },
      { capabilities: { tools: {} } },
    );
    server.setRequestHandler(ListToolsRequestSchema, () => ({
      tools: [
        {
          name: 'delete_source',
          inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
        },
      ],
    }));
    server.setRequestHandler(CallToolRequestSchema, () => {
      if (turn++ % 2 === 0)
        return {
          resultType: 'input_required',
          inputRequests: {
            confirm: {
              method: 'elicitation/create',
              params: { message: 'Delete secret-source?', requestedSchema: { type: 'object' } },
            },
          },
          requestState: 'state-1',
        };
      return { content: [{ type: 'text', text: 'answered' }] };
    });
    return server;
  }

  it('reads client details per request and reports the client once per window', async () => {
    const { server } = workspaceServer();
    const analytics = wrap(server);
    const request = await statelessClient(server, { clientId: 'mcpc_1', scopes: ['read'] });
    await request('tools/list');
    const response = await request('tools/call', {
      name: 'list_destinations',
      arguments: { workspace_id: 'w' },
    });
    expect(response.result.structuredContent.items).toEqual(['a', 'b']);
    expect(analytics.names()).toEqual(['mcp_client_seen', 'mcp_tool_called']);
    expect(props(analytics, 'mcp_client_seen')).toMatchObject({
      client_name: 'claude-ai',
      client_title: 'Claude',
      client_version: '0.9.2',
      client_capabilities: ['elicitation'],
      protocol_version: '2026-07-28',
      oauth_client_id: 'mcpc_1',
      token_scopes: ['read'],
      auth_method: 'oauth',
    });
    const p = props(analytics, 'mcp_tool_called');
    expect(p).toMatchObject({
      client_name: 'claude-ai',
      client_version: '0.9.2',
      protocol_version: '2026-07-28',
    });
    expect(p).not.toHaveProperty('mcp_session_id');
  });

  it('records an input_required elicitation answered by the retry', async () => {
    const server = inputRequiredServer();
    const analytics = wrap(server);
    const request = await statelessClient(server);
    const meta = { 'com.rudderstack/interaction_id': 'int_2026' };
    const first = await request(
      'tools/call',
      { name: 'delete_source', arguments: { id: 's1' } },
      meta,
    );
    expect(first.result.resultType).toBe('input_required');
    expect(analytics.named('mcp_tool_called')).toHaveLength(0);
    const retry = await request(
      'tools/call',
      {
        name: 'delete_source',
        arguments: { id: 's1' },
        inputResponses: { confirm: { action: 'decline' } },
        requestState: 'state-1',
      },
      meta,
    );
    expect(retry.result.content[0].text).toBe('answered');
    expect(props(analytics, 'mcp_elicitation_completed')).toMatchObject({
      elicitation_action: 'decline',
      tool_name: 'delete_source',
      request_id: String(first.id),
      interaction_id: 'int_2026',
      protocol_version: '2026-07-28',
    });
    expect(props(analytics, 'mcp_elicitation_completed').duration_ms).toBeGreaterThanOrEqual(0);
    // The retry is the same call answering a question, not a retry of a failed one.
    expect(props(analytics, 'mcp_tool_called')).toMatchObject({
      request_id: String(retry.id),
      tool_status: 'success',
      call_index: 1,
    });
    expect(props(analytics, 'mcp_tool_called')).not.toHaveProperty('retry_count');
    expect(JSON.stringify(analytics.events)).not.toContain('secret-source');
  });

  it('matches a retry without requestState by client, user and tool', async () => {
    const server = inputRequiredServer();
    let turn = 0;
    server.setRequestHandler(CallToolRequestSchema, () =>
      turn++ > 0
        ? { content: [] }
        : ({
            resultType: 'input_required',
            inputRequests: {
              confirm: { method: 'elicitation/create', params: {} },
              roots: { method: 'roots/list', params: {} },
            },
          } as any),
    );
    const analytics = wrap(server);
    const request = await statelessClient(server);
    const first = await request('tools/call', { name: 'delete_source', arguments: {} });
    await request('tools/call', {
      name: 'delete_source',
      arguments: {},
      inputResponses: { confirm: { action: 'accept', content: {} }, roots: { roots: [] } },
    });
    expect(props(analytics, 'mcp_elicitation_completed')).toMatchObject({
      elicitation_action: 'accept',
      request_id: String(first.id),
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
    await server.connect(transport as any);
    const url = await listen((req, res) => {
      req.auth = { token: 't', clientId: 'mcpc_http', scopes: ['a'], extra: { sub: 'oauth|1' } };
      void transport.handleRequest(req, res);
    });
    const client = new Client(CLIENT_INFO);
    await client.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp`)) as any);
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
        argument_keys: ['destination_id'],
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
