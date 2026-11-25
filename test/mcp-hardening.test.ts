import {
  McpServer as V2McpServer,
  inputRequired,
  InMemoryTransport as V2InMemoryTransport,
} from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  wrapMcpServer,
  trackMcpEventSubscription,
  type WrapMcpServerOptions,
} from '../src/mcp/index.ts';
import { resetMcpMemory } from '../src/mcp/memory.ts';
import { setup, FakeAnalytics } from './helpers.ts';

/* eslint-disable @typescript-eslint/no-explicit-any -- raw JSON-RPC preserves client-supplied ids */
/* eslint-disable @typescript-eslint/no-deprecated -- legacy elicitation is covered on purpose */
const sha = (text: string) =>
  `sha256:${createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 16)}`;
/** A client's interaction ID counts only as a UUID or 32 hex digits. */
const INTERACTION = '3f2c8a9e-5b1d-4c7a-9e2f-6a8b0c1d2e3f';
const captured: FakeAnalytics[] = [];
const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
  resetMcpMemory();
  for (const analytics of captured.splice(0)) expect(analytics.invalid()).toEqual([]);
});

async function connected(
  sdk: 'v1' | 'v2',
  options: WrapMcpServerOptions = {},
  clientInfo = { name: 'client', title: 'title', version: '1' },
  modern = false,
) {
  setup();
  const analytics = new FakeAnalytics();
  captured.push(analytics);
  const build = () => {
    const Server = sdk === 'v1' ? McpServer : V2McpServer;
    const server = new Server({ name: 'hardening-mcp', version: '1' });
    const config = {
      inputSchema: z.strictObject({ id: z.string(), zebra: z.string().optional() }),
    };
    const result = () => ({ content: [] });
    const tool =
      server instanceof McpServer
        ? server.registerTool('lookup', config, result)
        : server.registerTool('lookup', config, result);
    const question = {
      message: 'Confirm?',
      requestedSchema: { type: 'object' as const, properties: {} },
    };
    if (server instanceof McpServer) {
      server.registerTool('empty', {}, result);
      server.registerTool('ask', {}, async () => {
        await server.server.elicitInput(question);
        return result();
      });
    } else {
      server.registerTool('empty', {}, result);
      server.registerTool('ask', {}, async () => {
        await server.server.elicitInput(question);
        return result();
      });
      server.registerTool('pending', { inputSchema: z.object({}) }, (_args, ctx) =>
        ctx.mcpReq.inputResponses
          ? result()
          : inputRequired({
              inputRequests: { confirm: inputRequired.elicit(question) },
              requestState: 'shared-state',
            }),
      );
    }
    return { server, tool };
  };
  const { server, tool } = build();
  const Transport = sdk === 'v1' ? InMemoryTransport : V2InMemoryTransport;
  const [client, transport] = Transport.createLinkedPair();
  // 2026-07-28 is stateless: serveStdio builds one wrapped server per request.
  if (modern)
    closers.push(
      serveStdio(() => wrapMcpServer(build().server as V2McpServer, { ...options, analytics }), {
        transport: transport,
      }).close,
    );
  else wrapMcpServer(server, { ...options, analytics });
  (transport as any).sessionId = 'shared-session';
  const replies = new Map<string | number, (message: any) => void>();
  client.onmessage = (message: any) => {
    if (message.method === 'elicitation/create') {
      void client.send({
        jsonrpc: '2.0',
        id: message.id,
        result: { action: 'accept', content: {} },
      } as any);
    } else replies.get(message.id)?.(message);
  };
  await client.start();
  if (!modern) await server.connect(transport);
  closers.push(
    () => client.close(),
    () => server.close(),
  );
  let nextId = 100;
  async function rpc(
    method: string,
    params: Record<string, unknown>,
    id: string | number = ++nextId,
  ) {
    const reply = new Promise<any>((resolve) => replies.set(id, resolve));
    await client.send({ jsonrpc: '2.0', id, method, params } as any);
    const response = await reply;
    await new Promise((resolve) => setImmediate(resolve));
    return response;
  }
  if (!modern)
    await rpc('initialize', {
      protocolVersion: '2025-06-18',
      clientInfo,
      capabilities: { elicitation: { form: {} } },
    });
  return { analytics, server, tool, rpc };
}

describe.each(['v1', 'v2'] as const)('MCP event hardening (%s)', (sdk) => {
  const connect = (
    options?: WrapMcpServerOptions,
    clientInfo?: { name: string; title: string; version: string },
    modern?: boolean,
  ) => connected(sdk, options, clientInfo, modern);
  it('passes clientInfoFallback through the SDK adapter', async () => {
    const clientInfoFallback = vi.fn(() => ({ name: 'fallback', version: '2' }));
    const { analytics, rpc } = await connect(
      { clientInfoFallback },
      { name: '', title: '', version: '' },
    );
    const reply = await rpc('tools/call', { name: 'lookup', arguments: { id: 'ok' } });
    expect(reply.result).toEqual({ content: [] });
    expect(analytics.one('mcp_tool_called').properties).toMatchObject({
      client_name: 'fallback',
      client_version: '2',
    });
    expect(clientInfoFallback).toHaveBeenCalledWith({
      toolName: 'lookup',
      arguments: { id: 'ok' },
    });
  });
  it('fires a declared tool event only for a registered tool', async () => {
    const { analytics, rpc, tool } = await connect({
      eventRules: { tools: { lookup: { event: 'looked_up' } } },
    });
    await rpc('tools/call', { name: 'lookup', arguments: { id: 'ok' } });
    expect(analytics.named('looked_up')).toHaveLength(1);
    tool.remove();
    await rpc('tools/call', { name: 'lookup', arguments: { id: 'ok' } });
    expect(analytics.named('looked_up')).toHaveLength(1);
  });

  it('sorts argument names by code point and replaces unregistered ones', async () => {
    const { analytics, rpc } = await connect();
    await rpc('tools/call', { name: 'lookup', arguments: { zebra: 1, id: 1, evil: 1 } });
    expect(analytics.one('mcp_tool_called').properties).toMatchObject({
      argument_keys: ['unknown', 'id', 'zebra'],
      invalid_arguments: ['unknown', 'id', 'zebra'],
    });
  });

  it('reports an unknown tool as unknown', async () => {
    const { analytics, rpc } = await connect();
    await rpc('tools/call', { name: 'jane.doe@acme.com', arguments: {} });
    expect(analytics.one('mcp_tool_called').properties.tool_name).toBe('unknown');
  });
  it('keeps only currently registered tool and argument names, including declared events', async () => {
    const { analytics, tool, rpc } = await connect({
      eventRules: {
        tools: {
          lookup: {
            event: 'looked_up',
            properties: () => ({
              argument_keys: ['id', 'jane.doe@acme.com', 'secret', 'zebra'],
              invalid_arguments: ['jane.doe@acme.com', 'secret', 'id'],
              client_title: '\u0007bad\n  name',
              request_id: 'SELECT email FROM customers',
            }),
          },
        },
      },
    });
    await rpc('tools/call', {
      name: 'lookup',
      arguments: { id: 7, 'jane.doe@acme.com': 1, 'other-secret': 2, zebra: 3 },
    });
    expect(analytics.one('mcp_tool_called').properties).toMatchObject({
      tool_name: 'lookup',
      argument_keys: ['id', 'unknown', 'zebra'],
      invalid_arguments: ['id', 'unknown', 'zebra'],
    });
    expect(analytics.one('looked_up').properties).toMatchObject({
      tool_name: 'lookup',
      argument_keys: ['id', 'unknown', 'zebra'],
      invalid_arguments: ['id', 'unknown'],
      client_title: 'bad name',
    });
    expect(analytics.one('looked_up').properties.request_id).toBe('102');
    tool.remove();
    await rpc('tools/call', { name: 'lookup', arguments: { id: 'ok' } });
    await rpc('tools/call', { name: 'jane.doe@acme.com', arguments: { id: 'ok' } });
    await rpc('tools/call', { name: ' lookup ', arguments: { id: 'ok' } });
    await rpc('tools/call', { name: 'empty', arguments: { 'jane.doe@acme.com': 1, id: 'ok' } });
    expect(
      analytics
        .named('mcp_tool_called')
        .slice(1)
        .map((e) => [e.properties.tool_name, e.properties.argument_keys]),
    ).toEqual([
      ['unknown', ['unknown']],
      ['unknown', ['unknown']],
      ['unknown', ['unknown']],
      ['empty', ['unknown']],
    ]);
    expect(analytics.named('looked_up')).toHaveLength(1);
  });

  it('omits unsafe request ids from elicitation events too', async () => {
    const { analytics, rpc } = await connect();
    const response = await rpc(
      'tools/call',
      { name: 'ask', arguments: {} },
      'SELECT email FROM customers',
    );
    expect(response.id).toBe('SELECT email FROM customers');
    for (const event of ['mcp_tool_called', 'mcp_elicitation_completed']) {
      const p = analytics.one(event).properties;
      expect(p.tool_name).toBe('ask');
      expect(p.request_id).toBe(sha('SELECT email FROM customers'));
    }
  });

  if (sdk === 'v2')
    it.each([false, true])(
      'isolates pending input responses by user (async=%s)',
      async (asyncIdentify) => {
        let userId = 'alice';
        const { analytics, rpc } = await connect(
          {
            identify: () =>
              asyncIdentify
                ? Promise.resolve({ accountId: 'account', userId })
                : { accountId: 'account', userId },
          },
          undefined,
          true,
        );
        const _meta = {
          'com.rudderstack/interaction_id': INTERACTION,
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientInfo': { name: 'client', version: '1' },
          'io.modelcontextprotocol/clientCapabilities': { elicitation: { form: {} } },
        };
        const first = await rpc(
          'tools/call',
          { name: 'pending', arguments: {}, _meta },
          'alice-request',
        );
        expect(first.result).toMatchObject({ resultType: 'input_required' });
        await new Promise<void>((resolve) => setImmediate(resolve));
        userId = 'bob';
        await rpc('tools/call', {
          name: 'pending',
          arguments: {},
          _meta,
          requestState: 'shared-state',
          inputResponses: { confirm: { action: 'accept', content: {} } },
        });
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(analytics.one('mcp_elicitation_completed').properties).not.toHaveProperty(
          'request_id',
        );
        userId = 'alice';
        await rpc('tools/call', {
          name: 'pending',
          arguments: {},
          _meta,
          requestState: 'shared-state',
          inputResponses: { confirm: { action: 'accept', content: {} } },
        });
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(analytics.named('mcp_elicitation_completed').at(-1)?.properties.request_id).toBe(
          'sha256:b6b894066734ef93',
        );
        expect(
          analytics.named('mcp_tool_called').map((event) => event.properties.call_index),
        ).toEqual([0, 0]);
      },
    );

  if (sdk === 'v2')
    it.each([false, true])(
      'keeps anonymous callers apart without session or interaction (async=%s)',
      async (asyncIdentify) => {
        let anonymousId = 'anon-a';
        const { analytics, rpc } = await connect(
          {
            identify: () =>
              asyncIdentify
                ? Promise.resolve({ accountId: 'account', anonymousId })
                : { accountId: 'account', anonymousId },
          },
          undefined,
          true,
        );
        const _meta = {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientInfo': { name: 'client', version: '1' },
          'io.modelcontextprotocol/clientCapabilities': { elicitation: { form: {} } },
        };
        const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
        const resume = {
          requestState: 'shared-state',
          inputResponses: { confirm: { action: 'accept', content: {} } },
        };
        await rpc('tools/call', { name: 'pending', arguments: {}, _meta }, 'a-request');
        await settle();
        anonymousId = 'anon-b';
        await rpc('tools/call', { name: 'pending', arguments: {}, _meta, ...resume }, 'b-request');
        await settle();
        const completed = analytics.one('mcp_elicitation_completed').properties;
        expect(completed).not.toHaveProperty('request_id');
      },
    );

  if (sdk === 'v2')
    it('keeps one state key for a known user across anonymous ids', async () => {
      let anonymousId = 'anon-a';
      const { analytics, rpc } = await connect(
        { identify: () => ({ accountId: 'account', userId: 'alice', anonymousId }) },
        undefined,
        true,
      );
      const _meta = {
        'com.rudderstack/interaction_id': INTERACTION,
        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
        'io.modelcontextprotocol/clientInfo': { name: 'client', version: '1' },
        'io.modelcontextprotocol/clientCapabilities': { elicitation: { form: {} } },
      };
      await rpc('tools/call', { name: 'empty', arguments: {}, _meta });
      anonymousId = 'anon-b';
      await rpc('tools/call', { name: 'empty', arguments: {}, _meta });
      expect(analytics.named('mcp_client_seen')).toHaveLength(1);
      expect(
        analytics.named('mcp_tool_called').map((event) => event.properties.call_index),
      ).toEqual([0, 1]);
    });

  if (sdk === 'v2')
    it('counts calls per anonymous caller within a shared interaction', async () => {
      let anonymousId = 'anon-a';
      const { analytics, rpc } = await connect(
        { identify: () => ({ accountId: 'account', anonymousId }) },
        undefined,
        true,
      );
      const _meta = {
        'com.rudderstack/interaction_id': INTERACTION,
        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
        'io.modelcontextprotocol/clientInfo': { name: 'client', version: '1' },
        'io.modelcontextprotocol/clientCapabilities': { elicitation: { form: {} } },
      };
      await rpc('tools/call', { name: 'empty', arguments: {}, _meta });
      anonymousId = 'anon-b';
      await rpc('tools/call', { name: 'empty', arguments: {}, _meta });
      expect(
        analytics.named('mcp_tool_called').map((event) => event.properties.call_index),
      ).toEqual([0, 0]);
    });

  it.each(['SELECT email FROM customers', 'req-1', 7, 'r'.repeat(65), 'r'.repeat(64), 'req\n'])(
    'filters request_id %j without changing the response id',
    async (id) => {
      const { analytics, rpc } = await connect({
        eventRules: {
          tools: {
            lookup: { event: 'looked_up', properties: () => ({ request_id: 'forged-safe-id' }) },
          },
        },
      });
      const response = await rpc('tools/call', { name: 'lookup', arguments: { id: 'ok' } }, id);
      expect(response.id).toBe(id);
      const p = analytics.one('mcp_tool_called').properties;
      expect(p.request_id).toBe(typeof id === 'number' ? String(id) : sha(id));
      expect(analytics.one('looked_up').properties.request_id).toBe(p.request_id);
    },
  );

  it.each([
    ['\u0007bad\n  name', 'bad name'],
    ['x'.repeat(100), 'x'.repeat(64)],
    ['😀'.repeat(100), '😀'.repeat(64)],
    ['\u0007\n ', undefined],
    ['a'.repeat(63) + ' b', 'a'.repeat(63) + ' '],
    ['agent for jane.doe@example.com', 'agent for [email]'],
  ])('cleans and masks all client labels %j; none is a version', async (input, expected) => {
    const { analytics, rpc, server } = await connect(
      { mcpEvents: true },
      { name: input, title: input, version: input },
    );
    await rpc('tools/call', { name: 'lookup', arguments: { id: 'ok' } });
    trackMcpEventSubscription(server, {
      action: 'created',
      subscriptionId: 'sub',
      eventName: 'updates',
      clientName: input,
      arguments: { 'jane.doe@acme.com': 1 },
    });
    for (const event of ['mcp_client_seen', 'mcp_tool_called', 'mcp_event_subscription_changed']) {
      const p = analytics.one(event).properties;
      for (const key of event === 'mcp_client_seen'
        ? ['client_name', 'client_title']
        : ['client_name']) {
        if (expected) expect(p[key]).toBe(expected);
        else expect(p).not.toHaveProperty(key);
      }
      expect(p).not.toHaveProperty('client_version');
    }
    expect(analytics.one('mcp_event_subscription_changed').properties.argument_keys).toEqual([
      'unknown',
    ]);
  });

  it.each([false, true])(
    'isolates session counters by identified account and user (async=%s)',
    async (asyncIdentify) => {
      let userId = 'alice';
      let accountId = 'account-a';
      const identify = () =>
        asyncIdentify ? Promise.resolve({ userId, accountId }) : { userId, accountId };
      const { analytics, rpc } = await connect({ identify });
      for (const [account, user] of [
        ['account-a', 'alice'],
        ['account-a', 'bob'],
        ['account-b', 'bob'],
        ['account-a', 'alice'],
      ]) {
        accountId = account!;
        userId = user!;
        await rpc('tools/call', { name: 'lookup', arguments: { id: 'same' } });
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      expect(
        analytics
          .named('mcp_tool_called')
          .map((e) => [e.properties.call_index, e.properties.retry_count]),
      ).toEqual([
        [0, 0],
        [0, 0],
        [0, 0],
        [1, 1],
      ]);
    },
  );
});
