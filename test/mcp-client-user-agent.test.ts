import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  InMemoryTransport as V2InMemoryTransport,
  McpServer as V2McpServer,
} from '@modelcontextprotocol/server';
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { wrapMcpServer, type WrapMcpServerOptions } from '../src/mcp/index.ts';
import { resetMcpMemory } from '../src/mcp/memory.ts';
import {
  clientFromUserAgent,
  USER_AGENT_CLIENTS,
  USER_AGENT_VERSION,
  USER_AGENT_VERSIONLESS,
} from '../src/mcp/util.ts';
import { setup } from './helpers.ts';
import { httpUserAgentExtra } from './mcp-helpers.ts';

/* eslint-disable @typescript-eslint/no-explicit-any -- raw JSON-RPC over both SDK lines' transports */

interface Case {
  name: string;
  user_agent: string | null;
  expected: { client_name: string; client_version?: string } | null;
}
const fixture = JSON.parse(
  readFileSync(
    new URL('../spec/fixtures/mcp-client-user-agent-v0.1.json', import.meta.url),
    'utf8',
  ),
) as {
  products: Record<string, string>;
  version_pattern: string;
  versionless_products: string[];
  cases: Case[];
};

describe('clientFromUserAgent (spec/fixtures/mcp-client-user-agent-v0.1.json)', () => {
  it('uses the shared product table, version pattern and versionless products', () => {
    expect(USER_AGENT_CLIENTS).toEqual(fixture.products);
    expect(USER_AGENT_VERSION.source).toBe(fixture.version_pattern);
    expect(USER_AGENT_VERSION.flags).toBe('');
    expect([...USER_AGENT_VERSIONLESS]).toEqual(fixture.versionless_products);
  });

  it.each(fixture.cases)('$name', ({ user_agent, expected }) => {
    const client = clientFromUserAgent(user_agent ?? undefined);
    expect(
      client && {
        client_name: client.name,
        ...(client.version !== undefined && { client_version: client.version }),
      },
    ).toEqual(expected ?? undefined);
  });

  it('reads the first product token in linear time', () => {
    const started = performance.now();
    expect(clientFromUserAgent(`a${' '.repeat(100_000)}b`)).toEqual({ name: 'other' });
    expect(performance.now() - started).toBeLessThan(500);
  });
});

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
  resetMcpMemory();
});

type Sdk = 'v1' | 'v2';
/** Where each SDK line's transport puts the HTTP request headers. */
const httpExtra = httpUserAgentExtra;

/** A stateless HTTP-style call: no initialize, the request carries its own headers. */
async function server(
  options: WrapMcpServerOptions,
  sdk: Sdk,
  userAgent: string | undefined,
  meta?: Record<string, unknown>,
) {
  const analytics = setup();
  const info = { name: 'ua-mcp', version: '1.0.0' };
  const result = () => ({ content: [] });
  const high = sdk === 'v1' ? new McpServer(info) : new V2McpServer(info);
  if (high instanceof McpServer) high.registerTool('lookup', {}, result);
  else high.registerTool('lookup', {}, result);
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
    params: { name: 'lookup', arguments: {}, ...(meta && { _meta: meta }) },
  } as any);
  expect((await reply).result).toEqual({ content: [] });
  await new Promise((resolve) => setImmediate(resolve));
  return analytics;
}

describe.each(['v1', 'v2'] as const)('built-in User-Agent client fallback (%s)', (sdk) => {
  it('handles an oversized inner whitespace run through the transport in linear time', async () => {
    const started = performance.now();
    const analytics = await server({}, sdk, `a${' '.repeat(100_000)}b`);
    expect(performance.now() - started).toBeLessThan(500);
    const props = analytics.one('mcp_tool_called').properties;
    expect(props).toMatchObject({ client_name: 'other', tool_status: 'success' });
    expect(props).not.toHaveProperty('client_version');
  });

  it('names the client on tool calls', async () => {
    const analytics = await server({}, sdk, 'claude-code/2.1.322 (cli)');
    expect(analytics.one('mcp_tool_called').properties).toMatchObject({
      client_name: 'claude-code',
      client_version: '2.1.322',
    });
  });

  it('names the client on client-seen for a stateless request without clientInfo', async () => {
    const analytics = await server({}, sdk, 'claude-code/2.1.322 (cli)', {
      'io.modelcontextprotocol/clientInfo': {},
    });
    for (const event of ['mcp_tool_called', 'mcp_client_seen'])
      expect(analytics.one(event).properties).toMatchObject({
        client_name: 'claude-code',
        client_version: '2.1.322',
      });
  });

  it('reports an unknown client as other and never sends the header', async () => {
    const userAgent = 'jane.doe@example.com/9.9 secret-agent';
    const analytics = await server({}, sdk, userAgent);
    const props = analytics.one('mcp_tool_called').properties;
    expect(props.client_name).toBe('other');
    expect(props).not.toHaveProperty('client_version');
    expect(JSON.stringify(analytics.events)).not.toContain('jane.doe');
  });

  it("runs after the app's clientInfoFallback", async () => {
    const analytics = await server(
      { clientInfoFallback: () => ({ name: 'app-client', version: '3' }) },
      sdk,
      'claude-code/2.1.322',
    );
    expect(analytics.one('mcp_tool_called').properties).toMatchObject({
      client_name: 'app-client',
      client_version: '3',
    });
  });

  it.each([undefined, { name: ' ', version: '' }])(
    'applies when clientInfoFallback returns no client: %j',
    async (client) => {
      const clientInfoFallback = vi.fn(() => client);
      const analytics = await server({ clientInfoFallback }, sdk, 'Claude/1.0');
      expect(clientInfoFallback).toHaveBeenCalledOnce();
      expect(analytics.one('mcp_tool_called').properties).toMatchObject({
        client_name: 'Anthropic/ClaudeAI',
        client_version: '1.0',
      });
    },
  );

  it('applies when a clientInfoFallback result getter throws', async () => {
    const analytics = await server(
      {
        clientInfoFallback: () => ({
          get name(): string {
            throw new Error('boom');
          },
        }),
      },
      sdk,
      'Cursor/1.7.4',
    );
    expect(analytics.one('mcp_tool_called').properties.client_name).toBe('Cursor');
  });

  it('ignores a partial clientInfoFallback result when a later getter throws', async () => {
    const analytics = await server(
      {
        clientInfoFallback: () => ({
          name: 'app-client',
          get version(): string {
            throw new Error('boom');
          },
        }),
      },
      sdk,
      'Cursor/1.7.4',
    );
    expect(analytics.one('mcp_tool_called').properties).toMatchObject({
      client_name: 'Cursor',
      client_version: '1.7.4',
    });
  });

  it.each(['name', 'version'] as const)(
    'falls through when a resolveClient result %s getter throws',
    async (key) => {
      const result: Record<string, string> = { name: 'app-client' };
      Object.defineProperty(result, key, {
        get(): string {
          throw new Error('boom');
        },
      });
      const analytics = await server({ resolveClient: () => result }, sdk, 'Cursor/1.7.4');
      expect(analytics.one('mcp_tool_called').properties).toMatchObject({
        client_name: 'Cursor',
        client_version: '1.7.4',
      });
    },
  );

  it('applies when clientInfoFallback throws', async () => {
    const analytics = await server(
      {
        clientInfoFallback: () => {
          throw new Error('boom');
        },
      },
      sdk,
      'Cursor/1.7.4',
    );
    expect(analytics.one('mcp_tool_called').properties.client_name).toBe('Cursor');
  });
});

it('leaves the client unnamed without a User-Agent', async () => {
  const analytics = await server({}, 'v1', undefined);
  expect(analytics.one('mcp_tool_called').properties).not.toHaveProperty('client_name');
});

it('reads a plain header record case-insensitively', async () => {
  const analytics = setup();
  const low = new McpServer({ name: 'ua-mcp', version: '1.0.0' });
  low.registerTool('lookup', {}, () => ({ content: [] }));
  wrapMcpServer(low, {});
  const [client, transport] = InMemoryTransport.createLinkedPair();
  const reply = new Promise<any>((resolve) => (client.onmessage = resolve));
  await client.start();
  await low.connect(transport);
  const onmessage = transport.onmessage!;
  transport.onmessage = (message: any, base: any) =>
    onmessage(message, { ...base, requestInfo: { headers: { 'User-Agent': 'Cursor/1.7.4' } } });
  closers.push(
    () => client.close(),
    () => low.close(),
  );
  await client.send({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'lookup', arguments: {} },
  } as any);
  await reply;
  await new Promise((resolve) => setImmediate(resolve));
  expect(analytics.one('mcp_tool_called').properties).toMatchObject({
    client_name: 'Cursor',
    client_version: '1.7.4',
  });
});
