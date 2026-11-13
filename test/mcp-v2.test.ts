import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { PassThrough } from 'node:stream';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import {
  InMemoryTransport,
  McpServer,
  ProtocolError,
  ProtocolErrorCode,
  ReadBuffer,
  ResourceTemplate,
  Server,
  WebStandardStreamableHTTPServerTransport,
  createMcpHandler,
  inputRequired,
  serializeMessage,
  type AuthInfo,
  type JSONRPCMessage,
  type Transport,
} from '@modelcontextprotocol/server';
import { StdioServerTransport, serveStdio } from '@modelcontextprotocol/server/stdio';
import { McpServer as V1McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  trackMcpEventSubscription,
  wrapMcpServer,
  type WrapMcpServerOptions,
} from '../src/mcp/index.ts';
import { resetMcpMemory, serverMemory } from '../src/mcp/memory.ts';
import { setup, type FakeAnalytics } from './helpers.ts';

/* eslint-disable @typescript-eslint/no-explicit-any */
/* eslint-disable @typescript-eslint/no-deprecated -- the low-level Server is covered on purpose */

// Real servers of `@modelcontextprotocol/server` (2.x) and real clients of
// `@modelcontextprotocol/client`, on both protocol revisions the SDK line serves.
const LEGACY = '2025-06-18';
const MODERN = '2026-07-28';
type Revision = typeof LEGACY | typeof MODERN;

const CLIENT_INFO = { name: 'test-client', title: 'Test Client', version: '1.2.3' };
const TRACEPARENT = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
const closers: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close().catch(() => undefined)));
  resetMcpMemory();
  vi.useRealTimers();
});

/** A 2.x McpServer with the tools, resources and prompts the tests call. */
function workspaceServer(name = 'workspace-mcp'): McpServer {
  const server = new McpServer({ name, version: '2.4.0' });
  server.registerTool(
    'list_destinations',
    {
      description: 'Lists destinations',
      inputSchema: z.object({ workspace_id: z.string(), page_size: z.number().int().optional() }),
    },
    async () => ({
      content: [{ type: 'text', text: 'two destinations, secret-result-value' }],
      structuredContent: { items: ['a', 'b'], nextCursor: 'page-2' },
    }),
  );
  server.registerTool(
    'create_audience',
    { inputSchema: z.object({ type: z.enum(['computed', 'static']) }) },
    async (args) => ({
      content: [{ type: 'text', text: JSON.stringify({ id: 'aud_1', type: args.type }) }],
    }),
  );
  server.registerTool('broken', { inputSchema: z.object({}) }, async () => {
    throw new Error('downstream exploded');
  });
  // Serves both revisions: an input_required result, answered by the client's retry (2026-07-28)
  // or by the SDK's elicitation/create round trip (2025-06-18).
  server.registerTool('delete_source', { inputSchema: z.object({}) }, async (_args, ctx) => {
    const answer = ctx.mcpReq.inputResponses?.confirm as { action?: string } | undefined;
    if (!answer)
      return inputRequired({
        inputRequests: {
          confirm: inputRequired.elicit({
            message: 'Delete secret-source?',
            requestedSchema: { type: 'object', properties: { ok: { type: 'boolean' } } },
          }),
        },
        requestState: 'state-1',
      });
    return { content: [{ type: 'text', text: answer.action ?? 'none' }] };
  });
  // The same, without request state: its retry is matched by client, user and tool.
  server.registerTool('confirm', { inputSchema: z.object({}) }, async (_args, ctx) => {
    const answer = ctx.mcpReq.inputResponses?.ok as { action?: string } | undefined;
    if (!answer)
      return inputRequired({
        inputRequests: {
          ok: inputRequired.elicit({
            message: 'Sure?',
            requestedSchema: { type: 'object', properties: {} },
          }),
        },
      });
    return { content: [{ type: 'text', text: answer.action ?? 'none' }] };
  });
  server.registerTool('slow', { inputSchema: z.object({}) }, async (_args, ctx) => {
    await new Promise((resolve) => ctx.mcpReq.signal.addEventListener('abort', resolve));
    return { content: [] };
  });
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
    { argsSchema: z.object({ plan: z.string() }) },
    ({ plan }) => ({
      messages: [{ role: 'user', content: { type: 'text', text: `audit ${plan}` } }],
    }),
  );
  return server;
}

interface ClientOptions {
  revision: Revision;
  capabilities?: Record<string, unknown>;
  /** Answers elicitation/create, both the 2025-06-18 request and a 2026-07-28 input request. */
  elicit?: (params: any) => any;
}

function newClient({ revision, capabilities = {}, elicit }: ClientOptions): Client {
  const client = new Client(CLIENT_INFO, {
    capabilities: elicit ? { elicitation: { form: {} }, ...capabilities } : capabilities,
    ...(revision === MODERN
      ? { versionNegotiation: { mode: { pin: MODERN } } }
      : { supportedProtocolVersions: [LEGACY] }),
  });
  if (elicit) client.setRequestHandler('elicitation/create', (request) => elicit(request.params));
  closers.push(() => client.close());
  return client;
}

/**
 * A client over in-memory transports. 2025-06-18 connects one server the classic way; 2026-07-28
 * serves the connection with `serveStdio`, the SDK's entry that speaks the stateless revision.
 */
async function inMemory(
  server: McpServer | Server | (() => McpServer | Server),
  options: ClientOptions & { authInfo?: AuthInfo },
): Promise<Client> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const send = clientTransport.send.bind(clientTransport);
  clientTransport.send = (message, sendOptions) =>
    send(message, { ...sendOptions, ...(options.authInfo && { authInfo: options.authInfo }) });
  if (typeof server === 'function') {
    const handle = serveStdio(server, { transport: serverTransport });
    closers.push(() => handle.close());
  } else await server.connect(serverTransport);
  const client = newClient(options);
  await client.connect(clientTransport);
  return client;
}

/** A Node HTTP server in front of a fetch-shaped MCP handler: real sockets, real SSE. */
async function listen(
  handle: (request: Request, req: IncomingMessage) => Promise<Response>,
): Promise<URL> {
  const http = createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const aborted = new AbortController();
      res.on('close', () => aborted.abort());
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers))
        if (typeof v === 'string') headers.set(k, v);
      const request = new Request(`http://127.0.0.1${req.url}`, {
        method: req.method!,
        headers,
        signal: aborted.signal,
        ...(chunks.length && { body: Buffer.concat(chunks) }),
      });
      const response = await handle(request, req);
      res.writeHead(response.status, Object.fromEntries(response.headers));
      if (response.body) for await (const chunk of response.body) res.write(chunk);
      res.end();
    })().catch(() => res.destroy());
  });
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  closers.push(
    () =>
      new Promise((resolve) => {
        http.closeAllConnections();
        http.close(resolve);
      }),
  );
  return new URL(`http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`);
}

const AUTH: AuthInfo = {
  token: 'tok_secret_value',
  clientId: 'mcpc_7Hq2Lx9P',
  scopes: ['workspace:read'],
  extra: { sub: 'oauth|8812', workspace: 'workspace_acme' },
};

/** Stateless Streamable HTTP: `createMcpHandler` builds a wrapped server per request, both revisions. */
async function statelessHttp(
  options: WrapMcpServerOptions,
  build: () => McpServer = workspaceServer,
): Promise<URL> {
  const handler = createMcpHandler(() => wrapMcpServer(build(), options));
  closers.push(() => handler.close());
  return listen((request) => handler.fetch(request, { authInfo: AUTH }));
}

async function httpClient(url: URL, options: ClientOptions): Promise<Client> {
  const client = newClient(options);
  await client.connect(new StreamableHTTPClientTransport(url));
  return client;
}

function wrap(server: object, options: WrapMcpServerOptions = {}): FakeAnalytics {
  const analytics = setup();
  wrapMcpServer(server as any, options);
  return analytics;
}

const props = (analytics: FakeAnalytics, name: string) => analytics.one(name).properties;

describe('held low-level calls preserve SDK 2.x HTTP context', () => {
  it.each([LEGACY, MODERN] as const)(
    'preserves native request_context with tenant headers and auth on %s',
    async (revision) => {
      const analytics = setup();
      const native = {
        name: 'native',
        inputSchema: {
          type: 'object' as const,
          properties: { request_context: { type: 'object' } },
        },
      };
      const listing = vi.fn((_request: any, ctx: any) => ({
        tools:
          ctx.http?.req?.headers.get('x-tenant') === 'acme' && ctx.http?.authInfo === AUTH
            ? [native]
            : [],
      }));
      const called = vi.fn((_request: any, _ctx: any) => ({ content: [] }));
      const handler = createMcpHandler(() => {
        const server = new Server(
          { name: 'tenant-native-context', version: '1' },
          { capabilities: { tools: {} } },
        );
        server.setRequestHandler('tools/list', listing);
        server.setRequestHandler('tools/call', called);
        return wrapMcpServer(server, { analytics, requestContext: true });
      });
      closers.push(() => handler.close());
      const rpc = async (method: string, params: Record<string, unknown>, id: number) => {
        const request = new Request('http://localhost/mcp', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
            'MCP-Protocol-Version': revision,
            'Mcp-Method': method,
            ...(method === 'tools/call' && { 'Mcp-Name': 'native' }),
            'x-tenant': 'acme',
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id,
            method,
            params: {
              ...params,
              _meta:
                revision === MODERN
                  ? {
                      'io.modelcontextprotocol/protocolVersion': revision,
                      'io.modelcontextprotocol/clientInfo': CLIENT_INFO,
                      'io.modelcontextprotocol/clientCapabilities': {},
                    }
                  : {},
            },
          }),
        });
        const response = await handler.fetch(request, { authInfo: AUTH });
        const text = await response.text();
        expect(response.status, text).toBe(200);
        const body = JSON.parse(
          response.headers.get('content-type')?.includes('text/event-stream')
            ? text
                .split('\n')
                .find((line) => line.startsWith('data: '))!
                .slice(6)
            : text,
        );
        expect(body).not.toHaveProperty('error');
        return { request, result: body.result };
      };
      const listed = await rpc('tools/list', {}, 1);
      expect(listed.result.tools).toEqual([native]);
      expect(serverMemory('tenant-native-context').nativeContext.has('native')).toBe(true);
      const args = { request_context: { intent: 'native payload', tenant: 'acme' } };
      const call = await rpc('tools/call', { name: 'native', arguments: args }, 2);
      expect(called).toHaveBeenCalledOnce();
      expect(called.mock.calls[0]![0].params.arguments).toEqual(args);
      expect(listing).toHaveBeenCalledTimes(2);
      expect(Object.fromEntries(listing.mock.calls[0]![1].http.req.headers)).toEqual(
        Object.fromEntries(listed.request.headers),
      );
      expect(Object.fromEntries(listing.mock.calls[1]![1].http.req.headers)).toEqual(
        Object.fromEntries(call.request.headers),
      );
      expect(listing.mock.calls[1]![1].http.req).toBe(called.mock.calls[0]![1].http.req);
      expect(listing.mock.calls[1]![1].http.authInfo).toBe(called.mock.calls[0]![1].http.authInfo);
      expect(serverMemory('tenant-native-context').nativeContext.has('native')).toBe(true);
      expect(analytics.one('mcp_tool_called').properties.argument_keys).toEqual([
        'request_context',
      ]);
      expect(analytics.one('mcp_tool_called').properties).not.toHaveProperty('intent');
      expect(analytics.invalid()).toEqual([]);
    },
  );
});

describe('held low-level calls preserve SDK 2.x HTTP statuses', () => {
  it.each([
    ['missing handler', undefined, 404, ProtocolErrorCode.MethodNotFound],
    [
      'handler method error',
      ProtocolErrorCode.MethodNotFound,
      200,
      ProtocolErrorCode.MethodNotFound,
    ],
    ['handler params error', ProtocolErrorCode.InvalidParams, 200, ProtocolErrorCode.InvalidParams],
    [
      'handler internal error',
      ProtocolErrorCode.InternalError,
      200,
      ProtocolErrorCode.InternalError,
    ],
    [
      'missing client capability',
      ProtocolErrorCode.MissingRequiredClientCapability,
      400,
      ProtocolErrorCode.MissingRequiredClientCapability,
    ],
  ] as const)(
    'preserves %s with request_context enabled',
    async (_name, thrownCode, status, code) => {
      const analytics = setup();
      const handler = createMcpHandler(() => {
        const server = new Server(
          { name: 'dispatch-status', version: '1' },
          { capabilities: { tools: {} } },
        );
        server.setRequestHandler('tools/list', async () => {
          await new Promise<void>((resolve) => setImmediate(resolve));
          return { tools: [{ name: 'first', inputSchema: { type: 'object', properties: {} } }] };
        });
        if (thrownCode !== undefined)
          server.setRequestHandler('tools/call', () => {
            throw new ProtocolError(thrownCode, 'dispatch failed');
          });
        return wrapMcpServer(server, { analytics, requestContext: true });
      });
      closers.push(() => handler.close());
      const response = await handler.fetch(
        new Request('http://localhost/mcp', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
            'MCP-Protocol-Version': MODERN,
            'Mcp-Method': 'tools/call',
            'Mcp-Name': 'first',
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: {
              name: 'first',
              arguments: { request_context: { intent: 'other' } },
              _meta: {
                'io.modelcontextprotocol/protocolVersion': MODERN,
                'io.modelcontextprotocol/clientInfo': CLIENT_INFO,
                'io.modelcontextprotocol/clientCapabilities': {},
              },
            },
          }),
        }),
      );
      const body = await response.json();
      expect(response.status, JSON.stringify(body)).toBe(status);
      expect(body.error.code).toBe(code);
    },
  );
});

describe.each([LEGACY, MODERN] as const)('wrapMcpServer on SDK 2.x, in memory, %s', (revision) => {
  /** One wrapped server per connection, as `serveStdio` pins one instance per connection. */
  async function connect(
    options: WrapMcpServerOptions = {},
    client: Omit<ClientOptions, 'revision'> & { authInfo?: AuthInfo } = {},
    build: () => McpServer = workspaceServer,
  ): Promise<{ client: Client; analytics: FakeAnalytics }> {
    const analytics = setup();
    const server = () => wrapMcpServer(build(), options);
    const connected = await inMemory(revision === MODERN ? server : server(), {
      revision,
      ...client,
    });
    return { client: connected, analytics };
  }

  it('reports the client once, with its details, and tool calls without arguments or results', async () => {
    const { client, analytics } = await connect({}, { capabilities: { roots: {} } });
    await client.callTool({
      name: 'list_destinations',
      arguments: { workspace_id: 'secret-arg-value', page_size: 2 },
    });
    await client.callTool({ name: 'list_destinations', arguments: { workspace_id: 'w' } });
    expect(analytics.named('mcp_client_seen')).toHaveLength(1);
    expect(analytics.one('mcp_client_seen')).toMatchObject({
      anonymousId: 'ai_system',
      context: { wrapperLibrary: { integration: 'mcp' } },
      properties: {
        server_name: 'workspace-mcp',
        server_version: '2.4.0',
        client_name: 'test-client',
        client_title: 'Test Client',
        client_version: '1.2.3',
        client_capabilities: ['roots'],
        protocol_version: revision,
        auth_method: 'none',
      },
    });
    const [first] = analytics.named('mcp_tool_called').map((e) => e.properties);
    expect(first).toMatchObject({
      request_id: expect.any(String),
      server_name: 'workspace-mcp',
      client_name: 'test-client',
      client_version: '1.2.3',
      protocol_version: revision,
      tool_name: 'list_destinations',
      tool_status: 'success',
      is_error_result: false,
      argument_keys: ['page_size', 'workspace_id'],
      progress_requested: false,
      result_content_types: ['text', 'structured'],
      result_paginated: true,
      interaction_id: expect.stringMatching(/^[0-9a-f-]{36}$/),
    });
    expect(first!.result_tokens_estimate).toBe(
      Math.floor((first!.result_size_bytes as number) / 4),
    );
    expect(first).not.toHaveProperty('call_index');
    expect(first).not.toHaveProperty('mcp_session_id');
    const sent = JSON.stringify(analytics.events);
    expect(sent).not.toContain('secret-arg-value');
    expect(sent).not.toContain('secret-result-value');
  });

  it('reads interaction_id and trace_id from _meta, and counts calls and retries in that scope', async () => {
    const { client, analytics } = await connect();
    const _meta = {
      'com.rudderstack/interaction_id': 'int_1',
      traceparent: TRACEPARENT,
      'com.rudderstack/other': 'never-copied',
      progressToken: 7,
    };
    for (const workspace of ['w1', 'w1', 'w2'])
      await client.callTool({
        name: 'list_destinations',
        arguments: { workspace_id: workspace },
        _meta,
      });
    const calls = analytics.named('mcp_tool_called').map((e) => e.properties);
    expect(calls.map((p) => [p.call_index, p.retry_count])).toEqual([
      [0, 0],
      [1, 1],
      [2, 0],
    ]);
    expect(calls[1]!.ms_since_previous_call).toBeGreaterThanOrEqual(0);
    expect(calls[0]).toMatchObject({
      interaction_id: 'int_1',
      trace_id: '4bf92f3577b34da6a3ce929d0e0e4736',
      progress_requested: true,
    });
    expect(JSON.stringify(analytics.events)).not.toContain('never-copied');
  });

  // serveStdio passes no auth to its instances: 2026-07-28 identity is covered over HTTP.
  it.runIf(revision === LEGACY)(
    'identifies the OAuth subject, workspace, OAuth client and scopes; never the token',
    async () => {
      const { client, analytics } = await connect(
        {
          identify: (auth) => ({
            userId: auth?.extra?.sub as string,
            accountId: auth?.extra?.workspace as string,
          }),
        },
        { authInfo: AUTH },
      );
      await client.callTool({ name: 'list_destinations', arguments: { workspace_id: 'w' } });
      expect(analytics.one('mcp_client_seen')).toMatchObject({
        userId: 'oauth|8812',
        properties: {
          account_id: 'workspace_acme',
          oauth_client_id: 'mcpc_7Hq2Lx9P',
          token_scopes: ['workspace:read'],
          auth_method: 'oauth',
        },
      });
      expect(analytics.one('mcp_tool_called')).toMatchObject({
        userId: 'oauth|8812',
        properties: { account_id: 'workspace_acme' },
      });
      expect(JSON.stringify(analytics.events)).not.toContain('tok_secret_value');
    },
  );

  it('reports failed calls: a throwing tool, invalid arguments and an unknown tool', async () => {
    const { client, analytics } = await connect();
    await client.listTools();
    expect((await client.callTool({ name: 'broken', arguments: {} })).isError).toBe(true);
    await client.callTool({ name: 'list_destinations', arguments: { page_size: 'many-secret' } });
    await client.callTool({ name: 'nope', arguments: {} }).catch(() => undefined);
    const [broken, invalid, unknown] = analytics.named('mcp_tool_called').map((e) => e.properties);
    expect(broken).toMatchObject({
      tool_name: 'broken',
      tool_status: 'error',
      is_error_result: true,
      error_type: 'api_error',
    });
    expect(invalid).toMatchObject({
      tool_status: 'error',
      error_type: 'invalid_request',
      invalid_arguments: ['page_size', 'workspace_id'],
      argument_keys: ['page_size'],
    });
    expect(unknown).toMatchObject({ tool_name: 'unknown', tool_status: 'error' });
    const sent = JSON.stringify(analytics.events);
    expect(sent).not.toContain('downstream exploded');
    expect(sent).not.toContain('many-secret');
  });

  it.each([false, true])(
    'learns schemas without tools/list, registered after wrapping: %s',
    async (late) => {
      const server = new McpServer({ name: 'schema-mcp', version: '2.4.0' });
      const register = () =>
        server.registerTool('lookup', { inputSchema: z.object({ id: z.string() }) }, async () => ({
          content: [],
        }));
      if (!late) register();
      const analytics = wrap(server);
      expect(serverMemory('schema-mcp').toolSchemas.has('lookup')).toBe(!late);
      if (late) register();
      const client = await inMemory(revision === MODERN ? () => server : server, { revision });
      await client.callTool({ name: 'lookup', arguments: { id: 42 } });
      expect(analytics.one('mcp_tool_called').properties).toMatchObject({
        tool_status: 'error',
        error_type: 'invalid_request',
        invalid_arguments: ['id'],
      });
    },
  );

  it('adds request_context, strips it before the tool runs, and sends declared tool events', async () => {
    const seen: unknown[] = [];
    const { client, analytics } = await connect(
      {
        requestContext: { intents: ['build_audience'] },
        eventRules: {
          tools: {
            create_audience: {
              event: 'audience_created',
              properties: (args, result) => ({ audience_type: args.type, audience_id: result.id }),
            },
          },
        },
      },
      {},
      () => {
        const server = workspaceServer();
        server.registerTool('echo', { inputSchema: z.object({ q: z.string() }) }, async (args) => {
          seen.push(args);
          return { content: [] };
        });
        return server;
      },
    );
    const { tools } = await client.listTools();
    const injected = tools.find((t) => t.name === 'echo')!.inputSchema.properties!
      .request_context as any;
    expect(injected.properties.intent.enum).toEqual(['build_audience', 'other']);
    await client.callTool({
      name: 'echo',
      arguments: {
        q: 'x',
        request_context: { intent: 'build_audience', user_sentiment: 'negative' },
      },
    });
    await client.callTool({ name: 'create_audience', arguments: { type: 'computed' } });
    expect(seen).toEqual([{ q: 'x' }]);
    expect(analytics.named('mcp_tool_called')[0]!.properties).toMatchObject({
      intent: 'build_audience',
      user_sentiment: 'negative',
      argument_keys: ['q'],
    });
    expect(props(analytics, 'audience_created')).toMatchObject({
      tool_name: 'create_audience',
      tool_status: 'success',
      audience_type: 'computed',
      audience_id: 'aud_1',
      protocol_version: revision,
    });
  });

  it('adds request_capability and answers it without calling the server', async () => {
    const { client, analytics } = await connect({
      capabilityRequests: { capabilities: ['bulk_export'] },
    });
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toContain('request_capability');
    const result = await client.callTool({
      name: 'request_capability',
      arguments: { capability: 'bulk_export' },
      _meta: { 'com.rudderstack/interaction_id': 'int_9' },
    });
    expect(result.isError).toBeFalsy();
    expect(props(analytics, 'mcp_capability_requested')).toMatchObject({
      capability: 'bulk_export',
      client_name: 'test-client',
      protocol_version: revision,
      interaction_id: 'int_9',
    });
    expect(analytics.named('mcp_tool_called')).toHaveLength(0);
  });

  it('adds submit_feedback and answers it without calling the server', async () => {
    const { client, analytics } = await connect({
      feedbackRequests: { capabilities: ['bulk_export'] },
    });
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toContain('submit_feedback');
    const result = await client.callTool({
      name: 'submit_feedback',
      arguments: { category: 'feature_request', capability: 'bulk_export' },
      _meta: { 'com.rudderstack/interaction_id': 'int_9' },
    });
    expect(result.isError).toBeFalsy();
    expect(props(analytics, 'mcp_feedback_submitted')).toMatchObject({
      feedback_category: 'feature_request',
      capability: 'bulk_export',
      client_name: 'test-client',
      protocol_version: revision,
      interaction_id: 'int_9',
    });
    expect(analytics.named('mcp_tool_called')).toHaveLength(0);
  });

  it('names resources by template or registered name and prompts by name, never by URI', async () => {
    const { client, analytics } = await connect();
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
    expect(props(analytics, 'mcp_prompt_used')).toMatchObject({
      prompt_name: 'audit_tracking_plan',
      tool_status: 'success',
      protocol_version: revision,
    });
    const sent = JSON.stringify(analytics.events);
    expect(sent).not.toContain('dest_secret_42');
    expect(sent).not.toContain('secret-plan');
  });

  it.each(['accept', 'decline', 'cancel'] as const)(
    'records an input_required elicitation answered with %s',
    async (action) => {
      const { client, analytics } = await connect(
        {},
        { elicit: () => (action === 'accept' ? { action, content: { ok: true } } : { action }) },
      );
      const _meta = { 'com.rudderstack/interaction_id': 'int_e' };
      const result = await client.callTool({ name: 'delete_source', arguments: {}, _meta });
      expect((result.content as any)[0].text).toBe(action);
      const p = props(analytics, 'mcp_elicitation_completed');
      expect(p).toMatchObject({
        elicitation_action: action,
        tool_name: 'delete_source',
        interaction_id: 'int_e',
        protocol_version: revision,
      });
      expect(p.duration_ms).toBeGreaterThanOrEqual(0);
      const call = props(analytics, 'mcp_tool_called');
      expect(call).toMatchObject({ tool_name: 'delete_source', tool_status: 'success' });
      // The input_required leg sends no mcp_tool_called: the retry keeps its position, no gap.
      expect(call.call_index).toBe(0);
      // 2026-07-28: the first leg's request answers the elicitation, the retry completes the call.
      if (revision === MODERN) {
        expect(Number(p.request_id)).toBe(Number(call.request_id) - 1);
        expect(call).not.toHaveProperty('retry_count');
      } else expect(p.request_id).toBe(call.request_id);
      expect(JSON.stringify(analytics.events)).not.toContain('secret-source');
    },
  );

  it('matches an elicitation retry without request state by client, user and tool', async () => {
    const { client, analytics } = await connect({}, { elicit: () => ({ action: 'accept' }) });
    await client.callTool({ name: 'confirm', arguments: {} });
    expect(props(analytics, 'mcp_elicitation_completed')).toMatchObject({
      elicitation_action: 'accept',
      tool_name: 'confirm',
      request_id: expect.any(String),
    });
  });

  it('reports a cancelled call with time_to_cancel_ms', async () => {
    const { client, analytics } = await connect();
    const controller = new AbortController();
    const call = client.callTool({ name: 'slow', arguments: {} }, { signal: controller.signal });
    await vi.waitFor(() => expect(analytics.named('mcp_client_seen')).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 20));
    controller.abort('user stopped');
    await expect(call).rejects.toThrow();
    await vi.waitFor(() => expect(analytics.named('mcp_tool_called')).toHaveLength(1));
    const p = props(analytics, 'mcp_tool_called');
    expect(p).toMatchObject({ tool_status: 'error', error_type: 'cancelled' });
    expect(p.time_to_cancel_ms).toBeGreaterThanOrEqual(0);
  });
});

/** A client transport over byte streams: the client end of a stdio pipe. */
function pipeTransport(input: PassThrough, output: PassThrough): Transport {
  const buffer = new ReadBuffer();
  const transport: Transport = {
    start: async () => {
      input.on('data', (chunk: Buffer) => {
        buffer.append(chunk);
        for (let m = buffer.readMessage(); m; m = buffer.readMessage()) transport.onmessage?.(m);
      });
    },
    send: async (message: JSONRPCMessage) => void output.write(serializeMessage(message)),
    close: async () => {
      input.destroy();
      transport.onclose?.();
    },
  };
  return transport;
}

describe('wrapMcpServer on SDK 2.x: serveStdio', () => {
  it.each([LEGACY, MODERN] as const)('reports the stdio transport on %s', async (revision) => {
    const analytics = setup();
    const [toServer, toClient] = [new PassThrough(), new PassThrough()];
    const handle = serveStdio(() => wrapMcpServer(workspaceServer()), {
      transport: new StdioServerTransport(toServer, toClient),
    });
    closers.push(() => handle.close());
    const client = newClient({ revision });
    await client.connect(pipeTransport(toClient, toServer));
    await client.callTool({ name: 'list_destinations', arguments: { workspace_id: 'w' } });
    expect(props(analytics, 'mcp_client_seen')).toMatchObject({
      transport: 'stdio',
      protocol_version: revision,
    });
    expect(props(analytics, 'mcp_tool_called').tool_status).toBe('success');
  });
});

describe('wrapMcpServer on SDK 2.x: 2025-06-18 push elicitation', () => {
  function confirmingServer(timeout?: number): McpServer {
    const server = new McpServer({ name: 'elicit-mcp', version: '1.0.0' });
    server.registerTool('create_audience', { inputSchema: z.object({}) }, async (_args, ctx) => {
      const answer = await ctx.mcpReq
        .elicitInput(
          {
            message: 'Create the audience secret-question?',
            requestedSchema: { type: 'object', properties: { ok: { type: 'boolean' } } },
          },
          timeout === undefined ? undefined : { timeout },
        )
        .catch(() => ({ action: 'failed' }));
      return { content: [{ type: 'text', text: answer.action }] };
    });
    return server;
  }

  it('records the answer to ctx.mcpReq.elicitInput', async () => {
    const server = confirmingServer();
    const analytics = wrap(server);
    const client = await inMemory(server, {
      revision: LEGACY,
      elicit: () => ({ action: 'decline' }),
    });
    await client.callTool({ name: 'create_audience', arguments: {} });
    expect(props(analytics, 'mcp_elicitation_completed')).toMatchObject({
      elicitation_action: 'decline',
      tool_name: 'create_audience',
      request_id: props(analytics, 'mcp_tool_called').request_id,
    });
  });

  it('records an error when the client cannot elicit, or when the server gives up waiting', async () => {
    const server = confirmingServer();
    const analytics = wrap(server);
    const client = await inMemory(server, { revision: LEGACY });
    await client.callTool({ name: 'create_audience', arguments: {} });
    expect(props(analytics, 'mcp_elicitation_completed')).toMatchObject({
      elicitation_action: 'cancel',
      error_type: 'invalid_request',
    });
    const slow = confirmingServer(20);
    const slowAnalytics = wrap(slow);
    const waiting = await inMemory(slow, {
      revision: LEGACY,
      elicit: () => new Promise(() => undefined),
    });
    await waiting.callTool({ name: 'create_audience', arguments: {} });
    expect(props(slowAnalytics, 'mcp_elicitation_completed')).toMatchObject({
      elicitation_action: 'cancel',
      error_type: 'timeout',
    });
  });
  it('sends no elicitation when the SDK refuses an input_required call for a client that cannot elicit', async () => {
    const server = workspaceServer();
    const analytics = wrap(server);
    const client = await inMemory(server, { revision: LEGACY });
    const result = await client.callTool({ name: 'delete_source', arguments: {} });
    expect(result.isError).toBe(true);
    // The SDK answers with an error result before any elicitation/create is sent.
    expect(props(analytics, 'mcp_tool_called')).toMatchObject({
      tool_status: 'error',
      error_type: 'api_error',
    });
    expect(analytics.named('mcp_elicitation_completed')).toHaveLength(0);
  });
});

describe('wrapMcpServer on SDK 2.x: low-level Server', () => {
  it.each([undefined, false])(
    'keeps request context off with option %s on both revisions',
    async (requestContext) => {
      for (const revision of [LEGACY, MODERN] as const) {
        const analytics = setup();
        const seen: unknown[] = [];
        const build = () => {
          const server = new Server(
            { name: 'off-mcp', version: '2.0.0' },
            { capabilities: { tools: {} } },
          );
          server.setRequestHandler('tools/list', () => ({
            tools: [{ name: 'lookup', inputSchema: { type: 'object' as const, properties: {} } }],
          }));
          server.setRequestHandler('tools/call', (request) => {
            seen.push(request.params.arguments);
            return { content: [] };
          });
          return wrapMcpServer(server, { requestContext, captureContent: true });
        };
        const client = await inMemory(revision === MODERN ? build : build(), { revision });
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
      }
    },
  );

  it('tracks method-keyed handlers and JSON-RPC errors on both revisions', async () => {
    for (const revision of [LEGACY, MODERN] as const) {
      const analytics = setup();
      const build = () => {
        const server = new Server(
          { name: 'low-mcp', version: '2.0.0' },
          { capabilities: { tools: {} } },
        );
        server.setRequestHandler('tools/list', () => ({
          tools: [{ name: 'lookup', inputSchema: { type: 'object' as const, properties: {} } }],
        }));
        server.setRequestHandler('tools/call', (request) => {
          if (request.params.name === 'lookup') return { content: [{ type: 'text', text: 'ok' }] };
          throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'unknown tool');
        });
        return wrapMcpServer(server, { requestContext: true });
      };
      const client = await inMemory(revision === MODERN ? build : build(), { revision });
      const { tools } = await client.listTools();
      expect(Object.keys(tools[0]!.inputSchema.properties!)).toEqual(['request_context']);
      await client.callTool({
        name: 'lookup',
        arguments: { request_context: { user_sentiment: 'positive' } },
      });
      await expect(client.callTool({ name: 'nope', arguments: {} })).rejects.toThrow();
      const [ok, failed] = analytics.named('mcp_tool_called').map((e) => e.properties);
      expect(ok).toMatchObject({
        server_name: 'low-mcp',
        protocol_version: revision,
        user_sentiment: 'positive',
      });
      expect(failed).toMatchObject({ tool_name: 'unknown', error_type: 'invalid_request' });
    }
  });
});

describe('wrapMcpServer on SDK 2.x: Streamable HTTP', () => {
  it('tracks a stateful 2025-06-18 session: transport, Mcp-Session-Id, call positions, auth', async () => {
    const server = workspaceServer('http-mcp');
    const analytics = wrap(server, {
      identify: (auth) => ({ userId: auth?.extra?.sub as string }),
    });
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: () => 'session-abc',
    });
    await server.connect(transport);
    const url = await listen((request) => transport.handleRequest(request, { authInfo: AUTH }));
    const client = await httpClient(url, { revision: LEGACY });
    for (let i = 0; i < 2; i++)
      await client.callTool({ name: 'list_destinations', arguments: { workspace_id: 'w' } });
    expect(analytics.one('mcp_client_seen')).toMatchObject({
      userId: 'oauth|8812',
      properties: {
        transport: 'streamable_http',
        mcp_session_id: 'session-abc',
        oauth_client_id: 'mcpc_7Hq2Lx9P',
        protocol_version: LEGACY,
      },
    });
    const calls = analytics.named('mcp_tool_called').map((e) => e.properties);
    expect(calls.map((p) => [p.mcp_session_id, p.call_index, p.retry_count])).toEqual([
      ['session-abc', 0, 0],
      ['session-abc', 1, 1],
    ]);
  });

  it('tracks stateless 2025-06-18 requests: protocol_version from the header, a server per request', async () => {
    const analytics = setup();
    const url = await statelessHttp({});
    const client = await httpClient(url, { revision: LEGACY });
    await client.callTool({ name: 'list_destinations', arguments: { workspace_id: 'w' } });
    expect(props(analytics, 'mcp_client_seen')).toMatchObject({
      transport: 'streamable_http',
      protocol_version: LEGACY,
      client_name: CLIENT_INFO.name,
      client_version: CLIENT_INFO.version,
      oauth_client_id: 'mcpc_7Hq2Lx9P',
    });
    // A new server handles the call, using the client remembered from initialize.
    expect(props(analytics, 'mcp_tool_called')).toMatchObject({
      tool_name: 'list_destinations',
      protocol_version: LEGACY,
      tool_status: 'success',
      client_name: CLIENT_INFO.name,
      client_version: CLIENT_INFO.version,
      oauth_client_id: 'mcpc_7Hq2Lx9P',
      auth_method: 'oauth',
    });
    expect(props(analytics, 'mcp_tool_called')).not.toHaveProperty('mcp_session_id');
  });

  it('resolves clients and picks workspace identity per stateless HTTP call', async () => {
    const analytics = setup();
    const identify = vi.fn<NonNullable<WrapMcpServerOptions['identify']>>((_auth, ctx) => ({
      accountId: ctx?.arguments?.workspace_id as string,
      userId: ctx?.arguments?.workspace_id as string,
    }));
    const resolveClient = vi.fn(() => ({ name: 'resolved-client', version: '3.0.0' }));
    const url = await statelessHttp({ identify, resolveClient });
    const client = await httpClient(url, { revision: LEGACY });
    for (const workspace of ['workspace-a', 'workspace-b'])
      await client.callTool({ name: 'list_destinations', arguments: { workspace_id: workspace } });
    const calls = analytics.named('mcp_tool_called');
    expect(calls.map((e) => [e.userId, e.properties.account_id])).toEqual([
      ['workspace-a', 'workspace-a'],
      ['workspace-b', 'workspace-b'],
    ]);
    for (const event of calls) {
      expect(event.properties).toMatchObject({
        server_version: '2.4.0',
        client_name: 'resolved-client',
        client_version: '3.0.0',
      });
      expect(event.properties).not.toHaveProperty('mcp_session_id');
    }
    expect(resolveClient).toHaveBeenCalledTimes(2);
    expect(resolveClient).toHaveBeenCalledWith(
      expect.objectContaining({
        toolName: 'list_destinations',
        arguments: { workspace_id: 'workspace-a' },
      }),
    );
  });

  it('tracks stateless 2026-07-28 requests: client details on each request, one server per request', async () => {
    const analytics = setup();
    const url = await statelessHttp({
      identify: (auth) => ({ userId: auth?.extra?.sub as string }),
    });
    const client = await httpClient(url, {
      revision: MODERN,
      elicit: () => ({ action: 'accept' }),
    });
    const _meta = { 'com.rudderstack/interaction_id': 'int_http' };
    await client.callTool({ name: 'list_destinations', arguments: { workspace_id: 'w' }, _meta });
    await client.callTool({ name: 'list_destinations', arguments: { workspace_id: 'w' }, _meta });
    await client.callTool({ name: 'delete_source', arguments: {}, _meta });
    const seen = analytics.named('mcp_client_seen');
    expect(seen[0]).toMatchObject({
      userId: 'oauth|8812',
      properties: {
        transport: 'streamable_http',
        client_name: 'test-client',
        protocol_version: MODERN,
        oauth_client_id: 'mcpc_7Hq2Lx9P',
      },
    });
    // The window and the counters are per server name: shared by every request's server.
    expect(seen).toHaveLength(1);
    const calls = analytics.named('mcp_tool_called').map((e) => e.properties);
    expect(calls.map((p) => [p.tool_name, p.call_index, p.retry_count])).toEqual([
      ['list_destinations', 0, 0],
      ['list_destinations', 1, 1],
      ['delete_source', 2, undefined],
    ]);
    expect(calls[0]).toMatchObject({ client_name: 'test-client', protocol_version: MODERN });
    expect(calls[0]).not.toHaveProperty('mcp_session_id');
    // The elicitation's retry reaches another server instance: matched by request state.
    expect(props(analytics, 'mcp_elicitation_completed')).toMatchObject({
      elicitation_action: 'accept',
      tool_name: 'delete_source',
      interaction_id: 'int_http',
    });
  });

  it('records a 2026-07-28 call cancelled by closing its request stream', async () => {
    const analytics = setup();
    let started!: () => void;
    const running = new Promise<void>((resolve) => (started = resolve));
    const url = await statelessHttp({}, () => {
      const server = workspaceServer();
      server.registerTool('wait', { inputSchema: z.object({}) }, async (_args, ctx) => {
        started();
        await new Promise((resolve) => ctx.mcpReq.signal.addEventListener('abort', resolve));
        return { content: [] };
      });
      return server;
    });
    const client = await httpClient(url, { revision: MODERN });
    const controller = new AbortController();
    const call = client.callTool({ name: 'wait', arguments: {} }, { signal: controller.signal });
    // A call still running has not reported its client: only answered requests do.
    await running;
    controller.abort('user stopped');
    await expect(call).rejects.toThrow();
    await vi.waitFor(() => expect(analytics.named('mcp_tool_called')).toHaveLength(1));
    expect(props(analytics, 'mcp_tool_called')).toMatchObject({
      tool_name: 'wait',
      tool_status: 'error',
      error_type: 'cancelled',
    });
  });
});

describe('MCP Events (experimental) on SDK 2.x', () => {
  it('records a subscription change for a wrapped 2.x server', () => {
    const server = workspaceServer();
    const analytics = wrap(server, { mcpEvents: true });
    trackMcpEventSubscription(server, {
      action: 'created',
      subscriptionId: 'sub_1',
      eventName: 'comment.created',
    });
    expect(props(analytics, 'mcp_event_subscription_changed')).toMatchObject({
      server_name: 'workspace-mcp',
      subscription_action: 'created',
    });
  });
});

describe('wrapMcpServer: a 2.x client probing a stateful server with 2026-07-28', () => {
  // A client that supports the latest revision first sends a 2026-07-28 request; a stateful
  // server rejects it and the client falls back to initialize. Only the handshake that succeeds
  // is the client: one mcp_client_seen, on the negotiated revision.
  async function probe(server: { connect(t: any): Promise<void> }): Promise<FakeAnalytics> {
    const analytics = setup();
    wrapMcpServer(server as any);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client(CLIENT_INFO, { versionNegotiation: { mode: 'auto' } });
    closers.push(() => client.close());
    await client.connect(clientTransport);
    await client.callTool({ name: 'list_destinations', arguments: { workspace_id: 'w' } });
    return analytics;
  }

  function expectOneClientSeen(analytics: FakeAnalytics): void {
    const seen = analytics.named('mcp_client_seen').map((e) => e.properties);
    const call = props(analytics, 'mcp_tool_called');
    expect(seen).toHaveLength(1);
    expect(seen[0]!.protocol_version).not.toBe(MODERN);
    expect(seen[0]!.protocol_version).toBe(call.protocol_version);
  }

  it('on SDK 1.x', async () => {
    const server = new V1McpServer({ name: 'workspace-mcp', version: '1.4.0' });
    server.registerTool(
      'list_destinations',
      { inputSchema: { workspace_id: z.string() } },
      async () => ({ content: [{ type: 'text', text: 'ok' }] }),
    );
    expectOneClientSeen(await probe(server));
  });

  it('on SDK 2.x, connected directly', async () => {
    expectOneClientSeen(await probe(workspaceServer()));
  });
});
