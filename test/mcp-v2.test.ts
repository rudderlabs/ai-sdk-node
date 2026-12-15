import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { McpServer as V1McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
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
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { z } from 'zod';
import {
  trackMcpEventSubscription,
  wrapMcpServer,
  type WrapMcpServerOptions,
} from '../src/mcp/index.ts';
import { configure } from '../src/index.ts';
import { callState, resetMcpMemory, serverMemory } from '../src/mcp/memory.ts';
import { setup, type FakeAnalytics } from './helpers.ts';
import { wrapTestMcpServer } from './mcp-helpers.ts';

/* eslint-disable @typescript-eslint/no-explicit-any */
/* eslint-disable @typescript-eslint/no-deprecated -- the low-level Server is covered on purpose */

// Real servers of `@modelcontextprotocol/server` (2.x) and real clients of
// `@modelcontextprotocol/client`, on both protocol revisions the SDK line serves.
const LEGACY = '2025-06-18';
const MODERN = '2026-07-28';
type Revision = typeof LEGACY | typeof MODERN;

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
  serverSend?: (send: Transport['send']) => Transport['send'];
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

/** Connects an in-memory client using direct or stateless server transport for its revision. */
async function inMemory(
  server: McpServer | Server | (() => McpServer | Server),
  options: ClientOptions & { authInfo?: AuthInfo },
): Promise<Client> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  if (options.serverSend)
    serverTransport.send = options.serverSend(serverTransport.send.bind(serverTransport));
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
  auth: (request: Request) => AuthInfo = () => AUTH,
): Promise<URL> {
  const handler = createMcpHandler(() => wrapMcpServer(build(), options));
  closers.push(() => handler.close());
  return listen((request) => handler.fetch(request, { authInfo: auth(request) }));
}

async function httpClient(
  url: URL,
  options: ClientOptions,
  headers?: Record<string, string>,
): Promise<Client> {
  const client = newClient(options);
  await client.connect(
    new StreamableHTTPClientTransport(url, headers && { requestInit: { headers } }),
  );
  return client;
}

const wrap = wrapTestMcpServer;

const props = (analytics: FakeAnalytics, name: string) => analytics.one(name).properties;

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
      'com.rudderstack/interaction_id': INTERACTION,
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
      interaction_id: INTERACTION,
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
      _meta: { 'com.rudderstack/interaction_id': INTERACTION },
    });
    expect(result.isError).toBeFalsy();
    expect(props(analytics, 'mcp_capability_requested')).toMatchObject({
      capability: 'bulk_export',
      client_name: 'test-client',
      protocol_version: revision,
      interaction_id: INTERACTION,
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
      _meta: { 'com.rudderstack/interaction_id': INTERACTION },
    });
    expect(result.isError).toBeFalsy();
    expect(props(analytics, 'mcp_feedback_submitted')).toMatchObject({
      feedback_category: 'feature_request',
      capability: 'bulk_export',
      client_name: 'test-client',
      protocol_version: revision,
      interaction_id: INTERACTION,
    });
    expect(analytics.named('mcp_tool_called')).toHaveLength(0);
  });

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
    const { client, analytics } = await connect({}, {}, build);
    // A separate client warms the shared cache for the read-only client.
    const listing = listFirst
      ? client
      : await inMemory(
          revision === MODERN ? () => wrapMcpServer(build()) : wrapMcpServer(build()),
          { revision },
        );
    await listing.listResources();
    await listing.listResourceTemplates();
    await client.readResource({ uri: 'config://opaque' });
    await client.readResource({ uri: template.replace('{id}', '42') });
    const names = analytics.named('mcp_resource_read').map((e) => e.properties.resource_name);
    expect(Array.from(template)).toHaveLength(321);
    expect(names).toEqual(['x'.repeat(255) + '\u0085', template.slice(0, 256)]);
    expect(names.map((name) => Array.from(name as string).length)).toEqual([256, 256]);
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
      const _meta = { 'com.rudderstack/interaction_id': INTERACTION };
      const result = await client.callTool({ name: 'delete_source', arguments: {}, _meta });
      expect((result.content as any)[0].text).toBe(action);
      const p = props(analytics, 'mcp_elicitation_completed');
      expect(p).toMatchObject({
        elicitation_action: action,
        tool_name: 'delete_source',
        interaction_id: INTERACTION,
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

  it('sends requested_fields of an input_required elicitation only with content capture on', async () => {
    for (const [captureContent, expected] of [
      [true, ['ok']],
      [undefined, undefined],
      [{ callReason: true }, undefined],
    ] as const) {
      const { client, analytics } = await connect(
        { captureContent },
        { elicit: () => ({ action: 'decline' }) },
      );
      await client.callTool({ name: 'delete_source', arguments: {} });
      expect(props(analytics, 'mcp_elicitation_completed').requested_fields).toEqual(expected);
      expect(JSON.stringify(analytics.events)).not.toContain('secret-source');
    }
  });

  it('does not send requested_fields once capture is turned off before the answer', async () => {
    onTestFinished(() => configure({ captureContent: false }));
    const { client, analytics } = await connect(
      {},
      {
        elicit: () => {
          configure({ captureContent: false });
          return { action: 'decline' };
        },
      },
    );
    configure({ captureContent: true }); // after connect: its setup resets configure()
    await client.callTool({ name: 'delete_source', arguments: {} });
    expect(props(analytics, 'mcp_elicitation_completed')).not.toHaveProperty('requested_fields');
  });

  it.runIf(revision === MODERN).each([
    { question: false, retry: false },
    { question: false, retry: true },
    { question: true, retry: false },
  ])(
    'omits requested_fields with late identify and capture $question/$retry',
    async ({ question, retry }) => {
      const lookups: Array<PromiseWithResolvers<{ userId: string }>> = [];
      const { client, analytics } = await connect(
        {
          identify: (_auth, ctx) => {
            if (ctx?.toolName !== 'delete_source') return {};
            const lookup = Promise.withResolvers<{ userId: string }>();
            lookups.push(lookup);
            return lookup.promise;
          },
        },
        {
          elicit: () => {
            configure({ captureContent: retry });
            return { action: 'decline' };
          },
        },
      );
      configure({ captureContent: question });
      await client.callTool({ name: 'delete_source', arguments: {} });
      expect(lookups).toHaveLength(2);
      configure({ captureContent: true });
      for (const lookup of lookups) {
        lookup.resolve({ userId: 'user' });
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      const event = props(analytics, 'mcp_elicitation_completed');
      expect(event).toMatchObject({
        elicitation_action: 'decline',
        request_id: expect.any(String),
      });
      expect(event).not.toHaveProperty('requested_fields');
    },
  );

  function namedQuestionServer(): McpServer {
    const server = new McpServer({ name: 'named-question', version: '1.0.0' });
    server.registerTool(
      'ask',
      { inputSchema: z.object({ field: z.string(), key: z.string() }) },
      async ({ field, key }, ctx) =>
        ctx.mcpReq.inputResponses
          ? { content: [] }
          : inputRequired({
              inputRequests: {
                [key]: inputRequired.elicit({
                  message: field,
                  requestedSchema: { type: 'object', properties: { [field]: { type: 'boolean' } } },
                }),
              },
            }),
    );
    return server;
  }

  it.runIf(revision === MODERN)(
    'omits both names when an overlapping question still awaits identify',
    async () => {
      const identity = Promise.withResolvers<{ userId: string }>();
      const betaAsked = Promise.withResolvers<void>();
      const cancelBeta = Promise.withResolvers<void>();
      let first = true;
      let beta: Promise<unknown> | undefined;
      const { client, analytics } = await connect(
        {
          identify: (_auth, ctx) => {
            if (ctx?.toolName !== 'ask' || !first) return { userId: 'user' };
            first = false;
            return identity.promise;
          },
        },
        {
          elicit: async ({ message }) => {
            if (message === 'alpha') {
              beta = client.callTool({ name: 'ask', arguments: { field: 'beta', key: 'same' } });
              await betaAsked.promise;
              return { action: 'decline' };
            }
            betaAsked.resolve();
            await cancelBeta.promise;
            return { action: 'cancel' };
          },
        },
        namedQuestionServer,
      );
      configure({ captureContent: true });
      await client.callTool({ name: 'ask', arguments: { field: 'alpha', key: 'same' } });
      identity.resolve({ userId: 'user' });
      await new Promise<void>((resolve) => setImmediate(resolve));
      cancelBeta.resolve();
      await beta;
      const events = analytics.named('mcp_elicitation_completed').map((event) => event.properties);
      expect(events.map((event) => event.elicitation_action)).toEqual(['decline', 'cancel']);
      for (const event of events) {
        expect(event.request_id).toEqual(expect.any(String));
        expect(event).not.toHaveProperty('requested_fields');
      }
    },
  );

  it.runIf(revision === MODERN).each(['reject', 'timeout'] as const)(
    'omits names but preserves correlation when the input_required write verdict is %s',
    async (verdict) => {
      if (verdict === 'timeout') vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const { client, analytics } = await connect(
        { captureContent: true },
        {
          elicit: () => ({ action: 'decline' }),
          serverSend: (send) => async (message, options) => {
            await send(message, options);
            if ('result' in message && message.result.resultType === 'input_required') {
              if (verdict === 'reject') throw new Error('write failed after delivery');
              await new Promise(() => undefined);
            }
          },
        },
      );
      await client.callTool({
        name: 'delete_source',
        arguments: {},
        _meta: { 'com.rudderstack/interaction_id': INTERACTION },
      });
      if (verdict === 'timeout') await vi.advanceTimersByTimeAsync(10_000);
      const event = props(analytics, 'mcp_elicitation_completed');
      const call = props(analytics, 'mcp_tool_called');
      expect(call.call_index).toBe(0);
      expect(Number(event.request_id)).toBe(Number(call.request_id) - 1);
      expect(event).not.toHaveProperty('requested_fields');
    },
  );

  it.runIf(revision === MODERN)(
    'collects names before the write without waiting for identify',
    async () => {
      const identity = Promise.withResolvers<{ userId: string }>();
      let first = true;
      const { client, analytics } = await connect(
        {
          captureContent: true,
          identify: (_auth, ctx) => {
            if (ctx?.toolName !== 'delete_source' || !first) return { userId: 'user' };
            first = false;
            return identity.promise;
          },
        },
        {
          elicit: async () => {
            identity.resolve({ userId: 'user' });
            await new Promise<void>((resolve) => setImmediate(resolve));
            return { action: 'decline' };
          },
          serverSend: (send) => (message, options) => {
            if ('result' in message && message.result.resultType === 'input_required') {
              const requests = message.result.inputRequests as any;
              requests.confirm.params.requestedSchema.properties = { late: { type: 'boolean' } };
            }
            return send(message, options);
          },
        },
      );
      await client.callTool({ name: 'delete_source', arguments: {} });
      expect(props(analytics, 'mcp_elicitation_completed').requested_fields).toEqual(['ok']);
    },
  );

  it.runIf(revision === MODERN).each(['pending', 'shared'] as const)(
    'suppresses new names for an hour after %s input key capacity eviction',
    async (evicted) => {
      let now = Date.now();
      vi.spyOn(Date, 'now').mockImplementation(() => now);
      onTestFinished(() => {
        vi.restoreAllMocks();
        configure({ limits: null });
      });
      const repeat = new Set<string>();
      const { client, analytics } = await connect(
        {},
        {
          elicit: async ({ message }) => {
            if (evicted === 'pending' && message !== 'key3' && message.startsWith('key'))
              await ask(`key${Number(message.at(-1)) + 1}`);
            if (evicted === 'shared' && message.startsWith('key') && !repeat.has(message)) {
              repeat.add(message);
              await ask(message);
            }
            return { action: 'decline' };
          },
        },
        namedQuestionServer,
      );
      const ask = (key: string) => client.callTool({ name: 'ask', arguments: { field: key, key } });
      configure({ captureContent: true, limits: { maxMapEntries: 2 } });
      if (evicted === 'pending') {
        await ask('key1');
        const [, retained] = analytics.named('mcp_elicitation_completed');
        expect(retained?.properties).toMatchObject({ request_id: expect.any(String) });
        expect(retained?.properties).not.toHaveProperty('requested_fields');
      } else for (const key of ['key1', 'key2', 'key3']) await ask(key);
      await ask('next');
      expect(analytics.named('mcp_elicitation_completed').at(-1)?.properties).not.toHaveProperty(
        'requested_fields',
      );
      now += 3_600_001;
      await ask('next');
      expect(
        analytics.named('mcp_elicitation_completed').at(-1)?.properties.requested_fields,
      ).toEqual(['next']);
    },
  );

  it.runIf(revision === MODERN).each([
    { cache: 'server memory', getState: serverMemory },
    { cache: 'call state', getState: callState },
  ])('omits pending names after $cache is evicted and rebuilt', async ({ getState }) => {
    onTestFinished(() => configure({ limits: null }));
    const { client, analytics } = await connect(
      {},
      {
        elicit: () => {
          const before = getState('named-question');
          getState('other-server');
          expect(getState('named-question')).not.toBe(before);
          return { action: 'cancel' };
        },
      },
      namedQuestionServer,
    );
    configure({ captureContent: true, limits: { maxMapEntries: 1 } });
    await client.callTool({ name: 'ask', arguments: { field: 'alpha', key: 'alpha' } });
    const event = props(analytics, 'mcp_elicitation_completed');
    expect(event).toMatchObject({ elicitation_action: 'cancel', request_id: expect.any(String) });
    expect(event).not.toHaveProperty('requested_fields');
  });

  it.skipIf(revision !== MODERN)(
    'sends no requested_fields for overlapping calls under one key, or calls after them',
    async () => {
      onTestFinished(() => configure({ captureContent: false }));
      let asked = 0;
      let charlie: Promise<unknown> | undefined;
      let charlieAsked!: () => void;
      let alphaDone!: () => void;
      const charlieWaiting = new Promise<void>((resolve) => (charlieAsked = resolve));
      const alphaFinished = new Promise<void>((resolve) => (alphaDone = resolve));
      const { client, analytics } = await connect(
        {},
        {
          elicit: async () => {
            asked += 1;
            if (asked === 1) {
              // Bravo waits under Alpha's key and retries first; Charlie asks before Alpha retries.
              await client.callTool({ name: 'delete_source', arguments: {} });
              charlie = client.callTool({ name: 'delete_source', arguments: {} });
              await charlieWaiting;
            } else if (asked === 3) {
              charlieAsked();
              await alphaFinished;
            }
            return { action: 'decline' };
          },
        },
      );
      configure({ captureContent: true });
      await client.callTool({ name: 'delete_source', arguments: {} });
      alphaDone();
      await charlie;
      const events = analytics.named('mcp_elicitation_completed');
      expect(events).toHaveLength(3);
      for (const e of events) expect(e.properties).not.toHaveProperty('requested_fields');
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
  function gatedQuestionServer(firstListing: Promise<void>, options: WrapMcpServerOptions = {}) {
    let first = true;
    const server = new Server(
      { name: 'low-mcp', version: '2.0.0' },
      { capabilities: { tools: {} } },
    );
    server.setRequestHandler('tools/list', async () => {
      if (first) {
        first = false;
        await firstListing;
      }
      return { tools: [{ name: 'ask', inputSchema: { type: 'object' as const } }] };
    });
    server.setRequestHandler('tools/call', ({ params }, ctx) => {
      if (ctx.mcpReq.inputResponses) return { content: [] };
      const field = String(params.arguments?.field);
      return inputRequired({
        inputRequests: {
          confirm: inputRequired.elicit({
            message: field,
            requestedSchema: { type: 'object', properties: { [field]: { type: 'boolean' } } },
          }),
        },
      });
    });
    return wrapMcpServer(server, { captureContent: true, ...options });
  }

  it.each(['sync', 'async'])(
    'keeps requested fields and avoids a cooldown for different users with %s identify',
    async (identifyMode) => {
      vi.useFakeTimers({ toFake: ['Date'] });
      const analytics = setup();
      const firstListing = Promise.withResolvers<void>();
      const aliceIdentity = Promise.withResolvers<{ userId: string }>();
      const client = await inMemory(
        () =>
          gatedQuestionServer(firstListing.promise, {
            identify: (_auth, ctx) => {
              const userId = String(ctx?.arguments?.userId ?? '');
              return identifyMode === 'async' && userId === 'alice'
                ? aliceIdentity.promise
                : { userId };
            },
          }),
        {
          revision: MODERN,
          elicit: async ({ message }) => {
            if (message === 'alpha') {
              if (identifyMode === 'async') {
                aliceIdentity.resolve({ userId: 'alice' });
                await new Promise<void>((resolve) => setImmediate(resolve));
              }
              await client.callTool({ name: 'ask', arguments: { field: 'beta', userId: 'bob' } });
              firstListing.resolve();
              await new Promise<void>((resolve) => setImmediate(resolve));
            }
            return { action: 'decline' };
          },
        },
      );
      await client.callTool({ name: 'ask', arguments: { field: 'alpha', userId: 'alice' } });
      vi.setSystemTime(Date.now() + 59 * 60_000);
      await client.callTool({ name: 'ask', arguments: { field: 'next', userId: 'bob' } });
      const events = analytics.named('mcp_elicitation_completed');
      expect(events.map((event) => event.properties.requested_fields)).toEqual([
        ['beta'],
        ['alpha'],
        ['next'],
      ]);
    },
  );

  it('omits both names when an overlapping question still awaits tools/list', async () => {
    const analytics = setup();
    const firstListing = Promise.withResolvers<void>();
    const betaAsked = Promise.withResolvers<void>();
    const cancelBeta = Promise.withResolvers<void>();
    let beta: Promise<unknown> | undefined;
    const client = await inMemory(() => gatedQuestionServer(firstListing.promise), {
      revision: MODERN,
      elicit: async ({ message }) => {
        if (message === 'alpha') {
          beta = client.callTool({ name: 'ask', arguments: { field: 'beta' } });
          await betaAsked.promise;
          return { action: 'decline' };
        }
        betaAsked.resolve();
        await cancelBeta.promise;
        return { action: 'cancel' };
      },
    });
    await client.callTool({ name: 'ask', arguments: { field: 'alpha' } });
    firstListing.resolve();
    await new Promise<void>((resolve) => setImmediate(resolve));
    cancelBeta.resolve();
    await beta;
    const events = analytics.named('mcp_elicitation_completed').map((event) => event.properties);
    expect(events.map((event) => event.elicitation_action)).toEqual(['decline', 'cancel']);
    for (const event of events) expect(event).not.toHaveProperty('requested_fields');
  });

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
    expect(props(analytics, 'mcp_tool_called')).toMatchObject({
      mcp_session_id: expect.any(String),
      mcp_session_id_source: 'inactivity',
    });
  });

  describe.each([LEGACY, MODERN] as const)(
    'stateless %s: client-supplied Mcp-Session-Id',
    (revision) => {
      const UUID = '6f1c2a8e-3b4d-4c5e-9f60-718293a4b5c6';
      const callTwice = async (header: string) => {
        const analytics = setup();
        const url = await statelessHttp({});
        const client = await httpClient(url, { revision }, { 'Mcp-Session-Id': header });
        for (let i = 0; i < 2; i++)
          await client.callTool({ name: 'list_destinations', arguments: { workspace_id: 'w' } });
        return analytics;
      };

      it('does not send one that is not ID-shaped, but still scopes by it', async () => {
        const analytics = await callTwice('jane.doe@example.com');
        const calls = analytics.named('mcp_tool_called').map((e) => e.properties);
        expect(calls).toHaveLength(2);
        for (const p of calls) expect(p).not.toHaveProperty('mcp_session_id');
        expect(calls.map((p) => p.call_index)).toEqual([0, 1]);
        // 2025-06-18's initialize carries no header yet, so it has no session to send: it derives one.
        const seen = props(analytics, 'mcp_client_seen');
        if (revision === LEGACY)
          expect(seen).toMatchObject({ mcp_session_id_source: 'inactivity' });
        else expect(seen).not.toHaveProperty('mcp_session_id');
      });

      it('sends a UUID one trimmed, and scopes by it', async () => {
        const analytics = await callTwice(`  ${UUID} `);
        const calls = analytics.named('mcp_tool_called').map((e) => e.properties);
        expect(calls.map((p) => [p.mcp_session_id, p.call_index])).toEqual([
          [UUID, 0],
          [UUID, 1],
        ]);
      });
    },
  );

  // A rejected header is never sent, but it still keeps one client's pending leg from another's.
  it('scopes elicitation continuations by a rejected Mcp-Session-Id', async () => {
    const analytics = setup();
    const url = await statelessHttp({});
    const answer = { action: 'accept', content: { ok: true } };
    const beta = await httpClient(
      url,
      { revision: MODERN, elicit: () => answer },
      { 'Mcp-Session-Id': 'beta session' },
    );
    // Beta runs a whole call while alpha's first leg waits for its retry.
    const alpha = await httpClient(
      url,
      {
        revision: MODERN,
        elicit: async () => {
          await beta.callTool({ name: 'delete_source', arguments: {} });
          return answer;
        },
      },
      { 'Mcp-Session-Id': 'alpha session' },
    );
    await alpha.callTool({ name: 'delete_source', arguments: {} });
    const calls = analytics.named('mcp_tool_called').map((e) => e.properties);
    expect(calls.map((p) => p.call_index)).toEqual([0, 0]);
    for (const p of calls) expect(p).not.toHaveProperty('mcp_session_id');
    const completed = analytics.named('mcp_elicitation_completed').map((e) => e.properties);
    expect(completed).toHaveLength(2);
    for (const p of completed) expect(p.request_id).toEqual(expect.any(String));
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
      expect(event.properties).toMatchObject({ mcp_session_id_source: 'inactivity' });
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
    const _meta = { 'com.rudderstack/interaction_id': INTERACTION };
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
    expect(calls[0]).toMatchObject({ mcp_session_id_source: 'inactivity' });
    // The elicitation's retry reaches another server instance: matched by request state.
    expect(props(analytics, 'mcp_elicitation_completed')).toMatchObject({
      elicitation_action: 'accept',
      tool_name: 'delete_source',
      interaction_id: INTERACTION,
    });
  });

  it('numbers a late 2026-07-28 input answer in its new session, without a retry', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const analytics = setup();
    const url = await statelessHttp({});
    const client = await httpClient(url, {
      revision: MODERN,
      elicit: () => {
        vi.setSystemTime(Date.now() + 31 * 60_000);
        return { action: 'accept' };
      },
    });
    await client.callTool({ name: 'list_destinations', arguments: { workspace_id: 'w' } });
    await client.callTool({ name: 'delete_source', arguments: {} });
    await client.callTool({ name: 'list_destinations', arguments: { workspace_id: 'w' } });
    const calls = analytics.named('mcp_tool_called').map((e) => e.properties);
    // The answered leg is the first call of the new session; the next call follows it.
    expect(calls.map((p) => [p.tool_name, p.call_index, p.retry_count])).toEqual([
      ['list_destinations', 0, 0],
      ['delete_source', 0, undefined],
      ['list_destinations', 1, 0],
    ]);
    expect(calls[1]?.mcp_session_id).toBe(calls[2]?.mcp_session_id);
    expect(calls[1]?.mcp_session_id).not.toBe(calls[0]?.mcp_session_id);
  });

  it('treats a blank user ID as absent when deriving the session', async () => {
    const analytics = setup();
    const url = await statelessHttp({
      identify: (_auth, ctx) => ({
        userId: ' ',
        anonymousId: ctx?.arguments?.workspace_id as string | undefined,
      }),
    });
    const client = await httpClient(url, { revision: LEGACY });
    for (const workspace of ['anon-a', 'anon-b'])
      await client.callTool({ name: 'list_destinations', arguments: { workspace_id: workspace } });
    const calls = analytics.named('mcp_tool_called').map((e) => e.properties);
    expect(calls[0]?.mcp_session_id).not.toBe(calls[1]?.mcp_session_id);
    expect(calls.map((p) => [p.call_index, p.retry_count])).toEqual([
      [0, 0],
      [0, 0],
    ]);
  });

  it('counts calls of one inactivity session alike whether the user ID is blank or empty', async () => {
    const analytics = setup();
    const url = await statelessHttp(
      {
        identify: (auth) => ({
          userId: auth?.extra?.user === 'blank' ? '  ' : '',
          anonymousId: 'anon-a',
        }),
      },
      workspaceServer,
      (request) => ({ ...AUTH, extra: { user: request.headers.get('x-user') ?? '' } }),
    );
    for (const user of ['blank', 'empty']) {
      const client = await httpClient(url, { revision: LEGACY }, { 'x-user': user });
      await client.callTool({ name: 'list_destinations', arguments: { workspace_id: 'w' } });
    }
    const events = analytics.named('mcp_tool_called').map((e) => e.properties);
    expect(events[0]?.mcp_session_id).toBe(events[1]?.mcp_session_id);
    expect(events.map((p) => [p.call_index, p.retry_count])).toEqual([
      [0, 0],
      [1, 1],
    ]);
  });

  it('derives no session from blank IDs with no token client ID', async () => {
    const analytics = setup();
    const url = await statelessHttp(
      { identify: () => ({ userId: ' ', oauthClientId: ' ' }) },
      workspaceServer,
      () => ({ ...AUTH, clientId: '' }),
    );
    const client = await httpClient(url, { revision: LEGACY });
    await client.callTool({ name: 'list_destinations', arguments: { workspace_id: 'w' } });
    expect(props(analytics, 'mcp_tool_called')).not.toHaveProperty('mcp_session_id');
  });

  it.each([
    ['empty', ''],
    ['whitespace-only', ' \t '],
    ['Unicode whitespace-only', '\u0085\u2003'],
  ])(
    'omits the OAuth client ID and session when identify returns a blank ID (%s)',
    async (_kind, oauthClientId) => {
      const analytics = setup();
      const url = await statelessHttp(
        { identify: () => ({ oauthClientId }) },
        workspaceServer,
        () => ({ token: 't', clientId: 'token-client', scopes: [] }),
      );
      const client = await httpClient(url, { revision: LEGACY });
      await client.callTool({ name: 'list_destinations', arguments: { workspace_id: 'w' } });
      const called = props(analytics, 'mcp_tool_called');
      expect(called).not.toHaveProperty('oauth_client_id');
      expect(called).not.toHaveProperty('mcp_session_id');
      expect(props(analytics, 'mcp_client_seen')).not.toHaveProperty('oauth_client_id');
    },
  );

  it('keeps two OAuth apps apart for client state when identify returns a blank ID', async () => {
    const analytics = setup();
    const url = await statelessHttp(
      { identify: () => ({ userId: 'u', accountId: 'w', oauthClientId: '' }) },
      workspaceServer,
      (request) => ({ token: 't', clientId: request.headers.get('x-app') ?? '', scopes: [] }),
    );
    const connect = async (name: string) => {
      const client = new Client(
        { name, version: '1.0.0' },
        { supportedProtocolVersions: [LEGACY] },
      );
      closers.push(() => client.close());
      const requestInit = { headers: { 'x-app': name } };
      await client.connect(new StreamableHTTPClientTransport(url, { requestInit }));
      return client;
    };
    const first = await connect('client-a');
    await connect('client-b');
    await first.callTool({ name: 'list_destinations', arguments: { workspace_id: 'w' } });
    const called = props(analytics, 'mcp_tool_called');
    expect(called).toHaveProperty('client_name', 'client-a');
    expect(called).not.toHaveProperty('oauth_client_id');
  });

  it('uses the token client ID for events and inactivity when identify omits it', async () => {
    const analytics = setup();
    const url = await statelessHttp({ identify: () => ({}) }, workspaceServer, () => ({
      token: 't',
      clientId: 'token-client',
      scopes: [],
    }));
    const client = await httpClient(url, { revision: LEGACY });
    await client.callTool({ name: 'list_destinations', arguments: { workspace_id: 'w' } });
    expect(props(analytics, 'mcp_tool_called')).toMatchObject({
      oauth_client_id: 'token-client',
      mcp_session_id: expect.any(String),
      mcp_session_id_source: 'inactivity',
    });
    expect(props(analytics, 'mcp_client_seen')).toHaveProperty('oauth_client_id', 'token-client');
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

  it.each(['session-abc', '6f1c2a8e-3b4d-4c5e-9f60-718293a4b5c6'])(
    'sends the app-supplied subscription sessionId %s as given',
    (sessionId) => {
      const server = workspaceServer();
      const analytics = wrap(server, { mcpEvents: true });
      trackMcpEventSubscription(server, {
        action: 'created',
        subscriptionId: 'sub_1',
        eventName: 'comment.created',
        sessionId,
      });
      expect(props(analytics, 'mcp_event_subscription_changed').mcp_session_id).toBe(sessionId);
    },
  );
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
