import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  GetPromptRequestSchema,
  InitializeRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  trackMcpEventSubscription,
  wrapMcpEventSender,
  wrapMcpServer,
  type McpAuthInfo,
  type WrapMcpServerOptions,
} from '../src/mcp/index.ts';
import { resetMcpMemory } from '../src/mcp/memory.ts';
import { setup } from './helpers.ts';

/* eslint-disable @typescript-eslint/no-explicit-any -- raw JSON-RPC requests exercise stateless calls */
/* eslint-disable @typescript-eslint/no-deprecated -- the low-level Server is covered on purpose */

const CLIENT = { name: 'stateless-client', version: '1.2.3' };
const META = { 'io.modelcontextprotocol/clientInfo': CLIENT };
const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
  resetMcpMemory();
  vi.restoreAllMocks();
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
  // Low-level servers have no registry: a tool counts as registered once it has been listed.
  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: [{ name: 'lookup', inputSchema: { type: 'object' } }],
  }));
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
    const response = await reply;
    await new Promise((resolve) => setImmediate(resolve));
    return response;
  }
  return { analytics, rpc, client, transport, server };
}

const AUTH = {
  token: 'secret-token',
  clientId: 'oauth-app',
  scopes: ['read'],
  extra: { sub: 'user-a' },
};
const IDENTIFY: WrapMcpServerOptions['identify'] = (auth) => ({
  userId: auth?.extra?.sub as string,
});

async function authenticatedServer(options: WrapMcpServerOptions = {}, auth: typeof AUTH = AUTH) {
  const connected = await rawServer({ identify: IDENTIFY, ...options });
  const onmessage = connected.transport.onmessage!;
  connected.transport.onmessage = (message, extra) =>
    onmessage(message, { ...extra, authInfo: auth });
  return connected;
}

async function initializeClient(options: WrapMcpServerOptions = {}, clientInfo = CLIENT) {
  const connected = await authenticatedServer(options);
  await connected.rpc('initialize', {
    protocolVersion: '2025-06-18',
    clientInfo,
    capabilities: { elicitation: {} },
  });
  return connected;
}

describe('MCP request identity and remembered clients', () => {
  it.each([false, true])(
    'uses clientInfoFallback for calls and client-seen with async identify=%s',
    async (asyncIdentify) => {
      const identify = vi.fn<NonNullable<WrapMcpServerOptions['identify']>>(() =>
        asyncIdentify ? Promise.resolve({ userId: 'user-a' }) : { userId: 'user-a' },
      );
      const clientInfoFallback = vi.fn(() => CLIENT);
      const { analytics, rpc } = await rawServer({ identify, clientInfoFallback });
      const reply = await rpc('tools/call', {
        name: 'lookup',
        arguments: { workspace_id: 'workspace-a' },
        _meta: { 'io.modelcontextprotocol/clientInfo': {} },
      });
      await new Promise((resolve) => setImmediate(resolve));
      expect(reply.result).toEqual({ content: [] });
      expect(clientInfoFallback).toHaveBeenCalledExactlyOnceWith(identify.mock.calls[0]?.[1]);
      for (const event of ['mcp_tool_called', 'mcp_client_seen'])
        expect(analytics.one(event).properties).toMatchObject({
          client_name: CLIENT.name,
          client_version: CLIENT.version,
        });
    },
  );

  it.each(['initialize', 'metadata', 'connection'])(
    '%s client wins over clientInfoFallback',
    async (source) => {
      const clientInfoFallback = vi.fn(() => ({ name: 'fallback' }));
      const { analytics, rpc } =
        source === 'connection'
          ? await initializeClient({ clientInfoFallback })
          : await authenticatedServer({ clientInfoFallback });
      if (source === 'initialize') {
        await rpc('initialize', {
          protocolVersion: '2025-06-18',
          clientInfo: CLIENT,
          capabilities: {},
        });
        expect(analytics.one('mcp_client_seen').properties.client_name).toBe(CLIENT.name);
      } else {
        await rpc('tools/call', {
          name: 'lookup',
          arguments: {},
          ...(source === 'metadata' && { _meta: META }),
        });
        expect(analytics.one('mcp_tool_called').properties.client_name).toBe(CLIENT.name);
      }
      expect(clientInfoFallback).not.toHaveBeenCalled();
    },
  );

  it.each([undefined, { name: '  ', version: '' }])(
    'uses clientInfoFallback when resolveClient returns no known client: %j',
    async (client) => {
      const { analytics, rpc } = await rawServer({
        resolveClient: () => client,
        clientInfoFallback: () => CLIENT,
      });
      await rpc('tools/call', { name: 'lookup', arguments: {} });
      expect(analytics.one('mcp_tool_called').properties.client_name).toBe(CLIENT.name);
    },
  );

  it.each([false, true])(
    'remembered client wins over clientInfoFallback with async identify=%s',
    async (asyncIdentify) => {
      await initializeClient();
      const clientInfoFallback = vi.fn(() => ({ name: 'fallback' }));
      const { analytics, rpc } = await authenticatedServer({
        identify: asyncIdentify ? async (auth) => IDENTIFY(auth, auth) : IDENTIFY,
        clientInfoFallback,
      });
      const reply = await rpc('tools/call', { name: 'lookup', arguments: {} });
      await new Promise((resolve) => setImmediate(resolve));
      expect(reply.result).toEqual({ content: [] });
      expect(analytics.one('mcp_tool_called').properties).toMatchObject({
        client_name: CLIENT.name,
        client_version: CLIENT.version,
      });
      expect(clientInfoFallback).not.toHaveBeenCalled();
    },
  );

  it.each([false, true])(
    "a request naming no client is seen as the connection's client with async identify=%s",
    async (asyncIdentify) => {
      const { analytics, rpc } = await initializeClient({
        identify: asyncIdentify ? async (auth) => IDENTIFY(auth, auth) : IDENTIFY,
      });
      await rpc('tools/call', {
        name: 'lookup',
        arguments: {},
        _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' },
      });
      await new Promise((resolve) => setImmediate(resolve));
      expect(analytics.one('mcp_client_seen').properties).toMatchObject({
        client_name: CLIENT.name,
        client_version: CLIENT.version,
      });
    },
  );

  it('resolveClient still wins over remembered client with clientInfoFallback configured', async () => {
    await initializeClient();
    const clientInfoFallback = vi.fn(() => ({ name: 'fallback' }));
    const { analytics, rpc } = await authenticatedServer({
      resolveClient: () => ({ name: 'resolver' }),
      clientInfoFallback,
    });
    await rpc('tools/call', { name: 'lookup', arguments: {} });
    expect(analytics.one('mcp_tool_called').properties.client_name).toBe('resolver');
    expect(clientInfoFallback).not.toHaveBeenCalled();
  });

  it('keeps tool calls working when clientInfoFallback throws', async () => {
    const clientInfoFallback = vi.fn(() => {
      throw new Error('secret-fallback-error');
    });
    const { analytics, rpc } = await rawServer({ clientInfoFallback });
    const reply = await rpc('tools/call', { name: 'lookup', arguments: {} });
    expect(reply.result).toEqual({ content: [] });
    expect(analytics.one('mcp_tool_called').properties).not.toHaveProperty('client_name');
    expect(clientInfoFallback).toHaveBeenCalledOnce();
    expect(JSON.stringify(analytics.events)).not.toContain('secret-fallback-error');
  });

  it.each(['Promise', 'thenable'])(
    'swallows a rejected %s returned by clientInfoFallback',
    async (kind) => {
      const error = new Error('secret-fallback-rejection');
      const returned =
        kind === 'Promise'
          ? Promise.reject(error)
          : {
              ...CLIENT,
              then: (_resolve: unknown, reject: (reason: unknown) => void) => reject(error),
            };
      const then = vi.spyOn(returned, 'then');
      let fallbackCalls = 0;
      const clientInfoFallback = () => {
        fallbackCalls++;
        return returned as never;
      };
      const { analytics, rpc } = await rawServer({ clientInfoFallback });
      const reply = await rpc('tools/call', { name: 'lookup', arguments: {} });
      await new Promise((resolve) => setImmediate(resolve));
      expect(reply.result).toEqual({ content: [] });
      expect(then.mock.calls.some((call) => typeof call[1] === 'function')).toBe(true);
      expect(analytics.one('mcp_tool_called').properties).not.toHaveProperty('client_name');
      expect(analytics.one('mcp_tool_called').properties).not.toHaveProperty('client_version');
      expect(fallbackCalls).toBe(1);
      expect(JSON.stringify(analytics.events)).not.toContain('secret-fallback-rejection');
    },
  );

  it.each(['resolveClient', 'clientInfoFallback'] as const)(
    '%s labels initialize after identify resolves later than the response',
    async (resolver) => {
      let resolveIdentify!: (identity: { userId: string }) => void;
      const identified = new Promise<{ userId: string }>((resolve) => {
        resolveIdentify = resolve;
      });
      const { analytics, rpc } = await rawServer({
        identify: () => identified,
        [resolver]: () => CLIENT,
      });
      const reply = await rpc('initialize', {
        protocolVersion: '2025-06-18',
        clientInfo: { name: '  ', version: '' },
        capabilities: {},
      });
      expect(reply.result).toBeDefined();
      expect(analytics.named('mcp_client_seen')).toHaveLength(0);
      resolveIdentify({ userId: 'user-a' });
      await new Promise((resolve) => setImmediate(resolve));
      expect(analytics.one('mcp_client_seen')).toMatchObject({
        userId: 'user-a',
        properties: { client_name: CLIENT.name, client_version: CLIENT.version },
      });
    },
  );

  it.each([false, true])(
    'remembers initialize across server instances with async identify=%s',
    async (asyncIdentify) => {
      const options = {
        identify: asyncIdentify
          ? async (auth: McpAuthInfo | undefined) => IDENTIFY(auth, auth)
          : IDENTIFY,
      };
      const initialized = await initializeClient(options);
      expect(initialized.analytics.one('mcp_client_seen').properties).toMatchObject({
        client_name: CLIENT.name,
        oauth_client_id: AUTH.clientId,
        auth_method: 'oauth',
      });
      const { analytics, rpc } = await authenticatedServer(options);
      await rpc('tools/call', { name: 'lookup', arguments: {} });
      await new Promise((resolve) => setImmediate(resolve));
      const p = analytics.one('mcp_tool_called').properties;
      expect(p).toMatchObject({
        client_name: CLIENT.name,
        client_version: CLIENT.version,
        oauth_client_id: AUTH.clientId,
        auth_method: 'oauth',
        mcp_session_id_source: 'inactivity',
      });
      for (const key of ['protocol_version', 'client_capabilities', 'token_scopes', 'country'])
        expect(p).not.toHaveProperty(key);
      expect(analytics.named('mcp_client_seen')).toHaveLength(0);
    },
  );

  it.each([
    { ...AUTH, extra: { sub: 'user-b' } },
    { ...AUTH, clientId: 'other-app' },
  ])('does not attribute a different identity: %j', async (auth) => {
    await initializeClient();
    const { analytics, rpc } = await authenticatedServer({}, auth);
    await rpc('tools/call', { name: 'lookup', arguments: {} });
    expect(analytics.one('mcp_tool_called').properties).not.toHaveProperty('client_name');
  });

  it.each([0, 50])(
    'does not remember with disabled or expired window: %i',
    async (clientSeenWindowMs) => {
      const now = vi.spyOn(Date, 'now').mockReturnValue(1000);
      await initializeClient({ clientSeenWindowMs });
      now.mockReturnValue(1050);
      const { analytics, rpc } = await authenticatedServer({ clientSeenWindowMs });
      await rpc('tools/call', { name: 'lookup', arguments: {} });
      expect(analytics.one('mcp_tool_called').properties).not.toHaveProperty('client_name');
    },
  );

  it.each(['resolver', 'metadata'])('%s client info wins over remembered', async (source) => {
    await initializeClient();
    const { analytics, rpc } = await authenticatedServer({
      resolveClient: () => ({ name: 'resolver' }),
    });
    await rpc('tools/call', {
      name: 'lookup',
      arguments: {},
      ...(source === 'metadata' && {
        _meta: { 'io.modelcontextprotocol/clientInfo': { name: 'metadata' } },
      }),
    });
    expect(analytics.one('mcp_tool_called').properties.client_name).toBe(source);
    expect(analytics.one('mcp_tool_called').properties).not.toHaveProperty('client_version');
  });

  it('the latest successful initialize wins; failed initialize does not replace it', async () => {
    await initializeClient();
    await initializeClient({}, { name: 'latest', version: '2.0.0' });
    const failed = await authenticatedServer();
    failed.server.setRequestHandler(InitializeRequestSchema, () => {
      throw new Error('failed');
    });
    await failed.rpc('initialize', {
      protocolVersion: '2025-06-18',
      clientInfo: CLIENT,
      capabilities: {},
    });
    const { analytics, rpc } = await authenticatedServer();
    await rpc('tools/call', { name: 'lookup', arguments: {} });
    expect(analytics.one('mcp_tool_called').properties).toMatchObject({
      client_name: 'latest',
      client_version: '2.0.0',
    });
  });

  it('keeps NUL-containing OAuth and user tuples distinct', async () => {
    const first = await authenticatedServer(
      {},
      {
        ...AUTH,
        clientId: 'a\0b',
        extra: { sub: 'c' },
      },
    );
    await first.rpc('initialize', {
      protocolVersion: '2025-06-18',
      clientInfo: CLIENT,
      capabilities: {},
    });
    const { analytics, rpc } = await authenticatedServer(
      {},
      {
        ...AUTH,
        clientId: 'a',
        extra: { sub: 'b\0c' },
      },
    );
    await rpc('tools/call', { name: 'lookup', arguments: {} });
    expect(analytics.one('mcp_tool_called').properties).not.toHaveProperty('client_name');
  });

  it('keeps the newer initialize when the older identity resolves last', async () => {
    let resolveIdentity!: (id: { userId: string }) => void;
    await initializeClient({
      identify: () =>
        new Promise((resolve) => {
          resolveIdentity = resolve;
        }),
    });
    await initializeClient({}, { name: 'newer', version: '2.0.0' });
    resolveIdentity({ userId: 'user-a' });
    await new Promise((resolve) => setImmediate(resolve));
    const { analytics, rpc } = await authenticatedServer();
    await rpc('tools/call', { name: 'lookup', arguments: {} });
    expect(analytics.one('mcp_tool_called').properties).toMatchObject({
      client_name: 'newer',
      client_version: '2.0.0',
    });
  });

  it.each([10, 10_000])(
    'fixes expiry at initialize time despite delayed identity and rewrap window %i',
    async (windowMs) => {
      const now = vi.spyOn(Date, 'now').mockReturnValue(1000);
      let resolveIdentity!: (id: { userId: string }) => void;
      const initialized = await initializeClient({
        clientSeenWindowMs: 100,
        identify: () =>
          new Promise((resolve) => {
            resolveIdentity = resolve;
          }),
      });
      now.mockReturnValue(1050);
      wrapMcpServer(initialized.server, { identify: IDENTIFY, clientSeenWindowMs: windowMs });
      resolveIdentity({ userId: 'user-a' });
      await new Promise((resolve) => setImmediate(resolve));
      const { analytics, rpc } = await authenticatedServer({ clientSeenWindowMs: windowMs });
      now.mockReturnValue(1099);
      await rpc('tools/call', { name: 'lookup', arguments: {} });
      now.mockReturnValue(1100);
      await rpc('tools/call', { name: 'lookup', arguments: {} });
      expect(
        analytics.named('mcp_tool_called').map((event) => event.properties.client_name),
      ).toEqual([CLIENT.name, undefined]);
    },
  );

  it('does not revive an older client after the newer entry expires and is read', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1000);
    let resolveIdentity!: (id: { userId: string }) => void;
    await initializeClient({
      clientSeenWindowMs: 1000,
      identify: () =>
        new Promise((resolve) => {
          resolveIdentity = resolve;
        }),
    });
    await initializeClient({ clientSeenWindowMs: 10 }, { name: 'newer', version: '2.0.0' });
    now.mockReturnValue(1010);
    const { analytics, rpc } = await authenticatedServer();
    await rpc('tools/call', { name: 'lookup', arguments: {} });
    resolveIdentity({ userId: 'user-a' });
    await new Promise((resolve) => setImmediate(resolve));
    await rpc('tools/call', { name: 'lookup', arguments: {} });
    expect(analytics.named('mcp_tool_called').map((event) => event.properties.client_name)).toEqual(
      [undefined, undefined],
    );
  });

  it('uses request order when initialize responses complete out of order', async () => {
    const connected = await authenticatedServer();
    let finishOlder!: (result: any) => void;
    let receivedOlder!: () => void;
    const received = new Promise<void>((resolve) => {
      receivedOlder = resolve;
    });
    connected.server.setRequestHandler(InitializeRequestSchema, () => {
      receivedOlder();
      return new Promise((resolve) => {
        finishOlder = resolve;
      });
    });
    const older = connected.rpc('initialize', {
      protocolVersion: '2025-06-18',
      clientInfo: CLIENT,
      capabilities: {},
    });
    await received;
    connected.server.setRequestHandler(InitializeRequestSchema, () => ({
      protocolVersion: '2025-06-18',
      serverInfo: { name: 'gaps-mcp', version: '1.4.0' },
      capabilities: {},
    }));
    await connected.rpc('initialize', {
      protocolVersion: '2025-06-18',
      clientInfo: { name: 'newer', version: '2.0.0' },
      capabilities: {},
    });
    finishOlder({
      protocolVersion: '2025-06-18',
      serverInfo: { name: 'gaps-mcp', version: '1.4.0' },
      capabilities: {},
    });
    await older;
    await connected.rpc('tools/call', { name: 'lookup', arguments: {} });
    expect(connected.analytics.one('mcp_tool_called').properties.client_name).toBe('newer');
    const { analytics, rpc } = await authenticatedServer();
    await rpc('tools/call', { name: 'lookup', arguments: {} });
    expect(analytics.one('mcp_tool_called').properties.client_name).toBe('newer');
  });

  it.each([false, true])(
    'keeps failed initialize out of connection state with a prior success=%s',
    async (priorSuccess) => {
      await initializeClient();
      const connected = priorSuccess
        ? await initializeClient({}, { name: 'connection', version: '2.0.0' })
        : await authenticatedServer();
      connected.server.setRequestHandler(InitializeRequestSchema, () => {
        throw new Error('failed');
      });
      const response = await connected.rpc('initialize', {
        protocolVersion: 'failed-version',
        clientInfo: { name: 'failed', version: '9.0.0' },
        capabilities: {},
      });
      expect(response).toHaveProperty('error');
      await connected.rpc('tools/call', { name: 'lookup', arguments: {} });
      const properties = connected.analytics.one('mcp_tool_called').properties;
      expect(properties.client_name).toBe(priorSuccess ? 'connection' : CLIENT.name);
      expect(properties.protocol_version).toBe(priorSuccess ? '2025-06-18' : undefined);
    },
  );

  it.each([{ anonymousId: 'visitor' }, { userId: 'user-only' }, { oauthClientId: 'app-only' }, {}])(
    'remembers only when at least one key component is known: %j',
    async (id) => {
      const options = { identify: () => id };
      const first = await rawServer(options);
      await first.rpc('initialize', {
        protocolVersion: '2025-06-18',
        clientInfo: CLIENT,
        capabilities: {},
      });
      const { analytics, rpc } = await rawServer(options);
      await rpc('tools/call', { name: 'lookup', arguments: {} });
      expect(analytics.one('mcp_tool_called').properties.client_name).toBe(
        Object.keys(id).length ? CLIENT.name : undefined,
      );
    },
  );

  it('does not change client-seen attribution when only the remembered client is available', async () => {
    await initializeClient();
    const { analytics, rpc } = await authenticatedServer();
    await rpc('tools/call', {
      name: 'lookup',
      arguments: {},
      _meta: { 'io.modelcontextprotocol/clientInfo': {} },
    });
    expect(analytics.one('mcp_tool_called').properties.client_name).toBe(CLIENT.name);
    expect(analytics.one('mcp_client_seen').properties).not.toHaveProperty('client_name');
    expect(analytics.one('mcp_client_seen').properties).not.toHaveProperty('client_version');
  });

  it('shares request identity and remembered clients across resource, prompt, capability and declared events', async () => {
    await initializeClient();
    const { analytics, rpc, server } = await authenticatedServer({
      capabilityRequests: { capabilities: ['export'] },
      mcpEvents: true,
      eventRules: {
        tools: {
          lookup: {
            event: 'workspace_looked_up',
            properties: () => ({ oauth_client_id: 'spoofed', auth_method: 'spoofed' }),
          },
        },
      },
    });
    await rpc('tools/call', { name: 'lookup', arguments: {} });
    await rpc('resources/read', { uri: 'config://workspace' });
    await rpc('prompts/get', { name: 'audit' });
    await rpc('tools/call', { name: 'request_capability', arguments: { capability: 'export' } });
    for (const event of analytics.events) {
      expect(event.properties).toMatchObject({
        client_name: CLIENT.name,
        client_version: CLIENT.version,
        oauth_client_id: AUTH.clientId,
        auth_method: 'oauth',
      });
      expect(event.properties).not.toHaveProperty('token_scopes');
      expect(event.properties).not.toHaveProperty('country');
    }
    trackMcpEventSubscription(server, {
      action: 'created',
      subscriptionId: 'sub',
      eventName: 'update',
    });
    await wrapMcpEventSender(server, async () => ({ httpStatus: 200 }))({
      subscriptionId: 'sub',
      eventName: 'update',
      eventId: 'event',
    });
    for (const name of ['mcp_event_subscription_changed', 'mcp_event_delivered']) {
      expect(analytics.one(name).properties).not.toHaveProperty('oauth_client_id');
      expect(analytics.one(name).properties).not.toHaveProperty('auth_method');
    }
  });

  it.each([undefined, { userId: 'user', oauthClientId: 'override', authMethod: 'api_key' }])(
    'uses the same identity defaults and omissions as client seen: %j',
    async (id) => {
      const { analytics, rpc } = await rawServer({ identify: () => id });
      await rpc('initialize', {
        protocolVersion: '2025-06-18',
        clientInfo: CLIENT,
        capabilities: {},
      });
      await rpc('tools/call', { name: 'lookup', arguments: {} });
      const seen = analytics.one('mcp_client_seen').properties;
      const call = analytics.one('mcp_tool_called').properties;
      for (const key of ['oauth_client_id', 'auth_method']) {
        expect(call[key]).toBe(seen[key]);
        expect(Object.hasOwn(call, key)).toBe(Object.hasOwn(seen, key));
      }
    },
  );
});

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
      await rpc('tools/list', {});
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

  it('shares request identity and remembered clients across resource, prompt, feedback and declared events', async () => {
    await initializeClient();
    const { analytics, rpc, server } = await authenticatedServer({
      feedbackRequests: { capabilities: ['export'] },
      mcpEvents: true,
      eventRules: {
        tools: {
          lookup: {
            event: 'workspace_looked_up',
            properties: () => ({ oauth_client_id: 'spoofed', auth_method: 'spoofed' }),
          },
        },
      },
    });
    await rpc('tools/call', { name: 'lookup', arguments: {} });
    await rpc('resources/read', { uri: 'config://workspace' });
    await rpc('prompts/get', { name: 'audit' });
    await rpc('tools/call', {
      name: 'submit_feedback',
      arguments: { category: 'feature_request', capability: 'export' },
    });
    for (const event of analytics.events) {
      expect(event.properties).toMatchObject({
        client_name: CLIENT.name,
        client_version: CLIENT.version,
        oauth_client_id: AUTH.clientId,
        auth_method: 'oauth',
      });
      expect(event.properties).not.toHaveProperty('token_scopes');
      expect(event.properties).not.toHaveProperty('country');
    }
    trackMcpEventSubscription(server, {
      action: 'created',
      subscriptionId: 'sub',
      eventName: 'update',
    });
    await wrapMcpEventSender(server, async () => ({ httpStatus: 200 }))({
      subscriptionId: 'sub',
      eventName: 'update',
      eventId: 'event',
    });
    for (const name of ['mcp_event_subscription_changed', 'mcp_event_delivered']) {
      expect(analytics.one(name).properties).not.toHaveProperty('oauth_client_id');
      expect(analytics.one(name).properties).not.toHaveProperty('auth_method');
    }
  });

  it.each([undefined, { userId: 'user', oauthClientId: 'override', authMethod: 'api_key' }])(
    'uses the same identity defaults and omissions as client seen: %j',
    async (id) => {
      const { analytics, rpc } = await rawServer({ identify: () => id });
      await rpc('initialize', {
        protocolVersion: '2025-06-18',
        clientInfo: CLIENT,
        capabilities: {},
      });
      await rpc('tools/call', { name: 'lookup', arguments: {} });
      const seen = analytics.one('mcp_client_seen').properties;
      const call = analytics.one('mcp_tool_called').properties;
      for (const key of ['oauth_client_id', 'auth_method']) {
        expect(call[key]).toBe(seen[key]);
        expect(Object.hasOwn(call, key)).toBe(Object.hasOwn(seen, key));
      }
    },
  );
});

describe('MCP events contract', () => {
  it.each(['1.4.0', undefined])('includes server version only when known: %s', async (version) => {
    const { analytics, rpc, client, transport, server } = await rawServer(
      { feedbackRequests: { capabilities: ['export'] }, mcpEvents: true },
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
    await rpc('tools/call', {
      name: 'submit_feedback',
      arguments: { category: 'feature_request', capability: 'export' },
    });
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
      'mcp_feedback_submitted',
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
          feedbackRequests: { capabilities: ['export'] },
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
      await rpc('tools/list', {});
      await rpc('tools/call', { name: 'lookup', arguments: {} });
      await rpc('resources/read', { uri: 'config://workspace' });
      await rpc('prompts/get', { name: 'audit' });
      await rpc('tools/call', {
        name: 'submit_feedback',
        arguments: { category: 'feature_request', capability: 'export' },
      });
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
        'mcp_feedback_submitted',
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
    await rpc('tools/list', {});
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
    await rpc('tools/list', {});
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
    const { analytics, rpc, server } = await rawServer(
      {},
      {
        isError: true,
        content: [],
        _meta: { 'com.rudderstack/http_status': '401' },
      },
    );
    server.setRequestHandler(ListToolsRequestSchema, () => ({
      tools: [
        {
          name: 'lookup',
          inputSchema: {
            type: 'object',
            required: ['workspace_id'],
            properties: { workspace_id: { type: 'string' } },
          },
        },
      ],
    }));
    await rpc('tools/list', {});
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
      _meta: { 'com.rudderstack/interaction_id': '3f2c8a9e-5b1d-4c7a-9e2f-6a8b0c1d2e3f' },
    });
  await rpc('tools/call', { name: 'lookup', arguments: {} });
  expect(analytics.named('mcp_tool_called').map((e) => e.properties.retry_count)).toEqual([
    0,
    1,
    undefined,
  ]);
});
