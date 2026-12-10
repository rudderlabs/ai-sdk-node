// Client-supplied interaction_id, trace_id and client_* values through the real server wrapper
// (spec/fixtures/mcp-traceparent-v0.1.json, spec/fixtures/mcp-client-info-v0.1.json).

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  ListResourceTemplatesRequestSchema,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import {
  InMemoryTransport as V2InMemoryTransport,
  McpServer as V2McpServer,
  Server as V2Server,
} from '@modelcontextprotocol/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ConfigureOptions } from '../src/index.ts';
import {
  trackMcpEventSubscription,
  wrapMcpServer,
  type WrapMcpServerOptions,
} from '../src/mcp/index.ts';
import { resetMcpMemory } from '../src/mcp/memory.ts';
import { setup, type FakeAnalytics } from './helpers.ts';
import { httpUserAgentExtra, rpcClient } from './mcp-helpers.ts';

/* eslint-disable @typescript-eslint/no-explicit-any -- raw JSON-RPC over both SDK lines' transports */
/* eslint-disable @typescript-eslint/no-deprecated -- low-level servers exercise resource-template discovery */

const UUID = '3f2c8a9e-5b1d-4c7a-9e2f-6a8b0c1d2e3f';
const MINTED = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const EMAIL_NAME = 'agent for jane.doe@example.com';
const MASKED_NAME = 'agent for [email]';
/** Masking withholds this name and the version fails its check, so initialize supplies no client. */
const FAILING_CLIENT = { name: 'x'.repeat(32_001), version: 'v1.2.3' };

const closers: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close().catch(() => undefined)));
  resetMcpMemory();
});

/** A real client and McpServer over in-memory transports, initialized with `clientInfo`. */
async function connected(
  clientInfo: { name: string; version: string; title?: string },
  options: WrapMcpServerOptions = {},
  config: ConfigureOptions = {},
): Promise<{ analytics: FakeAnalytics; server: McpServer; client: Client }> {
  const analytics = setup(config);
  const server = new McpServer({ name: 'values-mcp', version: '1.0.0' });
  server.registerTool('lookup', {}, () => ({ content: [] }));
  wrapMcpServer(server, options);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client(clientInfo);
  await client.connect(clientTransport);
  closers.push(() => client.close());
  return { analytics, server, client };
}

type Sdk = 'v1' | 'v2';
const httpExtra = httpUserAgentExtra;

/** One stateless HTTP-style `tools/call`: no initialize, its own `_meta` and User-Agent. */
async function statelessCall(
  sdk: Sdk,
  meta: Record<string, unknown>,
  userAgent?: string,
  options: WrapMcpServerOptions = {},
  args: Record<string, unknown> = {},
): Promise<FakeAnalytics> {
  const analytics = setup();
  const info = { name: 'values-mcp', version: '1.0.0' };
  const high = sdk === 'v1' ? new McpServer(info) : new V2McpServer(info);
  if (high instanceof McpServer) high.registerTool('lookup', {}, () => ({ content: [] }));
  else high.registerTool('lookup', {}, () => ({ content: [] }));
  wrapMcpServer(high as any, { identify: () => ({ userId: 'user-a' }), ...options });
  const [client, transport] = (
    sdk === 'v1' ? InMemoryTransport : V2InMemoryTransport
  ).createLinkedPair();
  const replies = new Map<number, (message: any) => void>();
  client.onmessage = (message: any) => replies.get(message.id)?.(message);
  await client.start();
  await high.connect(transport);
  const onmessage = transport.onmessage!;
  transport.onmessage = (message: any, base: any) =>
    onmessage(message, { ...base, ...(userAgent !== undefined && httpExtra(sdk, userAgent)) });
  closers.push(
    () => client.close(),
    () => high.close(),
  );
  const reply = new Promise<any>((resolve) => replies.set(1, resolve));
  await client.send({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'lookup', arguments: args, _meta: meta },
  } as any);
  expect((await reply).result).toEqual({ content: [] });
  await new Promise((resolve) => setImmediate(resolve));
  return analytics;
}

describe('client-supplied _meta IDs', () => {
  it.each(['Jane Doe row=Saffron', 'int_x', `{${UUID}}`, '00000000-0000-0000-0000-000000000000'])(
    'mints interaction_id over %j and keeps it out of call counting',
    async (sent) => {
      const { analytics, client } = await connected({ name: 'claude-code', version: '2.1.0' });
      const _meta = { 'com.rudderstack/interaction_id': sent };
      await client.callTool({ name: 'lookup', arguments: {}, _meta });
      await client.callTool({ name: 'lookup', arguments: {}, _meta });
      const calls = analytics.named('mcp_tool_called').map((e) => e.properties);
      for (const p of calls) {
        expect(p.interaction_id).toMatch(MINTED);
        // No session and no valid caller interaction: nothing to count calls in.
        expect(p).not.toHaveProperty('call_index');
      }
      expect(calls[0]!.interaction_id).not.toBe(calls[1]!.interaction_id);
      expect(JSON.stringify(analytics.events)).not.toContain(sent);
    },
  );

  it('keeps a UUID or 32-hex interaction_id as trimmed and counts calls in it', async () => {
    const { analytics, client } = await connected({ name: 'claude-code', version: '2.1.0' });
    const hex = '0AF7651916CD43DD8448EB211C80319C';
    for (const sent of [UUID, UUID, `\u00a0${hex}\t`])
      await client.callTool({
        name: 'lookup',
        arguments: {},
        _meta: { 'com.rudderstack/interaction_id': sent },
      });
    expect(
      analytics
        .named('mcp_tool_called')
        .map((e) => [e.properties.interaction_id, e.properties.call_index]),
    ).toEqual([
      [UUID, 0],
      [UUID, 1],
      [hex, 0],
    ]);
  });

  it('leaves out a free-text com.rudderstack/trace_id and keeps a 32-hex one', async () => {
    const { analytics, client } = await connected({ name: 'claude-code', version: '2.1.0' });
    const trace = '0af7651916cd43dd8448eb211c80319c';
    for (const sent of ['Jane Doe row=Saffron', trace])
      await client.callTool({
        name: 'lookup',
        arguments: {},
        _meta: { 'com.rudderstack/trace_id': sent },
      });
    const [free, hex] = analytics.named('mcp_tool_called').map((e) => e.properties);
    expect(free).not.toHaveProperty('trace_id');
    expect(hex!.trace_id).toBe(trace);
    expect(JSON.stringify(analytics.events)).not.toContain('Saffron');
  });
});

describe('client_name, client_title and client_version', () => {
  it('masks initialize clientInfo and leaves out a version that is not one', async () => {
    const { analytics, client } = await connected({
      name: EMAIL_NAME,
      title: "Jane's laptop jane.doe@example.com",
      version: 'v1.2.3',
    });
    await client.callTool({ name: 'lookup', arguments: {} });
    expect(analytics.one('mcp_client_seen').properties).toMatchObject({
      client_name: MASKED_NAME,
      client_title: "Jane's laptop [email]",
    });
    for (const event of ['mcp_client_seen', 'mcp_tool_called']) {
      const p = analytics.one(event).properties;
      expect(p.client_name).toBe(MASKED_NAME);
      expect(p).not.toHaveProperty('client_version');
    }
    expect(JSON.stringify(analytics.events)).not.toContain('jane.doe');
  });

  it("uses the built-in rules only: never the app's redact hook, even with redaction off", async () => {
    const redact = vi.fn(() => '[hooked]');
    for (const config of [{ redact }, { redact: false as const }]) {
      const { analytics, client } = await connected(
        { name: EMAIL_NAME, version: '2.1.0' },
        {},
        config,
      );
      await client.callTool({ name: 'lookup', arguments: {} });
      for (const event of ['mcp_client_seen', 'mcp_tool_called'])
        expect(analytics.one(event).properties).toMatchObject({
          client_name: MASKED_NAME,
          client_version: '2.1.0',
        });
      await client.close();
      resetMcpMemory();
    }
    expect(redact).not.toHaveBeenCalled();
  });

  it('skips an initialize client whose name and version both fail, for clientInfoFallback', async () => {
    const { analytics, client } = await connected(FAILING_CLIENT, {
      clientInfoFallback: () => ({ name: 'app-client', version: '3.0.0' }),
    });
    await client.callTool({ name: 'lookup', arguments: {} });
    expect(analytics.one('mcp_tool_called').properties).toMatchObject({
      client_name: 'app-client',
      client_version: '3.0.0',
    });
  });

  it('checks the clientInfoFallback result when no other source names a client', async () => {
    const { analytics, client } = await connected(FAILING_CLIENT, {
      clientInfoFallback: () => ({ name: EMAIL_NAME, version: 'v1.2.3' }),
    });
    await client.callTool({ name: 'lookup', arguments: {} });
    const p = analytics.one('mcp_tool_called').properties;
    expect(p.client_name).toBe(MASKED_NAME);
    expect(p).not.toHaveProperty('client_version');
    expect(JSON.stringify(analytics.events)).not.toContain('jane.doe');
  });

  it('checks resolveClient and clientInfoFallback results', async () => {
    const { analytics, client } = await connected(FAILING_CLIENT, {
      resolveClient: () => ({ name: `${EMAIL_NAME}\n`, version: 'latest' }),
      clientInfoFallback: () => ({ name: 'never-used', version: '9' }),
    });
    await client.callTool({ name: 'lookup', arguments: {} });
    const p = analytics.one('mcp_tool_called').properties;
    expect(p.client_name).toBe(MASKED_NAME);
    expect(p).not.toHaveProperty('client_version');
  });

  it('remembers only the checked initialize client', async () => {
    const identify = () => ({ userId: 'user-a' });
    const first = await connected({ name: EMAIL_NAME, version: 'v1.2.3' }, { identify });
    await first.client.close();
    // A later request on another connection, naming no client, gets the remembered one.
    const analytics = await statelessCall('v1', {}, undefined, { identify });
    const p = analytics.one('mcp_tool_called').properties;
    expect(p.client_name).toBe(MASKED_NAME);
    expect(p).not.toHaveProperty('client_version');
  });

  it('checks client_* properties a declared tool event returns', async () => {
    const { analytics, client } = await connected(
      { name: EMAIL_NAME, version: 'v1.2.3' },
      {
        eventRules: {
          tools: {
            lookup: {
              event: 'looked_up',
              properties: () => ({
                client_title: "Jane's laptop jane.doe@example.com",
                clientName: 'forged@example.com',
                client_version: '1.0.0',
              }),
            },
          },
        },
      },
    );
    await client.callTool({ name: 'lookup', arguments: {} });
    const p = analytics.one('looked_up').properties;
    expect(p).toMatchObject({ client_title: "Jane's laptop [email]", client_name: MASKED_NAME });
    expect(p).not.toHaveProperty('client_version');
    expect(JSON.stringify(analytics.events)).not.toContain('example.com');
  });

  it('masks the subscription event client_name', async () => {
    const { analytics, server } = await connected(
      { name: 'claude-code', version: '2.1.0' },
      { mcpEvents: true },
    );
    for (const clientName of [EMAIL_NAME, 'x'.repeat(32_001)])
      trackMcpEventSubscription(server, {
        action: 'created',
        subscriptionId: 'sub',
        eventName: 'updates',
        clientName,
      });
    const [masked, withheld] = analytics
      .named('mcp_event_subscription_changed')
      .map((e) => e.properties);
    expect(masked!.client_name).toBe(MASKED_NAME);
    expect(withheld).not.toHaveProperty('client_name');
  });
});

describe.each(['v1', 'v2'] as const)('stateless MCP requests (%s)', (sdk) => {
  const meta = (clientInfo: object) => ({ 'io.modelcontextprotocol/clientInfo': clientInfo });

  it('trims oversized values through the transport in linear time', async () => {
    const value = `\u3000a${' '.repeat(100_000)}a\n`;
    const started = performance.now();
    const analytics = await statelessCall(
      sdk,
      {
        ...meta({}),
        'com.rudderstack/interaction_id': value,
        'com.rudderstack/trace_id': value,
        traceparent: value,
        'io.modelcontextprotocol/aiInvocation': { model: value },
      },
      undefined,
      {
        identify: () => ({ userId: value, tokenScopes: [value] }),
        requestContext: { intents: [value] },
      },
      { request_context: { intent: value.replaceAll('a', 'b') } },
    );
    expect(performance.now() - started).toBeLessThan(500);
    const props = analytics.one('mcp_tool_called').properties;
    expect(props.interaction_id).toMatch(MINTED);
    expect(props).not.toHaveProperty('trace_id');
    expect(props).toMatchObject({
      intent: 'other',
      caller_model: 'unknown',
      tool_status: 'success',
    });
    expect(analytics.one('mcp_client_seen').properties.token_scopes).toEqual([
      `a${' '.repeat(63)}`,
    ]);
  });

  it.each([false, true])(
    'matches oversized resource URIs through the transport in linear time (error: %s)',
    async (error) => {
      const analytics = setup();
      const info = { name: 'values-mcp', version: '1.0.0' };
      const options = { capabilities: { resources: {} } };
      const high = sdk === 'v1' ? new Server(info, options) : new V2Server(info, options);
      const template = 'a/{x}/b/{y}/c';
      const list = () => ({ resourceTemplates: [{ name: 'repeated', uriTemplate: template }] });
      const read = () => {
        if (error) throw new Error('resource unavailable');
        return { contents: [] };
      };
      if (high instanceof Server) {
        high.setRequestHandler(ListResourceTemplatesRequestSchema, list);
        high.setRequestHandler(ReadResourceRequestSchema, read);
      } else {
        high.setRequestHandler('resources/templates/list', list);
        high.setRequestHandler('resources/read', read);
      }
      wrapMcpServer(high as any);
      const [client, transport] = (
        sdk === 'v1' ? InMemoryTransport : V2InMemoryTransport
      ).createLinkedPair();
      const replies = new Map<number, (message: any) => void>();
      client.onmessage = (message: any) => replies.get(message.id)?.(message);
      await client.start();
      await high.connect(transport);
      closers.push(
        () => client.close(),
        () => high.close(),
      );
      const rpc = rpcClient(client, replies);
      expect((await rpc('resources/templates/list', {})).result).toEqual(list());
      const started = performance.now();
      const reply = await rpc('resources/read', { uri: `a/${'/b/'.repeat(60_000)}x` });
      expect(performance.now() - started).toBeLessThan(500);
      if (error) expect(reply.error.message).toBe('resource unavailable');
      else expect(reply.result).toEqual({ contents: [] });
      expect(analytics.one('mcp_resource_read').properties).toMatchObject({
        resource_name: 'unknown',
        tool_status: error ? 'error' : 'success',
      });
    },
  );

  it('masks _meta clientInfo, including a title-only one', async () => {
    const analytics = await statelessCall(sdk, meta({ name: EMAIL_NAME, version: '2.1.0' }));
    for (const event of ['mcp_client_seen', 'mcp_tool_called'])
      expect(analytics.one(event).properties).toMatchObject({
        client_name: MASKED_NAME,
        client_version: '2.1.0',
      });
    resetMcpMemory();
    const titled = await statelessCall(sdk, meta({ title: "Jane's laptop jane.doe@example.com" }));
    expect(titled.one('mcp_client_seen').properties.client_title).toBe("Jane's laptop [email]");
  });

  it('skips a _meta clientInfo whose name and version both fail, for the User-Agent', async () => {
    const analytics = await statelessCall(sdk, meta(FAILING_CLIENT), 'claude-code/2.1.322 (cli)');
    for (const event of ['mcp_client_seen', 'mcp_tool_called'])
      expect(analytics.one(event).properties).toMatchObject({
        client_name: 'claude-code',
        client_version: '2.1.322',
      });
  });

  it('leaves out a User-Agent version the built-in rules would mask', async () => {
    const analytics = await statelessCall(sdk, {}, 'claude-code/10.0.0.12');
    const p = analytics.one('mcp_tool_called').properties;
    expect(p.client_name).toBe('claude-code');
    expect(p).not.toHaveProperty('client_version');
  });
});
