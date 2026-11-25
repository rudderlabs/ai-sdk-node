import { PassThrough } from 'node:stream';
import {
  Server as V2Server,
  createMcpHandler,
  ProtocolError,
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

it.each(
  ['json', 'sse'].flatMap((mode) =>
    ['tools/call result', 'tools/call', 'resources/read', 'prompts/get'].map((label) => ({
      mode,
      label,
    })),
  ),
)(
  'modern 2026-07-28 HTTP successful delivery retains error_message ($mode $label)',
  async ({ mode, label }) => {
    const method = label.replace(' result', '');
    const event = (
      {
        'tools/call': 'mcp_tool_called',
        'resources/read': 'mcp_resource_read',
        'prompts/get': 'mcp_prompt_used',
      } as any
    )[method];
    const analytics = setup();
    const handler = createMcpHandler(
      () => {
        const server = new V2Server(
          { name: 'review', version: '1' },
          { capabilities: { tools: {}, resources: {}, prompts: {} } },
        );
        server.setRequestHandler('tools/list', () => ({
          tools: [{ name: 'lookup', inputSchema: { type: 'object' } }],
        }));
        server.setRequestHandler(method as any, () => {
          if (label.endsWith(' result'))
            return {
              resultType: 'complete',
              isError: true,
              content: [{ type: 'text', text: 'client failure' }],
            };
          throw new ProtocolError(-32603, 'client failure');
        });
        return wrapMcpServer(server as any, { captureContent: true });
      },
      { responseMode: mode as any },
    );
    closers.push(() => handler.close());
    const params =
      method === 'resources/read'
        ? { uri: 'db://review' }
        : { name: 'lookup', ...(method === 'tools/call' ? { arguments: {} } : {}) };
    const body = {
      jsonrpc: '2.0',
      id: 1,
      method,
      params: {
        ...params,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    };
    const request = new Request('http://localhost/mcp', {
      method: 'POST',
      headers: {
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
        'mcp-protocol-version': '2026-07-28',
        'mcp-method': method,
        'mcp-name': method === 'resources/read' ? 'db://review' : 'lookup',
      },
      body: JSON.stringify(body),
    });
    const response = await handler.fetch(request);
    const text = await response.text();
    await new Promise((done) => setImmediate(done));
    expect(response.status).toBe(200);
    expect(text).toContain('client failure');
    expect(analytics.one(event).properties.error_message).toContain('client failure');
  },
);

it.each(
  [false, true].flatMap((v2) =>
    ['interaction', 'session'].flatMap((scope) =>
      ['success', 'reject', 'close', 'timeout'].map((outcome) => ({ v2, scope, outcome })),
    ),
  ),
)(
  'held settlement never rewinds call timing ($v2 $scope $outcome)',
  async ({ v2, scope, outcome }) => {
    const analytics = setup();
    const low: any = v2
      ? new V2Server({ name: 'timing', version: '1' }, { capabilities: { tools: {} } })
      : new Server({ name: 'timing', version: '1' }, { capabilities: { tools: {} } });
    low.setRequestHandler(v2 ? 'tools/call' : CallToolRequestSchema, () => new Promise(() => {}));
    wrapMcpServer(low, { captureContent: true });
    let resolve!: () => void;
    let reject!: () => void;
    const delayed = new Promise<void>((yes, no) => {
      resolve = yes;
      reject = () => no(new Error('failed'));
    });
    const transport: any = {
      ...(scope === 'session' ? { sessionId: 'timing-session' } : {}),
      start: async () => {},
      close: async () => {},
      send: (message: any) => (message.id === 1 ? delayed : Promise.resolve()),
    };
    await low.connect(transport);
    closers.push(() => low.close());
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const at = (n: number) => vi.setSystemTime(10_000 + n);
    const call = (id: number) => ({
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: {
        name: 'lookup',
        arguments: {},
        ...(scope === 'interaction'
          ? { _meta: { 'com.rudderstack/interaction_id': '3f2c8a9e-5b1d-4c7a-9e2f-6a8b0c1d2e3f' } }
          : {}),
      },
    });
    at(0);
    transport.onmessage(call(1));
    await new Promise((done) => setImmediate(done));
    at(10);
    transport.send({ jsonrpc: '2.0', id: 1, result: TOOL_ERROR }).catch(() => {});
    at(20);
    transport.onmessage(call(2));
    await new Promise((done) => setImmediate(done));
    at(30);
    await transport.send({ jsonrpc: '2.0', id: 2, result: { content: [] } });
    await new Promise((done) => setImmediate(done));
    at(40);
    if (outcome === 'success') resolve();
    if (outcome === 'reject') reject();
    if (outcome === 'close') {
      transport.onclose();
      await new Promise((done) => setImmediate(done));
    }
    if (outcome === 'timeout') await vi.advanceTimersByTimeAsync(10_000);
    await new Promise((done) => setImmediate(done));
    at(50);
    transport.onmessage(call(3));
    await new Promise((done) => setImmediate(done));
    at(60);
    await transport.send({ jsonrpc: '2.0', id: 3, result: { content: [] } });
    await new Promise((done) => setImmediate(done));
    const second = analytics.named('mcp_tool_called').find((e) => e.properties.request_id === '2')!;
    // Call 2 began while call 1's response write was still held: its gap counts from that response.
    expect(second.properties.ms_since_previous_call).toBe(10);
    const third = analytics.named('mcp_tool_called').find((e) => e.properties.request_id === '3')!;
    expect(third.properties.ms_since_previous_call).toBe(20);
    expect(third.properties.duration_ms).toBe(10);
    resolve();
  },
);

it
  .skipIf(!global.gc)
  .each(
    [true, false].flatMap((capture) =>
      [false, true].flatMap((v2) => [false, true].map((success) => ({ capture, v2, success }))),
    ),
  )(
  'unresolved sends release response after timeout ($capture $v2 $success)',
  async ({ capture, v2, success }) => {
    const analytics = setup();
    const low: any = v2
      ? new V2Server({ name: 'retention', version: '1' }, { capabilities: { tools: {} } })
      : new Server({ name: 'retention', version: '1' }, { capabilities: { tools: {} } });
    low.setRequestHandler(v2 ? 'tools/call' : CallToolRequestSchema, () => new Promise(() => {}));
    wrapMcpServer(low, { captureContent: capture });
    const pending = new Promise<void>(() => {});
    const transport: any = { start: async () => {}, close: async () => {}, send: () => pending };
    await low.connect(transport);
    closers.push(() => low.close());
    transport.onmessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'lookup', arguments: {} },
    });
    await new Promise((done) => setImmediate(done));
    vi.useFakeTimers();
    const ref = (() => {
      const response = {
        jsonrpc: '2.0',
        id: 1,
        result: {
          ...TOOL_ERROR,
          isError: !success,
          structuredContent: { value: 'x'.repeat(100_000) },
        },
      };
      transport.send(response);
      return new WeakRef(response);
    })();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();
    await new Promise((done) => setImmediate(done));
    for (let i = 0; i < 5; i++) {
      global.gc!();
      await new Promise((done) => setImmediate(done));
    }
    expect(ref.deref() === undefined).toBe(true);
    expect(analytics.named('mcp_tool_called')).toHaveLength(1);
  },
);

it('documents Node transport acceptance and each SDK write guarantee', () => {
  const docs = readFileSync(new URL('../docs/mcp.md', import.meta.url), 'utf8');
  const changelog = readFileSync(new URL('../spec/CHANGELOG.md', import.meta.url), 'utf8');
  expect(docs).toContain('Transport acceptance does not guarantee that bytes reached the client');
  expect(changelog).toContain('Node.js after `transport.send()` resolves');
  expect(changelog).toContain('Python after the HTTP/SSE/stdio write itself');
  expect(changelog).toContain('Go after the observed write');
});
