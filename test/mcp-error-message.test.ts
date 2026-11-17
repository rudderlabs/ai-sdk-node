import { PassThrough } from 'node:stream';
import {
  Server as V2Server,
  InMemoryTransport as V2Memory,
  WebStandardStreamableHTTPServerTransport,
} from '@modelcontextprotocol/server';
import { StdioServerTransport as V2Stdio } from '@modelcontextprotocol/server/stdio';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import { readFileSync } from 'node:fs';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  ErrorCode,
  GetPromptRequestSchema,
  ListToolsRequestSchema,
  McpError,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { configure } from '../src/index.ts';
import { wrapMcpServer, type WrapMcpServerOptions } from '../src/mcp/index.ts';
import { resetMcpMemory } from '../src/mcp/memory.ts';
import { errorMessage } from '../src/mcp/util.ts';
import { setup } from './helpers.ts';

/* eslint-disable @typescript-eslint/no-explicit-any -- raw JSON-RPC requests and results */
/* eslint-disable @typescript-eslint/no-deprecated -- the low-level Server returns JSON-RPC errors as sent */

interface Case {
  name: string;
  result?: Record<string, unknown>;
  error?: Record<string, unknown>;
  write?: 'fails' | 'succeeds';
  expected: string | null;
}
const fixture = JSON.parse(
  readFileSync(new URL('../spec/fixtures/mcp-error-message-v0.1.json', import.meta.url), 'utf8'),
) as { cases: Case[] };

describe('errorMessage (spec/fixtures/mcp-error-message-v0.1.json)', () => {
  it.each(fixture.cases.filter((c) => !c.write))('$name', ({ result, error, expected }) => {
    setup();
    expect(errorMessage({ result, error })).toBe(expected ?? undefined);
  });
});

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
  resetMcpMemory();
  vi.useRealTimers();
});

const TOOL_ERROR = {
  isError: true,
  content: [{ type: 'text', text: 'Warehouse timed out for jane@example.com' }],
};

async function server(
  options: WrapMcpServerOptions,
  tool: () => unknown = () => TOOL_ERROR,
  config: Parameters<typeof configure>[0] = {},
) {
  const analytics = setup(config);
  const low = new Server(
    { name: 'errors-mcp', version: '1.0.0' },
    { capabilities: { tools: {}, resources: {}, prompts: {} } },
  );
  low.setRequestHandler(CallToolRequestSchema, tool as any);
  low.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: [{ name: 'lookup', inputSchema: { type: 'object' } }],
  }));
  low.setRequestHandler(ReadResourceRequestSchema, () => {
    throw new McpError(ErrorCode.InvalidParams, 'Resource db://jane@example.com not found');
  });
  low.setRequestHandler(GetPromptRequestSchema, () => {
    throw new McpError(ErrorCode.InternalError, 'Prompt store unavailable');
  });
  wrapMcpServer(low, options);
  const [client, transport] = InMemoryTransport.createLinkedPair();
  const replies = new Map<number, (message: any) => void>();
  client.onmessage = (message: any) => replies.get(message.id)?.(message);
  await client.start();
  await low.connect(transport);
  closers.push(
    () => client.close(),
    () => low.close(),
  );
  let nextId = 0;
  async function rpc(method: string, params: Record<string, unknown>) {
    const id = ++nextId;
    const reply = new Promise<any>((resolve) => replies.set(id, resolve));
    await client.send({ jsonrpc: '2.0', id, method, params } as any);
    const message = await reply;
    await new Promise((resolve) => setImmediate(resolve));
    return message;
  }
  return { analytics, rpc };
}

describe('error_message on failed MCP requests', () => {
  it('sends the masked text of an isError tool result with content capture', async () => {
    const { analytics, rpc } = await server({ captureContent: true });
    await rpc('tools/call', { name: 'lookup', arguments: {} });
    expect(analytics.one('mcp_tool_called').properties).toMatchObject({
      tool_status: 'error',
      error_message: 'Warehouse timed out for [email]',
    });
  });

  it('follows configure({ captureContent })', async () => {
    const { analytics, rpc } = await server({}, undefined, { captureContent: true });
    await rpc('tools/call', { name: 'lookup', arguments: {} });
    expect(analytics.one('mcp_tool_called').properties.error_message).toBe(
      'Warehouse timed out for [email]',
    );
  });

  it('is off by default', async () => {
    const { analytics, rpc } = await server({});
    await rpc('tools/call', { name: 'lookup', arguments: {} });
    expect(analytics.one('mcp_tool_called').properties).not.toHaveProperty('error_message');
  });

  it('is never sent on a successful call', async () => {
    const { analytics, rpc } = await server({ captureContent: true }, () => ({
      content: [{ type: 'text', text: 'all good' }],
    }));
    await rpc('tools/call', { name: 'lookup', arguments: {} });
    expect(analytics.one('mcp_tool_called').properties).not.toHaveProperty('error_message');
  });

  it('uses the JSON-RPC error message of a failed tool call', async () => {
    const { analytics, rpc } = await server({ captureContent: true }, () => {
      throw new McpError(ErrorCode.InvalidParams, 'workspace_id is required');
    });
    const reply = await rpc('tools/call', { name: 'lookup', arguments: {} });
    expect(reply.error).toBeDefined();
    expect(analytics.one('mcp_tool_called').properties).toMatchObject({
      tool_status: 'error',
      error_message: 'MCP error -32602: workspace_id is required',
    });
  });

  it('is sent on failed resource reads and prompt gets', async () => {
    const { analytics, rpc } = await server({ captureContent: true });
    await rpc('resources/read', { uri: 'db://x' });
    await rpc('prompts/get', { name: 'summary' });
    expect(analytics.one('mcp_resource_read').properties.error_message).toBe(
      'MCP error -32602: Resource db://[email] not found',
    );
    expect(analytics.one('mcp_prompt_used').properties.error_message).toBe(
      'MCP error -32603: Prompt store unavailable',
    );
  });

  it('applies the redact hook', async () => {
    const { analytics, rpc } = await server({ captureContent: true }, undefined, {
      redact: (text: string) => text.replace('Warehouse', '[system]'),
    });
    await rpc('tools/call', { name: 'lookup', arguments: {} });
    expect(analytics.one('mcp_tool_called').properties.error_message).toBe(
      '[system] timed out for [email]',
    );
  });

  it.each([
    [
      'the redact hook throws',
      () => {
        throw new Error('boom');
      },
    ],
    ['masking is off and the text is sensitive', false],
  ] as const)('is withheld when %s', async (_, redact) => {
    const { analytics, rpc } = await server({ captureContent: true }, undefined, {
      redact,
    });
    await rpc('tools/call', { name: 'lookup', arguments: {} });
    expect(analytics.one('mcp_tool_called').properties).not.toHaveProperty('error_message');
  });

  it('is not sent when the classifier reports a cancellation', async () => {
    const { analytics, rpc } = await server({
      captureContent: true,
      classifyToolError: () => 'cancelled',
    });
    await rpc('tools/call', { name: 'lookup', arguments: {} });
    expect(analytics.one('mcp_tool_called').properties).toMatchObject({ error_type: 'cancelled' });
    expect(analytics.one('mcp_tool_called').properties).not.toHaveProperty('error_message');
  });

  it('cannot be set by a declared tool event with capture off', async () => {
    const { analytics, rpc } = await server({
      eventRules: {
        tools: { lookup: { event: 'lookup_failed', properties: () => ({ error_message: 'raw' }) } },
      },
    });
    await rpc('tools/call', { name: 'lookup', arguments: {} });
    expect(analytics.one('lookup_failed').properties).not.toHaveProperty('error_message');
  });
});

const transports = [
  ['1.x memory', () => InMemoryTransport.createLinkedPair()[1], false],
  ['1.x stdio', () => new StdioServerTransport(new PassThrough(), new PassThrough()), false],
  ...[true, false].flatMap((stateful) =>
    [true, false].map(
      (json) =>
        [
          `1.x HTTP ${stateful ? 'stateful' : 'stateless'} ${json ? 'JSON' : 'SSE'}`,
          () =>
            new StreamableHTTPServerTransport({
              ...(stateful && { sessionIdGenerator: () => 'session' }),
              enableJsonResponse: json,
            }),
          false,
        ] as const,
    ),
  ),
  [
    '1.x legacy SSE',
    () =>
      new SSEServerTransport(
        '/messages',
        Object.assign(new PassThrough(), { writeHead() {} }) as any,
      ),
    false,
  ],
  ['2.x memory', () => V2Memory.createLinkedPair()[1], true],
  ['2.x stdio', () => new V2Stdio(new PassThrough(), new PassThrough()), true],
  ...[true, false].flatMap((stateful) =>
    [true, false].map(
      (json) =>
        [
          `2.x HTTP ${stateful ? 'stateful' : 'stateless'} ${json ? 'JSON' : 'SSE'}`,
          () =>
            new WebStandardStreamableHTTPServerTransport({
              ...(stateful && { sessionIdGenerator: () => 'session' }),
              enableJsonResponse: json,
            }),
          true,
        ] as const,
    ),
  ),
] as const;

async function writeHarness(make: () => any, v2: boolean, method = 'tools/call') {
  const analytics = setup();
  const low: any = v2
    ? new V2Server(
        { name: 'write-errors', version: '1' },
        { capabilities: { tools: {}, resources: {}, prompts: {} } },
      )
    : new Server(
        { name: 'write-errors', version: '1' },
        { capabilities: { tools: {}, resources: {}, prompts: {} } },
      );
  low.setRequestHandler(v2 ? 'tools/list' : ListToolsRequestSchema, () => ({
    tools: [{ name: 'lookup', inputSchema: { type: 'object' } }],
  }));
  low.setRequestHandler(
    v2
      ? method
      : (
          {
            'tools/call': CallToolRequestSchema,
            'resources/read': ReadResourceRequestSchema,
            'prompts/get': GetPromptRequestSchema,
          } as any
        )[method],
    () => new Promise(() => {}),
  );
  wrapMcpServer(low, {
    captureContent: true,
    eventRules: { tools: { lookup: { event: 'lookup_failed' } } },
  });
  const transport = make();
  const failure = new Error('stream closed');
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const originalPromise = new Promise<void>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  let throws = false;
  const sent: any[] = [];
  transport.send = (message: any, options: any) => {
    sent.push([message, options]);
    if (throws) throw failure;
    return originalPromise;
  };
  await low.connect(transport);
  closers.push(() => low.close());
  transport.onmessage({
    jsonrpc: '2.0',
    id: 1,
    method,
    params: { name: 'lookup', arguments: {}, uri: 'db://x' },
  });
  await new Promise((done) => setImmediate(done));
  const event = (
    {
      'tools/call': 'mcp_tool_called',
      'resources/read': 'mcp_resource_read',
      'prompts/get': 'mcp_prompt_used',
    } as any
  )[method] as string;
  return {
    analytics,
    transport,
    resolve,
    reject,
    originalPromise,
    failure,
    sent,
    event,
    throwOnSend: () => {
      throws = true;
    },
  };
}

describe.each(transports)('final response write: %s', (_, make, v2) => {
  it.each(['tools/call', 'resources/read', 'prompts/get', 'tools/call result'])(
    'holds %s and later declared events until success',
    async (label) => {
      const method = label.replace(' result', '');
      const h = await writeHarness(make, v2, method);
      const message = label.endsWith(' result')
        ? { jsonrpc: '2.0', id: 1, result: TOOL_ERROR }
        : { jsonrpc: '2.0', id: 1, error: { code: -32603, message: 'Final failure' } };
      const options = { relatedRequestId: 1 };
      const promise = h.transport.send(message, options);
      await new Promise((done) => setImmediate(done));
      expect(h.analytics.named(h.event)).toHaveLength(0);
      expect(h.analytics.named('lookup_failed')).toHaveLength(0);
      expect(h.sent).toEqual([[message, options]]);
      h.resolve();
      await promise;
      await new Promise((done) => setImmediate(done));
      expect(h.analytics.one(h.event).properties.error_message).toBe(
        label.endsWith(' result') ? 'Warehouse timed out for [email]' : 'Final failure',
      );
      if (method === 'tools/call')
        expect(h.analytics.names().slice(-2)).toEqual([h.event, 'lookup_failed']);
    },
  );

  it.each(
    ['reject', 'throw', 'close', 'timeout'].flatMap((outcome) =>
      ['tools/call', 'resources/read', 'prompts/get', 'tools/call result'].map((label) => ({
        outcome,
        label,
      })),
    ),
  )('omits $label text after $outcome and preserves send outcome', async ({ outcome, label }) => {
    const method = label.replace(' result', '');
    const h = await writeHarness(make, v2, method);
    if (outcome === 'timeout') vi.useFakeTimers();
    if (outcome === 'throw') h.throwOnSend();
    const message = label.endsWith(' result')
      ? { jsonrpc: '2.0', id: 1, result: TOOL_ERROR }
      : { jsonrpc: '2.0', id: 1, error: { code: -32603, message: 'Final failure' } };
    if (outcome === 'throw') expect(() => h.transport.send(message)).toThrow(h.failure);
    else {
      const promise = h.transport.send(message);
      const caught = promise.catch((error: unknown) => error);
      if (outcome === 'reject') {
        h.reject(h.failure);
        expect(await caught).toBe(h.failure);
      }
      if (outcome === 'close') h.transport.onclose();
      if (outcome === 'timeout') await vi.advanceTimersByTimeAsync(10_000);
    }
    await Promise.resolve();
    vi.useRealTimers();
    await new Promise((done) => setImmediate(done));
    expect(h.analytics.one(h.event).properties).not.toHaveProperty('error_message');
    if (outcome === 'timeout')
      expect(h.analytics.one(h.event).properties.duration_ms).toBeLessThan(1000);
    if (method === 'tools/call')
      expect(h.analytics.names().slice(-2)).toEqual([h.event, 'lookup_failed']);
    h.resolve();
    await h.originalPromise.catch(() => undefined);
    await new Promise((done) => setImmediate(done));
    expect(h.analytics.one(h.event).properties).not.toHaveProperty('error_message');
  });
});

it.each(fixture.cases.filter((c) => c.write))(
  'write fixture: $name',
  async ({ result, error, write, expected }) => {
    const h = await writeHarness(() => InMemoryTransport.createLinkedPair()[1], false);
    const message = { jsonrpc: '2.0', id: 1, ...(error ? { error } : { result }) };
    const promise = h.transport.send(message).catch((err: unknown) => err);
    if (write === 'fails') h.reject(h.failure);
    else h.resolve();
    await promise;
    await new Promise((done) => setImmediate(done));
    expect(h.analytics.one(h.event).properties.error_message).toBe(expected ?? undefined);
  },
);
