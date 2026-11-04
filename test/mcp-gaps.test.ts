import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  GetPromptRequestSchema,
  InitializeRequestSchema,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  trackMcpEventSubscription,
  wrapMcpEventSender,
  wrapMcpServer,
  type WrapMcpServerOptions,
} from '../src/mcp/index.ts';
import { resetMcpMemory, serverMemory } from '../src/mcp/memory.ts';
import { setup } from './helpers.ts';

/* eslint-disable @typescript-eslint/no-explicit-any -- raw JSON-RPC requests exercise stateless calls */
/* eslint-disable @typescript-eslint/no-deprecated -- the low-level Server is covered on purpose */

const CLIENT = { name: 'stateless-client', version: '1.2.3' };
const META = { 'io.modelcontextprotocol/clientInfo': CLIENT };
const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
  resetMcpMemory();
});

/** Raw requests have no session and need no initialize on a per-request server. */
async function rawServer(
  options: WrapMcpServerOptions = {},
  result: Record<string, unknown> = { content: [] },
  version?: string,
) {
  const analytics = setup();
  const server = new Server(
    { name: 'gaps-mcp', version: '1.4.0' },
    { capabilities: { tools: {}, resources: {}, prompts: {} } },
  );
  (server as any)._serverInfo.version = version;
  server.setRequestHandler(CallToolRequestSchema, () => result as any);
  server.setRequestHandler(ReadResourceRequestSchema, () => ({ contents: [] }));
  server.setRequestHandler(GetPromptRequestSchema, () => ({ messages: [] }));
  wrapMcpServer(server, options);
  const [client, transport] = InMemoryTransport.createLinkedPair();
  const replies = new Map<number, (message: any) => void>();
  client.onmessage = (message: any) => replies.get(message.id)?.(message);
  await client.start();
  await server.connect(transport);
  closers.push(
    () => client.close(),
    () => server.close(),
  );
  let nextId = 0;
  async function rpc(method: string, params: Record<string, unknown>) {
    const id = ++nextId;
    const reply = new Promise<any>((resolve) => replies.set(id, resolve));
    await client.send({ jsonrpc: '2.0', id, method, params } as any);
    return reply;
  }
  return { analytics, rpc, client, transport, server };
}

describe('MCP events contract', () => {
  it.each(['1.4.0', undefined])('includes server version only when known: %s', async (version) => {
    const { analytics, rpc, client, transport, server } = await rawServer(
      { capabilityRequests: { capabilities: ['export'] }, mcpEvents: true },
      { content: [] },
      version,
    );
    await rpc('initialize', {
      protocolVersion: '2025-06-18',
      clientInfo: CLIENT,
      capabilities: {},
    });
    await rpc('tools/call', { name: 'lookup', arguments: {} });
    await rpc('resources/read', { uri: 'config://workspace' });
    await rpc('prompts/get', { name: 'audit' });
    await rpc('tools/call', { name: 'request_capability', arguments: { capability: 'export' } });
    // A server-initiated elicitation outside any request still knows its server version.
    await transport.send({
      jsonrpc: '2.0',
      id: 'elicit',
      method: 'elicitation/create',
      params: {},
    } as any);
    await client.send({ jsonrpc: '2.0', id: 'elicit', result: { action: 'decline' } });
    trackMcpEventSubscription(server, {
      action: 'created',
      subscriptionId: 'sub-1',
      eventName: 'comment.created',
    });
    await wrapMcpEventSender(server, async () => ({ httpStatus: 200 }))({
      subscriptionId: 'sub-1',
      eventName: 'comment.created',
      eventId: 'event-1',
    });
    expect(analytics.names()).toEqual([
      'mcp_client_seen',
      'mcp_tool_called',
      'mcp_resource_read',
      'mcp_prompt_used',
      'mcp_capability_requested',
      'mcp_elicitation_completed',
      'mcp_event_subscription_changed',
      'mcp_event_delivered',
    ]);
    for (const event of analytics.events) {
      if (version) expect(event.properties.server_version).toBe(version);
      else expect(event.properties).not.toHaveProperty('server_version');
    }
  });

  it.each([undefined, 'configured-version'])(
    'learns initialize response version without overriding known version: %s',
    async (knownVersion) => {
      const { analytics, rpc, client, transport, server } = await rawServer(
        {
          capabilityRequests: { capabilities: ['export'] },
          eventRules: { tools: { lookup: 'workspace_looked_up' } },
          mcpEvents: true,
        },
        { content: [] },
        knownVersion,
      );
      server.setRequestHandler(InitializeRequestSchema, () => ({
        protocolVersion: '2025-06-18',
        capabilities: {},
        serverInfo: { name: 'gaps-mcp', version: 'response-version' },
      }));
      await rpc('initialize', {
        protocolVersion: '2025-06-18',
        clientInfo: CLIENT,
        capabilities: {},
      });
      await rpc('tools/call', { name: 'lookup', arguments: {} });
      await rpc('resources/read', { uri: 'config://workspace' });
      await rpc('prompts/get', { name: 'audit' });
      await rpc('tools/call', { name: 'request_capability', arguments: { capability: 'export' } });
      await transport.send({
        jsonrpc: '2.0',
        id: 'elicit',
        method: 'elicitation/create',
        params: {},
      } as any);
      await client.send({ jsonrpc: '2.0', id: 'elicit', result: { action: 'decline' } });
      trackMcpEventSubscription(server, {
        action: 'created',
        subscriptionId: 'sub-1',
        eventName: 'comment.created',
      });
      await wrapMcpEventSender(server, async () => ({ httpStatus: 200 }))({
        subscriptionId: 'sub-1',
        eventName: 'comment.created',
        eventId: 'event-1',
      });
      expect(analytics.names()).toEqual([
        'mcp_client_seen',
        'mcp_tool_called',
        'workspace_looked_up',
        'mcp_resource_read',
        'mcp_prompt_used',
        'mcp_capability_requested',
        'mcp_elicitation_completed',
        'mcp_event_subscription_changed',
        'mcp_event_delivered',
      ]);
      for (const event of analytics.events)
        expect(event.properties.server_version).toBe(knownVersion ?? 'response-version');
    },
  );

  it('uses initialize client info without a session, ahead of metadata and the resolver', async () => {
    const resolveClient = vi.fn(() => ({ name: 'resolved' }));
    const { analytics, rpc } = await rawServer({ resolveClient });
    await rpc('initialize', {
      protocolVersion: '2025-06-18',
      clientInfo: CLIENT,
      capabilities: {},
      _meta: { 'io.modelcontextprotocol/clientInfo': { name: 'metadata' } },
    });
    expect(analytics.one('mcp_client_seen').properties).toMatchObject({
      client_name: CLIENT.name,
      client_version: CLIENT.version,
    });
    expect(analytics.one('mcp_client_seen').properties).not.toHaveProperty('mcp_session_id');
    await rpc('tools/call', {
      name: 'lookup',
      arguments: {},
      _meta: { 'io.modelcontextprotocol/clientInfo': {} },
    });
    expect(analytics.one('mcp_tool_called').properties.client_name).toBe(CLIENT.name);
    expect(resolveClient).not.toHaveBeenCalled();
  });

  it.each([
    ['tools/call', { name: 'lookup', arguments: {} }, 'mcp_tool_called'],
    ['resources/read', { uri: 'config://workspace' }, 'mcp_resource_read'],
    ['prompts/get', { name: 'audit' }, 'mcp_prompt_used'],
  ] as const)('honours per-call client metadata on stateless %s', async (method, params, event) => {
    const resolveClient = vi.fn(() => ({ name: 'resolved' }));
    const { analytics, rpc } = await rawServer({ resolveClient });
    await rpc(method, { ...params, _meta: META });
    expect(analytics.one(event).properties).toMatchObject({
      client_name: CLIENT.name,
      client_version: CLIENT.version,
    });
    expect(analytics.one(event).properties).not.toHaveProperty('mcp_session_id');
    expect(resolveClient).not.toHaveBeenCalled();
  });

  it('preserves undefined auth for legacy identify hooks on unauthenticated tool calls', async () => {
    const identify = vi.fn<NonNullable<WrapMcpServerOptions['identify']>>((auth) => ({
      userId: auth ? 'authenticated-user' : 'anonymous-user',
    }));
    const { analytics, rpc } = await rawServer({ identify });
    await rpc('tools/call', { name: 'lookup', arguments: { workspace_id: 'workspace-a' } });
    expect(identify).toHaveBeenCalledWith(undefined, {
      toolName: 'lookup',
      arguments: { workspace_id: 'workspace-a' },
    });
    expect(analytics.one('mcp_tool_called').userId).toBe('anonymous-user');
  });

  it('preserves authenticated identify input without adding call details to it', async () => {
    const auth = { token: 'token', scopes: [], clientId: 'oauth-client', extra: { sub: 'user-a' } };
    const identify = vi.fn<NonNullable<WrapMcpServerOptions['identify']>>((info) => ({
      userId: info?.extra?.sub as string,
    }));
    const { analytics, rpc, transport } = await rawServer({ identify });
    const onmessage = transport.onmessage!;
    transport.onmessage = (message, extra) => onmessage(message, { ...extra, authInfo: auth });
    await rpc('tools/call', { name: 'lookup', arguments: {} });
    expect(identify.mock.calls[0]?.[0]).toBe(auth);
    expect(auth).not.toHaveProperty('toolName');
    expect(identify.mock.calls[0]?.[1]).toMatchObject({ toolName: 'lookup', arguments: {} });
    expect(analytics.one('mcp_tool_called').userId).toBe('user-a');
  });

  it('gives async identify the original nested arguments when the handler mutates them', async () => {
    let handlerDone!: () => void;
    const done = new Promise<void>((resolve) => {
      handlerDone = resolve;
    });
    const { analytics, rpc, server } = await rawServer({
      identify: async (_auth, ctx) => {
        await done;
        return { accountId: (ctx?.arguments?.workspace as { id: string }).id };
      },
      eventRules: { tools: { lookup: 'workspace_looked_up' } },
    });
    server.setRequestHandler(CallToolRequestSchema, (request) => {
      (request.params.arguments?.workspace as { id: string }).id = 'mutated-workspace';
      handlerDone();
      return { content: [] };
    });
    await rpc('tools/call', {
      name: 'lookup',
      arguments: { workspace: { id: 'original-workspace' } },
    });
    await vi.waitFor(() => expect(analytics.named('mcp_tool_called')).toHaveLength(1));
    for (const name of ['mcp_tool_called', 'workspace_looked_up'])
      expect(analytics.one(name).properties.account_id).toBe('original-workspace');
    expect(JSON.stringify(analytics.events)).not.toContain('mutated-workspace');
  });

  it('resolves a stateless client with the same tool context identify receives', async () => {
    const identify = vi.fn<NonNullable<WrapMcpServerOptions['identify']>>(() => ({}));
    const resolveClient = vi.fn(() => CLIENT);
    const { analytics, rpc } = await rawServer({ identify, resolveClient });
    await rpc('tools/call', { name: 'lookup', arguments: { workspace_id: 'workspace-a' } });
    expect(resolveClient.mock.calls[0]).toEqual([identify.mock.calls[0]?.[1]]);
    expect(identify).toHaveBeenCalledWith(undefined, {
      toolName: 'lookup',
      arguments: { workspace_id: 'workspace-a' },
    });
    expect(analytics.one('mcp_tool_called').properties).toMatchObject({
      client_name: CLIENT.name,
      client_version: CLIENT.version,
    });
  });

  it.each([
    () => undefined,
    () => {
      throw new Error('secret-resolver-error');
    },
  ])(
    'keeps stateless calls working when the client resolver gives no info',
    async (resolveClient) => {
      const { analytics, rpc } = await rawServer({ resolveClient });
      const reply = await rpc('tools/call', { name: 'lookup', arguments: {} });
      expect(reply.result).toEqual({ content: [] });
      expect(analytics.one('mcp_tool_called').properties).not.toHaveProperty('client_name');
      expect(JSON.stringify(analytics.events)).not.toContain('secret-resolver-error');
    },
  );

  it('scopes workspace and user identity to each stateless tool call', async () => {
    const { analytics, rpc } = await rawServer({
      identify: (_auth, ctx) => ({
        accountId: ctx?.arguments?.workspace_id as string,
        userId: ctx?.arguments?.user_id as string,
      }),
      eventRules: { tools: { lookup: 'workspace_looked_up' } },
    });
    for (const workspace of ['workspace-a', 'workspace-b'])
      await rpc('tools/call', {
        name: 'lookup',
        arguments: { workspace_id: workspace, user_id: workspace },
      });
    await rpc('prompts/get', { name: 'audit' });
    for (const name of ['mcp_tool_called', 'workspace_looked_up']) {
      expect(analytics.named(name).map((e) => [e.userId, e.properties.account_id])).toEqual([
        ['workspace-a', 'workspace-a'],
        ['workspace-b', 'workspace-b'],
      ]);
    }
    expect(analytics.one('mcp_prompt_used').properties).not.toHaveProperty('account_id');
    expect(analytics.one('mcp_prompt_used')).toHaveProperty('anonymousId', 'ai_system');
  });

  const statuses = [
    [401, 'auth_error'],
    [403, 'denied'],
    [408, 'timeout'],
    [504, 'timeout'],
    [429, 'rate_limit'],
    [404, 'invalid_request'],
    [500, 'api_error'],
    [undefined, 'api_error'],
  ] as const;
  describe.each(['meta', 'status', 'statusCode'] as const)('tool status from %s', (source) => {
    it.each(statuses)('maps %s to %s', async (status, expected) => {
      const result = {
        isError: true,
        content: [{ type: 'text', text: 'secret-tool-error' }],
        ...(source === 'meta'
          ? { _meta: { 'com.rudderstack/http_status': status } }
          : { structuredContent: { [source]: status } }),
      };
      const { analytics, rpc } = await rawServer({}, result);
      await rpc('tools/call', { name: 'lookup', arguments: {} });
      expect(analytics.one('mcp_tool_called').properties.error_type).toBe(expected);
      expect(JSON.stringify(analytics.events)).not.toContain('secret-tool-error');
    });
  });

  it.each([
    'rate_limit',
    'timeout',
    'cancelled',
    'denied',
    'auth_error',
    'invalid_request',
    'connection_error',
    'api_error',
  ])('accepts classifier category %s before status and schema fallback', async (category) => {
    const result = { isError: true, content: [], _meta: { 'com.rudderstack/http_status': 401 } };
    const classifyToolError = vi.fn(() => category);
    const { analytics, rpc } = await rawServer({ classifyToolError }, result);
    await rpc('tools/call', { name: 'lookup', arguments: {} });
    expect(classifyToolError).toHaveBeenCalledWith('lookup', result);
    expect(analytics.one('mcp_tool_called').properties.error_type).toBe(category);
  });

  it.each([
    () => undefined,
    () => 'unsupported',
    () => 'secret-error',
    () => {
      throw new Error('secret-error');
    },
  ])('falls back to numeric status for an invalid classifier result', async (classifyToolError) => {
    const { analytics, rpc } = await rawServer(
      { classifyToolError },
      {
        isError: true,
        content: [],
        _meta: { 'com.rudderstack/http_status': 429 },
        structuredContent: { status: 401, statusCode: 403 },
      },
    );
    await rpc('tools/call', { name: 'lookup', arguments: {} });
    expect(analytics.one('mcp_tool_called').properties.error_type).toBe('rate_limit');
    expect(JSON.stringify(analytics.events)).not.toContain('secret-error');
  });

  it('ignores nonnumeric status and retains schema-invalid fallback', async () => {
    const { analytics, rpc } = await rawServer(
      {},
      {
        isError: true,
        content: [],
        _meta: { 'com.rudderstack/http_status': '401' },
      },
    );
    serverMemory('gaps-mcp').toolSchemas.set('lookup', {
      type: 'object',
      required: ['workspace_id'],
      properties: { workspace_id: { type: 'string' } },
    });
    await rpc('tools/call', { name: 'lookup', arguments: {} });
    expect(analytics.one('mcp_tool_called').properties).toMatchObject({
      error_type: 'invalid_request',
      invalid_arguments: ['workspace_id'],
    });
  });

  it('never classifies a successful result', async () => {
    const classifyToolError = vi.fn(() => 'denied');
    const { analytics, rpc } = await rawServer(
      { classifyToolError },
      {
        content: [],
        _meta: { 'com.rudderstack/http_status': 403 },
      },
    );
    await rpc('tools/call', { name: 'lookup', arguments: {} });
    expect(classifyToolError).not.toHaveBeenCalled();
    expect(analytics.one('mcp_tool_called').properties).not.toHaveProperty('error_type');
  });
});

it('keeps retry_count counting repeats, including successful stateless calls with an interaction', async () => {
  const { analytics, rpc } = await rawServer();
  for (let i = 0; i < 2; i++)
    await rpc('tools/call', {
      name: 'lookup',
      arguments: {},
      _meta: { 'com.rudderstack/interaction_id': 'shared' },
    });
  await rpc('tools/call', { name: 'lookup', arguments: {} });
  expect(analytics.named('mcp_tool_called').map((e) => e.properties.retry_count)).toEqual([
    0,
    1,
    undefined,
  ]);
});
