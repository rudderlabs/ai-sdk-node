import { PassThrough } from 'node:stream';
import { SSEServerTransport as SSE1 } from '@modelcontextprotocol/sdk/server/sse.js';
import { StdioServerTransport as Stdio1 } from '@modelcontextprotocol/sdk/server/stdio.js';
import { WebStandardStreamableHTTPServerTransport as Http1 } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { serveStdio, StdioServerTransport as Stdio2 } from '@modelcontextprotocol/server/stdio';
import { Client as Client1 } from '@modelcontextprotocol/sdk/client/index.js';
import { Client as Client2 } from '@modelcontextprotocol/client';
import { Server as Server1 } from '@modelcontextprotocol/sdk/server/index.js';
import { McpServer as McpServer1 } from '@modelcontextprotocol/sdk/server/mcp.js';
import { InMemoryTransport as Memory1 } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  Server as Server2,
  McpServer as McpServer2,
  ProtocolError,
  InMemoryTransport as Memory2,
  WebStandardStreamableHTTPServerTransport as Http2,
} from '@modelcontextprotocol/server';
import {
  CallToolRequestSchema,
  ElicitRequestSchema,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
  McpError,
} from '@modelcontextprotocol/sdk/types.js';
import { afterEach, expect, it, vi } from 'vitest';
import { wrapMcpServer } from '../src/mcp/index.ts';
import { memory, resetMcpMemory } from '../src/mcp/memory.ts';
import { setup } from './helpers.ts';
import { aiContext, currentContext, flush } from '../src/index.ts';

/* eslint-disable @typescript-eslint/no-explicit-any -- raw JSON-RPC requests and results */
/* eslint-disable @typescript-eslint/no-deprecated -- the low-level Server returns JSON-RPC errors as sent */

const tick = () => new Promise<void>((done) => setImmediate(done));
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(cleanups.splice(0).map((f) => f()));
  resetMcpMemory();
});
const failure = { isError: true, content: [{ type: 'text', text: 'delivered failure' }] };

async function completionBaseline(v2: boolean, kind: string, main: boolean) {
  const analytics = setup();
  const Server: any = v2 ? Server2 : Server1;
  const low = new Server(
    { name: 'completion-baseline', version: '1' },
    { capabilities: { tools: {}, resources: {}, prompts: {} } },
  );
  const method =
    kind === 'resource' ? 'resources/read' : kind === 'prompt' ? 'prompts/get' : 'tools/call';
  low.setRequestHandler(
    v2
      ? method
      : kind === 'resource'
        ? ReadResourceRequestSchema
        : kind === 'prompt'
          ? GetPromptRequestSchema
          : CallToolRequestSchema,
    () => new Promise(() => {}),
  );
  low.setRequestHandler(v2 ? 'tools/list' : ListToolsRequestSchema, () => ({
    tools: [{ name: 'lookup', inputSchema: { type: 'object' } }],
  }));
  low.setRequestHandler(v2 ? 'prompts/list' : ListPromptsRequestSchema, () => ({
    prompts: [{ name: 'lookup' }],
  }));
  wrapMcpServer(low, { captureContent: true });
  const bytes: string[] = [];
  let release!: () => void;
  const t: any = {
    start: async () => {},
    close: async () => {},
    send: (message: unknown) => {
      bytes.push(JSON.stringify(message));
      return new Promise<void>((done) => (release = done));
    },
  };
  await low.connect(t);
  cleanups.push(async () => {
    release?.();
    await low.close();
  });
  t.onmessage({
    jsonrpc: '2.0',
    id: 1,
    method,
    params: kind === 'resource' ? { uri: 'test://lookup' } : { name: 'lookup', arguments: {} },
  });
  await tick();
  const nested = { value: 'plain' };
  const exotic = ['bigint', 'boxed-number', 'boxed-string'].includes(kind);
  const result = {
    ...(v2 && method === 'tools/call' ? { resultType: 'complete' } : {}),
    isError: exotic,
    content: [{ type: 'text', text: exotic ? 'delivered failure' : 'success' }],
    structuredContent: {
      nested,
      value:
        kind === 'bigint'
          ? 1n
          : kind === 'boxed-number'
            ? new Number(1)
            : kind === 'boxed-string'
              ? new String('x')
              : 'plain',
    },
  };
  const response = { jsonrpc: '2.0', id: 1, result };
  if (main) Object.defineProperty(response, 'result', { enumerable: true, get: () => result });
  const descriptor = Object.getOwnPropertyDescriptor;
  let reads = 0;
  const spy = vi.spyOn(Object, 'getOwnPropertyDescriptor').mockImplementation((value, key) => {
    if (value === nested) reads++;
    return descriptor(value, key);
  });
  let sent: Promise<void>;
  try {
    sent = t.send(response);
  } finally {
    spy.mockRestore();
  }
  await tick();
  const beforeWrite = analytics.events.length;
  release();
  await sent;
  await tick();
  const events = analytics.events.map((event) => ({
    event: event.event,
    properties: Object.fromEntries(
      Object.entries(event.properties).filter(
        ([key]) => !['duration_ms', 'interaction_id'].includes(key),
      ),
    ),
  }));
  resetMcpMemory();
  return { reads, bytes, events, beforeWrite };
}

it.each(
  [false, true].flatMap((v2) => ['tool', 'resource', 'prompt'].map((kind) => ({ v2, kind }))),
)('successful completions are never copied and match main $v2 $kind', async ({ v2, kind }) => {
  const baseline = await completionBaseline(v2, kind, true);
  const actual = await completionBaseline(v2, kind, false);
  expect(actual.reads).toBe(0);
  expect(actual.beforeWrite).toBe(0);
  expect(actual.bytes).toEqual(baseline.bytes);
  expect(actual.events).toEqual(baseline.events);
});

it.each(
  [false, true].flatMap((v2) =>
    ['bigint', 'boxed-number', 'boxed-string'].map((kind) => ({ v2, kind })),
  ),
)('primitive serializers preserve main reads while holding $v2 $kind', async ({ v2, kind }) => {
  const original = Object.getOwnPropertyDescriptor(BigInt.prototype, 'toJSON');
  const toJSON = vi.fn(function (this: bigint) {
    return this.toString();
  });
  if (kind === 'bigint')
    Object.defineProperty(BigInt.prototype, 'toJSON', { configurable: true, value: toJSON });
  try {
    const baseline = await completionBaseline(v2, kind, true);
    const calls = toJSON.mock.calls.length;
    toJSON.mockClear();
    const actual = await completionBaseline(v2, kind, false);
    expect(actual.beforeWrite).toBe(0);
    expect(actual.bytes).toEqual(baseline.bytes);
    expect(actual.events).toEqual(baseline.events);
    expect(toJSON).toHaveBeenCalledTimes(calls);
  } finally {
    if (original) Object.defineProperty(BigInt.prototype, 'toJSON', original);
    else Reflect.deleteProperty(BigInt.prototype, 'toJSON');
  }
});

it.each([false, true])('held snapshots retain non-callable toJSON fields %s', async (v2) => {
  const analytics = setup();
  const Server: any = v2 ? Server2 : Server1;
  const result = {
    ...(v2 ? { resultType: 'complete' } : {}),
    ...failure,
    structuredContent: { toJSON: 'x', status: 429 },
  };
  const response = { jsonrpc: '2.0', id: 1, result };
  const bytes: string[] = [];
  let release!: () => void;
  const transport = () => ({
    start: async () => {},
    close: async () => {},
    send: (message: unknown) => {
      bytes.push(JSON.stringify(message));
      return new Promise<void>((done) => (release = done));
    },
  });
  const baseline = new Server({ name: 'json-data', version: '1' });
  const plain = transport();
  await baseline.connect(plain);
  const baselineSent = plain.send(response);
  release();
  await baselineSent;
  await baseline.close();
  const low = new Server({ name: 'json-data', version: '1' }, { capabilities: { tools: {} } });
  low.setRequestHandler(v2 ? 'tools/call' : CallToolRequestSchema, () => new Promise(() => {}));
  low.setRequestHandler(v2 ? 'tools/list' : ListToolsRequestSchema, async () => ({
    tools: [{ name: 'lookup', inputSchema: { type: 'object' } }],
  }));
  const classify = vi.fn((_name, copy) =>
    copy.structuredContent?.toJSON === 'x' ? 'rate_limit' : 'api_error',
  );
  wrapMcpServer(low, {
    captureContent: true,
    classifyToolError: classify,
    eventRules: {
      tools: {
        lookup: {
          event: 'lookup_failed',
          properties: (_args, value) => ({ json_data: value }),
        },
      },
    },
  });
  const t: any = transport();
  await low.connect(t);
  cleanups.push(async () => {
    release?.();
    await low.close();
  });
  t.onmessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'lookup', arguments: {} },
  });
  await tick();
  const sent = t.send(response);
  expect(analytics.named('mcp_tool_called')).toHaveLength(0);
  release();
  await sent;
  await tick();
  expect(bytes).toEqual([JSON.stringify(response), JSON.stringify(response)]);
  const props = analytics.one('mcp_tool_called').properties;
  expect(props.result_size_bytes).toBe(Buffer.byteLength(JSON.stringify(result)));
  expect(classify).toHaveBeenCalledTimes(1);
  expect(classify.mock.calls[0]![1].structuredContent).toEqual(result.structuredContent);
  expect(props.error_type).toBe('rate_limit');
  expect(analytics.one('lookup_failed').properties.json_data).toEqual(result.structuredContent);
});

it.each(
  [false, true].flatMap((v2) =>
    ['handler', 'queued'].flatMap((sender) =>
      ['success', 'reject', 'timeout', 'close'].map((outcome) => ({ v2, sender, outcome })),
    ),
  ),
)(
  'held error redaction retains request aiContext $v2 $sender $outcome',
  async ({ v2, sender, outcome }) => {
    const redactions: Array<string | undefined> = [];
    const classifications: Array<string | undefined> = [];
    const analytics = setup({
      redact: (text) => {
        const value = currentContext()?.accountId;
        redactions.push(value);
        return value ? text.replace(value, '[request value]') : text;
      },
    });
    const high: any = v2
      ? new McpServer2({ name: 'request-redaction', version: '1' })
      : new McpServer1({ name: 'request-redaction', version: '1' });
    const responses: any[] = [];
    const handlerContexts: Array<string | undefined> = [];
    high.registerTool('lookup', {}, () => {
      const value = currentContext()?.accountId;
      handlerContexts.push(value);
      const result = {
        ...(v2 ? { resultType: 'complete' } : {}),
        isError: true,
        content: [{ type: 'text', text: `failure for ${value}` }],
      };
      if (sender === 'handler') return result;
      // Model a response dispatched by a separate task, outside the handler's async chain.
      responses.push({ jsonrpc: '2.0', id: handlerContexts.length - 1, result });
      return new Promise(() => {});
    });
    wrapMcpServer(high, {
      captureContent: true,
      classifyToolError: () => {
        classifications.push(currentContext()?.accountId);
        return 'api_error';
      },
    });
    const writes: Array<{ resolve: () => void; reject: () => void }> = [];
    const t: any = {
      start: async () => {},
      close: async () => {},
      send: () =>
        new Promise<void>((resolve, reject) => {
          writes.push({ resolve, reject: () => reject(new Error('failed write')) });
        }),
    };
    await high.connect(t);
    cleanups.push(async () => {
      writes.forEach((w) => w.resolve());
      await high.close();
    });
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const values = ['private-workspace-A', 'private-workspace-B'];
    for (const [id, accountId] of values.entries())
      aiContext({ accountId }, () =>
        t.onmessage({
          jsonrpc: '2.0',
          id,
          method: 'tools/call',
          params: { name: 'lookup', arguments: {} },
        }),
      );
    await tick();
    await tick();
    expect(handlerContexts).toEqual(values);
    const sent: Promise<unknown>[] = [];
    aiContext({ accountId: 'unrelated-request' }, () => {
      for (const response of responses) sent.push(t.send(response).catch(() => {}));
    });
    expect(writes).toHaveLength(2);
    expect(analytics.named('mcp_tool_called')).toHaveLength(0);
    expect(redactions).toEqual([]);
    await aiContext({ accountId: 'unrelated-request' }, async () => {
      if (outcome === 'success') writes.forEach((w) => w.resolve());
      if (outcome === 'reject') writes.forEach((w) => w.reject());
      if (outcome === 'close') t.onclose();
      if (outcome === 'timeout') await vi.advanceTimersByTimeAsync(10_000);
    });
    await tick();
    const events = analytics.named('mcp_tool_called');
    expect(events).toHaveLength(2);
    expect(events.map((e) => e.properties.error_message)).toEqual(
      outcome === 'success'
        ? values.map(() => 'failure for [request value]')
        : [undefined, undefined],
    );
    expect(redactions).toEqual(outcome === 'success' ? values : []);
    // Failed writes deliberately omit error_message; another completion hook verifies context.
    expect(classifications).toEqual(values);
    writes.forEach((w) => w.resolve());
    await Promise.all(sent);
    await tick();
    expect(analytics.named('mcp_tool_called')).toHaveLength(2);
    expect(redactions).toEqual(outcome === 'success' ? values : []);
  },
);

it.each(
  [false, true].flatMap((v2) => ['accept', 'decline', 'cancel'].map((action) => ({ v2, action }))),
)(
  'a later elicitation event of the same request waits behind its held failed response $v2 $action',
  async ({ v2, action }) => {
    const analytics = setup();
    const low: any = v2
      ? new Server2({ name: 'order', version: '1' }, { capabilities: { tools: {} } })
      : new Server1({ name: 'order', version: '1' }, { capabilities: { tools: {} } });
    low.setRequestHandler(v2 ? 'tools/list' : ListToolsRequestSchema, () => ({
      tools: [{ name: 'lookup', inputSchema: { type: 'object' } }],
    }));
    let elicited!: Promise<unknown>;
    low.setRequestHandler(v2 ? 'tools/call' : CallToolRequestSchema, () => {
      elicited = low.elicitInput({
        mode: 'form',
        message: 'Confirm',
        requestedSchema: { type: 'object', properties: {} },
      });
      void elicited.catch(() => {});
      return {
        ...(v2 ? { resultType: 'complete' } : {}),
        isError: true,
        content: [{ type: 'text', text: 'delivered failure' }],
      };
    });
    wrapMcpServer(low, { captureContent: true });
    const [ct, st] = (v2 ? Memory2 : Memory1).createLinkedPair();
    const original = st.send.bind(st);
    let releaseWrite!: () => void;
    const writeGate = new Promise<void>((r) => {
      releaseWrite = r;
    });
    st.send = async (message: any, options: any) => {
      if (message.result?.isError) await writeGate;
      return original(message, options);
    };
    await low.connect(st);
    const Client: any = v2 ? Client2 : Client1;
    const client = new Client(
      { name: 'review', version: '1' },
      {
        capabilities: { elicitation: { form: {} } },
        ...(v2 ? { supportedProtocolVersions: ['2025-11-25'] } : {}),
      },
    );
    let releaseAnswer!: () => void;
    const answerGate = new Promise<void>((r) => {
      releaseAnswer = r;
    });
    client.setRequestHandler(v2 ? 'elicitation/create' : ElicitRequestSchema, async () => {
      await answerGate;
      return { action, ...(action === 'accept' ? { content: {} } : {}) };
    });
    await client.connect(ct);
    cleanups.push(async () => {
      releaseWrite();
      releaseAnswer();
      await client.close();
      await low.close();
    });
    const response = client.callTool({ name: 'lookup', arguments: {} });
    await tick();
    await tick();
    releaseAnswer();
    await elicited;
    await tick();
    const beforeWrite = analytics
      .names()
      .filter((n) => n === 'mcp_tool_called' || n === 'mcp_elicitation_completed');
    // Neither event goes out while the failed response is unwritten.
    expect(beforeWrite).toEqual([]);
    releaseWrite();
    await response;
    await tick();
    const order = analytics
      .names()
      .filter((n) => n === 'mcp_tool_called' || n === 'mcp_elicitation_completed');
    const events = analytics.events.filter(
      (e) => e.event === 'mcp_tool_called' || e.event === 'mcp_elicitation_completed',
    );
    const requestIds = events.map((e) => e.properties.request_id);
    const interactionIds = events.map((e) => e.properties.interaction_id);
    expect(requestIds[0]).toBe(requestIds[1]);
    expect(interactionIds[0]).toBe(interactionIds[1]);
    expect(order).toEqual(['mcp_tool_called', 'mcp_elicitation_completed']);
  },
);

it.each(
  [false, true].flatMap((v2) =>
    ['interaction', 'session'].flatMap((scope) =>
      ['list', 'identity'].flatMap((hook) =>
        ['success', 'reject', 'close', 'timeout'].map((outcome) => ({ v2, scope, hook, outcome })),
      ),
    ),
  ),
)(
  'the next call gap counts from a held response behind a pending hook $v2 $scope $hook $outcome',
  async ({ v2, scope, hook, outcome }) => {
    const analytics = setup();
    const low: any = v2
      ? new Server2({ name: 'async-timing', version: '1' }, { capabilities: { tools: {} } })
      : new Server1({ name: 'async-timing', version: '1' }, { capabilities: { tools: {} } });
    let unblock!: () => void;
    const gate = new Promise<void>((r) => {
      unblock = r;
    });
    let listed = 0;
    low.setRequestHandler(v2 ? 'tools/list' : ListToolsRequestSchema, async () => {
      if (hook === 'list' && listed++ === 0) await gate;
      return { tools: [{ name: 'lookup', inputSchema: { type: 'object' } }] };
    });
    low.setRequestHandler(v2 ? 'tools/call' : CallToolRequestSchema, () => new Promise(() => {}));
    let identified = 0;
    wrapMcpServer(low, {
      captureContent: true,
      ...(hook === 'identity'
        ? {
            identify: async () => {
              if (identified++ === 0) await gate;
              return { userId: 'same-user' };
            },
          }
        : {}),
    });
    let resolve!: () => void;
    let reject!: () => void;
    const delayed = new Promise<void>((yes, no) => {
      resolve = yes;
      reject = () => no(new Error('failed write'));
    });
    const transport: any = {
      ...(scope === 'session' ? { sessionId: 'fresh-session' } : {}),
      start: async () => {},
      close: async () => {},
      send: (m: any) => (m.id === 1 ? delayed : Promise.resolve()),
    };
    await low.connect(transport);
    cleanups.push(() => low.close());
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
    await tick();
    at(10);
    transport.send({ jsonrpc: '2.0', id: 1, result: failure }).catch(() => {});
    unblock();
    await tick();
    at(20);
    transport.onmessage(call(2));
    await tick();
    at(30);
    await transport.send({ jsonrpc: '2.0', id: 2, result: { content: [] } });
    await tick();
    at(40);
    if (outcome === 'success') resolve();
    if (outcome === 'reject') reject();
    if (outcome === 'close') transport.onclose();
    if (outcome === 'timeout') await vi.advanceTimersByTimeAsync(10_000);
    await tick();
    const events = analytics.named('mcp_tool_called').map((e) => ({
      id: e.properties.request_id,
      gap: e.properties.ms_since_previous_call,
      duration: e.properties.duration_ms,
    }));
    resolve();
    expect(events.find((e) => e.id === '2')?.gap).toBe(10);
  },
);

it.each(
  [false, true].flatMap((v2) =>
    ['rpc', 'result'].flatMap((source) =>
      [false, true].map((lookupPending) => ({ v2, source, lookupPending })),
    ),
  ),
)(
  'held writes snapshot each reused response error text $v2 $source $lookupPending',
  async ({ v2, source, lookupPending }) => {
    const redactions: Array<string | undefined> = [];
    const analytics = setup({
      redact: (text) => {
        redactions.push(currentContext()?.accountId);
        return text;
      },
    });
    const low: any = v2
      ? new Server2({ name: 'reuse-text', version: '1' }, { capabilities: { tools: {} } })
      : new Server1({ name: 'reuse-text', version: '1' }, { capabilities: { tools: {} } });
    low.setRequestHandler(v2 ? 'tools/call' : CallToolRequestSchema, () => new Promise(() => {}));
    let releaseLookup!: () => void;
    const lookupGate = new Promise<void>((done) => (releaseLookup = done));
    low.setRequestHandler(v2 ? 'tools/list' : ListToolsRequestSchema, async () => {
      if (lookupPending) await lookupGate;
      return { tools: [{ name: 'lookup', inputSchema: { type: 'object' } }] };
    });
    const classify = vi.fn((_name, result) => result.structuredContent?.errorType);
    const declaredKinds: unknown[] = [];
    wrapMcpServer(low, {
      captureContent: true,
      classifyToolError: classify,
      eventRules: {
        tools: {
          lookup: {
            event: 'lookup_failed',
            properties: (_args, value) => {
              declaredKinds.push(value?.errorType);
              return {};
            },
          },
        },
      },
    });
    const writes: Array<{ data: string; resolve: () => void }> = [];
    const t: any = {
      start: async () => {},
      close: async () => {},
      send: (message: unknown) => {
        const data = JSON.stringify(message);
        return new Promise<void>((resolve) => writes.push({ data, resolve }));
      },
    };
    await low.connect(t);
    cleanups.push(async () => {
      releaseLookup();
      writes.forEach((w) => w.resolve());
      await low.close();
    });
    for (const id of [1, 2])
      aiContext({ accountId: `request-${id}` }, () =>
        t.onmessage({
          jsonrpc: '2.0',
          id,
          method: 'tools/call',
          params: { name: 'lookup', arguments: {} },
        }),
      );
    await tick();
    const response: any = {
      jsonrpc: '2.0',
      id: 1,
      ...(source === 'rpc'
        ? { error: { code: -32602, message: 'first failure' } }
        : {
            result: {
              ...(v2 ? { resultType: 'complete' } : {}),
              isError: true,
              structuredContent: { errorType: 'cancelled' },
              content: [{ type: 'text', text: 'first failure' }],
            },
          }),
    };
    const first = t.send(response);
    await tick();
    if (source === 'result' && !lookupPending) {
      expect(classify).toHaveBeenCalledTimes(1);
      expect(declaredKinds).toEqual(['cancelled']);
    }
    response.id = 2;
    if (source === 'rpc') response.error.message = 'second failure';
    else {
      response.result.content[0].text = 'second failure';
      response.result.structuredContent.errorType = 'api_error';
    }
    const second = t.send(response);
    expect(writes).toHaveLength(2);
    expect(writes[0]?.data).toContain('first failure');
    expect(writes[1]?.data).toContain('second failure');
    expect(analytics.named('mcp_tool_called')).toHaveLength(0);
    expect(redactions).toEqual([]);
    writes[1]?.resolve();
    await second;
    await tick();
    expect(analytics.named('mcp_tool_called')).toHaveLength(lookupPending ? 0 : 1);
    expect(redactions).toEqual(lookupPending ? [] : ['request-2']);
    writes[0]?.resolve();
    await first;
    releaseLookup();
    await tick();
    const events = analytics.named('mcp_tool_called');
    expect(events).toHaveLength(2);
    if (source === 'result') {
      expect(events.find((e) => e.properties.request_id === '1')?.properties.error_type).toBe(
        'cancelled',
      );
      expect(events.find((e) => e.properties.request_id === '2')?.properties.error_type).toBe(
        'api_error',
      );
      expect(classify).toHaveBeenCalledTimes(2);
      expect(declaredKinds).toEqual(['cancelled', 'api_error']);
      expect(events.find((e) => e.properties.request_id === '1')?.properties).not.toHaveProperty(
        'error_message',
      );
    }
    expect(redactions).toEqual(
      source === 'rpc'
        ? lookupPending
          ? ['request-1', 'request-2']
          : ['request-2', 'request-1']
        : ['request-2'],
    );
    expect(events.find((e) => e.properties.request_id === '1')?.properties.error_message).toBe(
      source === 'rpc' ? 'first failure' : undefined,
    );
    expect(events.find((e) => e.properties.request_id === '2')?.properties.error_message).toBe(
      'second failure',
    );
  },
);

it.each(
  [false, true].flatMap((v2) =>
    ['both pending', 'second succeeds', 'first succeeds'].map((order) => ({ v2, order })),
  ),
)(
  'close releases every held write of a reused response object $v2 $order',
  async ({ v2, order }) => {
    const analytics = setup();
    const low: any = v2
      ? new Server2({ name: 'reuse', version: '1' }, { capabilities: { tools: {} } })
      : new Server1({ name: 'reuse', version: '1' }, { capabilities: { tools: {} } });
    low.setRequestHandler(v2 ? 'tools/call' : CallToolRequestSchema, () => new Promise(() => {}));
    wrapMcpServer(low, { captureContent: true });
    const resolvers: Array<() => void> = [];
    const t: any = {
      start: async () => {},
      close: async () => {},
      send: () => new Promise<void>((r) => resolvers.push(r)),
    };
    await low.connect(t);
    cleanups.push(() => low.close());
    for (const id of [1, 2])
      t.onmessage({
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: { name: 'lookup', arguments: {} },
      });
    await tick();
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const response = { jsonrpc: '2.0', id: 1, result: failure };
    t.send(response);
    response.id = 2;
    t.send(response);
    if (order === 'second succeeds') resolvers[1]?.();
    if (order === 'first succeeds') resolvers[0]?.();
    await tick();
    t.onclose();
    await tick();
    const beforeTimeout = analytics.named('mcp_tool_called').map((e) => e.properties.request_id);
    const timers = vi.getTimerCount();
    await vi.advanceTimersByTimeAsync(10_000);
    await tick();
    const afterTimeout = analytics.named('mcp_tool_called').map((e) => e.properties.request_id);
    resolvers.forEach((r) => r());
    expect(beforeTimeout).toHaveLength(2);
    expect(afterTimeout).toEqual(beforeTimeout);
    expect(timers).toBe(0);
  },
);

it.each(
  [false, true].flatMap((v2) =>
    ['tools/call', 'prompts/get'].flatMap((method) =>
      ['success', 'reject', 'throw', 'close', 'timeout'].flatMap((outcome) =>
        ['accept', 'decline', 'cancel'].map((action) => ({ v2, method, outcome, action })),
      ),
    ),
  ),
)(
  'blocked list releases later event after write settles $v2 $method $outcome $action',
  async ({ v2, method, outcome, action }) => {
    const analytics = setup();
    const low: any = v2
      ? new Server2(
          { name: 'blocked-list', version: '1' },
          { capabilities: { tools: {}, prompts: {} } },
        )
      : new Server1(
          { name: 'blocked-list', version: '1' },
          { capabilities: { tools: {}, prompts: {} } },
        );
    let releaseList!: () => void;
    const listGate = new Promise<void>((r) => {
      releaseList = r;
    });
    const isTool = method === 'tools/call';
    low.setRequestHandler(
      v2
        ? isTool
          ? 'tools/list'
          : 'prompts/list'
        : isTool
          ? ListToolsRequestSchema
          : ListPromptsRequestSchema,
      async () => {
        await listGate;
        return isTool
          ? { tools: [{ name: 'lookup', inputSchema: { type: 'object' } }] }
          : { prompts: [{ name: 'lookup' }] };
      },
    );
    let elicited!: Promise<unknown>;
    low.setRequestHandler(
      v2 ? method : isTool ? CallToolRequestSchema : GetPromptRequestSchema,
      () => {
        elicited = low.elicitInput({
          mode: 'form',
          message: 'Confirm',
          requestedSchema: { type: 'object', properties: {} },
        });
        void elicited.catch(() => {});
        if (!isTool)
          throw v2
            ? new ProtocolError(-32603, 'client failure')
            : new McpError(-32603, 'client failure');
        return {
          ...(v2 ? { resultType: 'complete' } : {}),
          isError: true,
          content: [{ type: 'text', text: 'client failure' }],
        };
      },
    );
    wrapMcpServer(low, { captureContent: true });
    const [ct, st] = (v2 ? Memory2 : Memory1).createLinkedPair();
    const send = st.send.bind(st);
    let releaseWrite!: () => void;
    let rejectWrite!: () => void;
    const writeGate = new Promise<void>((yes, no) => {
      releaseWrite = yes;
      rejectWrite = () => no(new Error('failed write'));
    });
    st.send = (message: any, options: any) => {
      if (!message.result?.isError && !message.error) return send(message, options);
      if (outcome === 'throw') throw new Error('failed write');
      return writeGate.then(() => send(message, options));
    };
    await low.connect(st);
    const Client: any = v2 ? Client2 : Client1;
    const client = new Client(
      { name: 'review', version: '1' },
      {
        capabilities: { elicitation: { form: {} } },
        ...(v2 ? { supportedProtocolVersions: ['2025-11-25'] } : {}),
      },
    );
    let releaseAnswer!: () => void;
    const answerGate = new Promise<void>((r) => {
      releaseAnswer = r;
    });
    client.setRequestHandler(v2 ? 'elicitation/create' : ElicitRequestSchema, async () => {
      await answerGate;
      return { action, ...(action === 'accept' ? { content: {} } : {}) };
    });
    await client.connect(ct);
    cleanups.push(async () => {
      releaseList();
      releaseWrite();
      releaseAnswer();
      await client.close();
      await low.close();
    });
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    void (
      isTool
        ? client.callTool({ name: 'lookup', arguments: {} })
        : client.getPrompt({ name: 'lookup' })
    ).catch(() => {});
    await tick();
    await tick();
    releaseAnswer();
    await elicited;
    await tick();
    if (outcome === 'success') releaseWrite();
    if (outcome === 'reject') rejectWrite();
    if (outcome === 'close') st.onclose!();
    if (outcome === 'timeout') await vi.advanceTimersByTimeAsync(10_000);
    await tick();
    await tick();
    const emitted = analytics.named('mcp_elicitation_completed').length;
    releaseList();
    await tick();
    expect(emitted).toBe(1);
  },
);

it.each(
  [false, true].flatMap((v2) =>
    ['success', 'reject', 'throw', 'close', 'timeout'].map((outcome) => ({ v2, outcome })),
  ),
)('held events release even if completion throws $v2 $outcome', async ({ v2, outcome }) => {
  const analytics = setup();
  const high: any = v2
    ? new McpServer2({ name: 'complete-throws', version: '1' })
    : new McpServer1({ name: 'complete-throws', version: '1' });
  let resolveWrite!: () => void;
  let rejectWrite!: () => void;
  const write = new Promise<void>((yes, no) => {
    resolveWrite = yes;
    rejectWrite = () => no(new Error('failed write'));
  });
  const t: any = {
    start: async () => {},
    close: async () => {},
    send: (m: any) => {
      if (m.result?.isError && outcome === 'throw') throw new Error('failed write');
      return m.result?.isError ? write : Promise.resolve();
    },
  };
  high.registerTool('lookup', {}, () => {
    void t.send({
      jsonrpc: '2.0',
      id: 'question',
      method: 'elicitation/create',
      params: { mode: 'form', message: 'Confirm', requestedSchema: { type: 'object' } },
    });
    return new Promise(() => {});
  });
  wrapMcpServer(high, { captureContent: true });
  await high.connect(t);
  cleanups.push(() => high.close());
  t.onmessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'lookup', arguments: {} },
  });
  await tick();
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  const result = {
    isError: true,
    get content(): any {
      throw new Error('completion getter');
    },
  };
  if (outcome === 'throw')
    expect(() => t.send({ jsonrpc: '2.0', id: 1, result })).toThrow('failed write');
  else void t.send({ jsonrpc: '2.0', id: 1, result }).catch(() => {});
  t.onmessage({ jsonrpc: '2.0', id: 'question', result: { action: 'decline' } });
  if (outcome === 'success') resolveWrite();
  if (outcome === 'reject') rejectWrite();
  if (outcome === 'close') t.onclose();
  if (outcome === 'timeout') await vi.advanceTimersByTimeAsync(10_000);
  await tick();
  await tick();
  expect(analytics.named('mcp_elicitation_completed')).toHaveLength(1);
  expect(vi.getTimerCount()).toBe(0);
  resolveWrite();
});

it.each(
  [false, true].flatMap((v2) =>
    ['success', 'reject'].flatMap((outcome) =>
      [
        ['accept', 'decline'],
        ['decline', 'cancel'],
        ['cancel', 'accept'],
      ].map(([first, second]) => ({ v2, outcome, first, second })),
    ),
  ),
)(
  'settlement keeps arrival order for older and new elicitation answers $v2 $outcome $first $second',
  async ({ v2, outcome, first, second }) => {
    const analytics = setup();
    const low: any = v2
      ? new McpServer2({ name: 'settle-order', version: '1' })
      : new McpServer1({ name: 'settle-order', version: '1' });
    let resolveWrite!: () => void;
    let rejectWrite!: () => void;
    const write = new Promise<void>((yes, no) => {
      resolveWrite = yes;
      rejectWrite = () => no(new Error('failed write'));
    });
    const t: any = {
      start: async () => {},
      close: async () => {},
      send: (m: any) => (m.id === 1 && m.result ? write : Promise.resolve()),
    };
    low.registerTool('lookup', {}, () => {
      for (const id of ['a', 'b'])
        void t.send({
          jsonrpc: '2.0',
          id,
          method: 'elicitation/create',
          params: { mode: 'form', message: 'Confirm', requestedSchema: { type: 'object' } },
        });
      return new Promise(() => {});
    });
    wrapMcpServer(low, { captureContent: true });
    await low.connect(t);
    cleanups.push(() => low.close());
    t.onmessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'lookup', arguments: {} },
    });
    await tick();
    const sent = t.send({
      jsonrpc: '2.0',
      id: 1,
      result: { isError: true, content: [{ type: 'text', text: 'failure' }] },
    });
    t.onmessage({ jsonrpc: '2.0', id: 'a', result: { action: first, content: {} } });
    // A newly arrived answer in the send caller's continuation races the held answer.
    const receive = () =>
      t.onmessage({ jsonrpc: '2.0', id: 'b', result: { action: second, content: {} } });
    const arrived = sent.then(receive, receive);
    if (outcome === 'reject') rejectWrite();
    else resolveWrite();
    await arrived;
    await tick();
    const actions = analytics
      .named('mcp_elicitation_completed')
      .map((e) => e.properties.elicitation_action);
    const requestIds = analytics
      .named('mcp_elicitation_completed')
      .map((e) => e.properties.request_id);
    expect(actions).toEqual([first, second]);
    expect(new Set(requestIds).size).toBe(1);
  },
);

it.each(
  [false, true].flatMap((v2) =>
    [false, true].flatMap((capture) =>
      ['rule', 'classifier', 'analytics'].map((hook) => ({ v2, capture, hook })),
    ),
  ),
)(
  'real callback reentry preserves original identity $v2 $capture $hook',
  async ({ v2, capture, hook }) => {
    const analytics = setup();
    const high: any = v2
      ? new McpServer2({ name: 'real-reentry', version: '1' })
      : new McpServer1({ name: 'real-reentry', version: '1' });
    const low = high.server;
    high.registerTool('lookup', {}, () => ({
      ...(v2 ? { resultType: 'complete' } : {}),
      isError: true,
      content: [{ type: 'text', text: 'failure' }],
    }));
    let answer: Promise<unknown> | undefined;
    const elicit = () => {
      answer = low.elicitInput({
        mode: 'form',
        message: 'Confirm',
        requestedSchema: { type: 'object', properties: {} },
      });
      void answer!.catch(() => {});
    };
    const track = analytics.track.bind(analytics);
    analytics.track = (message) => {
      track(message);
      if (hook === 'analytics' && message.event === 'mcp_tool_called') elicit();
    };
    wrapMcpServer(high, {
      captureContent: capture,
      identify: () => ({ userId: 'request-user', accountId: 'request-account' }),
      classifyToolError: () => {
        if (hook === 'classifier') elicit();
        return 'api_error';
      },
      eventRules: {
        tools: {
          lookup: {
            event: 'lookup_failed',
            properties: () => {
              if (hook === 'rule') elicit();
              return {};
            },
          },
        },
      },
    });
    const [ct, st] = (v2 ? Memory2 : Memory1).createLinkedPair();
    await high.connect(st);
    const Client: any = v2 ? Client2 : Client1;
    const client = new Client(
      { name: 'review', version: '1' },
      {
        capabilities: { elicitation: { form: {} } },
        ...(v2 ? { supportedProtocolVersions: ['2025-11-25'] } : {}),
      },
    );
    client.setRequestHandler(v2 ? 'elicitation/create' : ElicitRequestSchema, () => ({
      action: 'decline',
    }));
    await client.connect(ct);
    cleanups.push(async () => {
      await client.close();
      await high.close();
    });
    await client.callTool({ name: 'lookup', arguments: {} });
    await tick();
    await answer;
    await tick();
    const tool = analytics.one('mcp_tool_called'),
      elicitation = analytics.one('mcp_elicitation_completed');
    expect(elicitation.userId).toBe('request-user');
    expect(elicitation.properties.account_id).toBe('request-account');
    expect(elicitation.properties.request_id).toBe(tool.properties.request_id);
    expect(elicitation.properties.interaction_id).toBe(tool.properties.interaction_id);
    expect(elicitation.properties.tool_name).toBe('lookup');
  },
);

it.each(
  [false, true].flatMap((v2) =>
    ['off-result', 'off-rpc', 'split-result', 'split-rpc', 'on-success'].map((mode) => ({
      v2,
      mode,
    })),
  ),
)(
  'response capture waits for a successful write even when capture is off $v2 $mode',
  async ({ v2, mode }) => {
    const analytics = setup();
    const countsAtFlush: number[] = [];
    Object.assign(analytics, {
      flush: (done: () => void) => {
        countsAtFlush.push(analytics.named('mcp_tool_called').length);
        done();
      },
    });
    const low: any = v2
      ? new Server2({ name: 'no-write-wait', version: '1' }, { capabilities: { tools: {} } })
      : new Server1({ name: 'no-write-wait', version: '1' }, { capabilities: { tools: {} } });
    low.setRequestHandler(v2 ? 'tools/list' : ListToolsRequestSchema, () => ({
      tools: [{ name: 'lookup', inputSchema: { type: 'object' } }],
    }));
    let returned = false;
    low.setRequestHandler(v2 ? 'tools/call' : CallToolRequestSchema, () => {
      returned = true;
      if (mode.endsWith('rpc'))
        throw v2 ? new ProtocolError(-32603, 'failure') : new McpError(-32603, 'failure');
      return {
        ...(v2 ? { resultType: 'complete' } : {}),
        isError: mode !== 'on-success',
        content: [{ type: 'text', text: 'response' }],
      };
    });
    wrapMcpServer(low, {
      captureContent: mode.startsWith('split')
        ? { default: true, errorMessage: false }
        : mode === 'on-success',
    });
    let release!: () => void;
    const write = new Promise<void>((r) => {
      release = r;
    });
    // A write observer attaches a .then to this promise; the protocol's native await does not.
    const observe = vi.spyOn(write, 'then');
    let flushed!: Promise<boolean>;
    const t: any = {
      start: async () => {},
      close: async () => {},
      send: () => {
        expect(returned).toBe(true);
        flushed = flush();
        return write;
      },
    };
    await low.connect(t);
    cleanups.push(async () => {
      release();
      await low.close();
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    t.onmessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'lookup', arguments: {} },
    });
    await tick();
    expect(await flushed).toBe(true);
    expect(countsAtFlush).toEqual([0]);
    expect(analytics.named('mcp_tool_called')).toHaveLength(0);
    expect(observe).toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(1);
    release();
    await tick();
    expect(analytics.named('mcp_tool_called')).toHaveLength(1);
  },
);

const snapshotFields = [
  'error.code',
  'error.message',
  'error.data',
  'isError',
  'resultType',
  'content.text',
  'content.type',
  'content.size',
  'structuredContent',
  'nextCursor',
  'structured.nextCursor',
  'structured.next_cursor',
  'meta.status',
  'structured.status',
  'structured.statusCode',
  'classifier.input',
  'classifier.output',
  'invalid_arguments',
  'declared.when',
  'declared.properties',
  'declared.output',
  'declared.content',
  'request.identity',
];
it.each(
  [false, true].flatMap((v2) =>
    snapshotFields.flatMap((field) =>
      ([
        'classifier.output',
        'invalid_arguments',
        'declared.when',
        'declared.properties',
        'declared.output',
        'request.identity',
      ].includes(field)
        ? [false]
        : [false, true]
      ).map((lookupPending) => ({ v2, field, lookupPending })),
    ),
  ),
)(
  'held field snapshot $v2 $field with reused response behind pending lookup $lookupPending',
  async ({ v2, field, lookupPending }) => {
    const analytics = setup();
    const low: any = v2
      ? new Server2({ name: 'fields', version: '1' }, { capabilities: { tools: {} } })
      : new Server1({ name: 'fields', version: '1' }, { capabilities: { tools: {} } });
    low.setRequestHandler(v2 ? 'tools/call' : CallToolRequestSchema, () => new Promise(() => {}));
    let releaseLookup!: () => void;
    const lookupGate = new Promise<void>((done) => (releaseLookup = done));
    low.setRequestHandler(v2 ? 'tools/list' : ListToolsRequestSchema, async () => {
      if (lookupPending) await lookupGate;
      return {
        tools: [
          {
            name: 'lookup',
            inputSchema: {
              type: 'object',
              properties: { value: { type: 'object', const: { valid: true } } },
            },
          },
        ],
      };
    });
    const args = { value: { valid: false } };
    const output = { nested: { value: 'first' } };
    let classification = 'rate_limit';
    const classified: unknown[] = [];
    const seen: unknown[] = [];
    wrapMcpServer(low, {
      captureContent: true,
      classifyToolError: (_name, result) => {
        classified.push((result.structuredContent as any)?.label);
        return field === 'classifier.input'
          ? (result.structuredContent as any)?.label
          : field === 'classifier.output'
            ? classification
            : undefined;
      },
      eventRules: {
        tools: {
          lookup: {
            event: 'lookup_failed',
            when: (input) => field !== 'declared.when' || input.value.valid === false,
            properties: (input, value) => {
              seen.push([input.value.valid, value?.label]);
              return output;
            },
          },
        },
      },
    });
    const releases: Array<() => void> = [];
    const t: any = {
      start: async () => {},
      close: async () => {},
      send: () =>
        new Promise<void>((done) => {
          releases.push(done);
        }),
    };
    await low.connect(t);
    cleanups.push(async () => {
      releaseLookup();
      releases.forEach((release) => release());
      await low.close();
    });
    const request = {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'lookup', arguments: args },
    };
    t.onmessage(request);
    if (lookupPending) t.onmessage({ ...request, id: 2 });
    await tick();
    const result: any = {
      ...(v2 ? { resultType: 'complete' } : {}),
      isError: true,
      content: [{ type: 'text', text: 'first failure' }],
      structuredContent: { label: 'rate_limit' },
    };
    if (field.includes('Cursor'))
      (field === 'nextCursor' ? result : result.structuredContent).nextCursor = 'first';
    if (field === 'structured.next_cursor') result.structuredContent.next_cursor = 'first';
    if (field === 'meta.status') result._meta = { 'com.rudderstack/http_status': 429 };
    if (field === 'structured.status') result.structuredContent.status = 429;
    if (field === 'structured.statusCode') result.structuredContent.statusCode = 429;
    const response: any = {
      jsonrpc: '2.0',
      id: 1,
      ...(field.startsWith('error.')
        ? { error: { code: -32602, message: 'first failure', data: { unused: 'first' } } }
        : { result }),
    };
    if (field === 'declared.content') {
      delete result.structuredContent;
      result.content[0].text = '{"label":"rate_limit"}';
    }
    const size = Buffer.byteLength(JSON.stringify(result));
    const sent = t.send(response);
    await tick();
    expect(analytics.named('mcp_tool_called')).toHaveLength(0);
    switch (field) {
      case 'error.code':
        response.error.code = -32603;
        break;
      case 'error.message':
        response.error.message = 'second failure';
        break;
      case 'error.data':
        response.error.data.unused = 'second';
        break;
      case 'isError':
        result.isError = false;
        break;
      case 'resultType':
        result.resultType = 'input_required';
        result.inputRequests = { changed: { method: 'elicitation/create' } };
        break;
      case 'content.text':
        result.content[0].text = 'second failure';
        break;
      case 'content.type':
        result.content[0].type = 'image';
        break;
      case 'content.size':
        result.content.push({ type: 'image', data: 'x'.repeat(200) });
        break;
      case 'structuredContent':
        result.structuredContent = { label: 'auth_error' };
        break;
      case 'nextCursor':
        delete result.nextCursor;
        break;
      case 'structured.nextCursor':
        delete result.structuredContent.nextCursor;
        break;
      case 'structured.next_cursor':
        delete result.structuredContent.next_cursor;
        break;
      case 'meta.status':
        result._meta['com.rudderstack/http_status'] = 401;
        break;
      case 'structured.status':
        result.structuredContent.status = 401;
        break;
      case 'structured.statusCode':
        result.structuredContent.statusCode = 401;
        break;
      case 'classifier.input':
        result.structuredContent.label = 'auth_error';
        break;
      case 'classifier.output':
        classification = 'auth_error';
        break;
      case 'invalid_arguments':
      case 'declared.when':
      case 'declared.properties':
        args.value.valid = true;
        break;
      case 'declared.content':
        result.content[0].text = '{"label":"auth_error"}';
        break;
      case 'declared.output':
        output.nested.value = 'second';
        break;
      case 'request.identity':
        request.id = 2;
        request.params.name = 'changed';
        break;
    }
    const secondSize = Buffer.byteLength(JSON.stringify(result));
    const second = lookupPending ? t.send(Object.assign(response, { id: 2 })) : undefined;
    releases.forEach((release) => release());
    await sent;
    await second;
    releaseLookup();
    await tick();
    const p = analytics
      .named('mcp_tool_called')
      .find((e) => e.properties.request_id === '1')!.properties;
    expect(p.request_id).toBe('1');
    expect(p.tool_name).toBe('lookup');
    expect(p.tool_status).toBe('error');
    expect(p.error_type).toBe(
      field.startsWith('error.')
        ? 'invalid_request'
        : field.includes('status') || field.startsWith('classifier.')
          ? 'rate_limit'
          : 'invalid_request',
    );
    expect(p.error_message).toBe(
      field === 'declared.content' ? '{"label":"rate_limit"}' : 'first failure',
    );
    if (!field.startsWith('error.')) {
      expect(p.is_error_result).toBe(true);
      expect(p.result_size_bytes).toBe(size);
      expect(p.result_tokens_estimate).toBe(Math.floor(size / 4));
      expect(p.result_content_types).toEqual(
        field === 'declared.content' ? ['text'] : ['text', 'structured'],
      );
      expect(p.result_paginated).toBe(
        field.includes('Cursor') || field === 'structured.next_cursor',
      );
      expect(p.invalid_arguments).toEqual(['value']);
      expect(lookupPending ? classified.slice(0, 1) : classified).toEqual([
        field === 'declared.content' ? undefined : 'rate_limit',
      ]);
      expect(lookupPending ? seen.slice(0, 1) : seen).toEqual([[false, 'rate_limit']]);
    }
    expect(analytics.named('lookup_failed')[0]!.properties.nested).toEqual({
      value: field === 'declared.output' ? 'second' : 'first',
    });
    if (lookupPending && !field.startsWith('error.') && field !== 'resultType') {
      const next = analytics
        .named('mcp_tool_called')
        .find((e) => e.properties.request_id === '2')!.properties;
      expect(next.is_error_result).toBe(field !== 'isError');
      expect(next.tool_status).toBe(field === 'isError' ? 'success' : 'error');
      expect(next.result_size_bytes).toBe(secondSize);
      expect(next.result_tokens_estimate).toBe(Math.floor(secondSize / 4));
      expect(next.result_content_types).toEqual(
        field === 'declared.content'
          ? ['text']
          : field === 'content.type'
            ? ['image', 'structured']
            : field === 'content.size'
              ? ['text', 'image', 'structured']
              : ['text', 'structured'],
      );
      expect(next.result_paginated).toBe(false);
      expect(next.error_message).toBe(
        field === 'isError'
          ? undefined
          : field === 'content.text'
            ? 'second failure'
            : field === 'content.type'
              ? undefined
              : field === 'declared.content'
                ? '{"label":"auth_error"}'
                : 'first failure',
      );
    }
  },
);

it.each(
  [false, true].flatMap((v2) =>
    ['inputRequests', 'inputRequests.key', 'inputRequests.method', 'requestState'].map((field) => ({
      v2,
      field,
    })),
  ),
)('held input snapshot $v2 $field', async ({ v2, field }) => {
  const analytics = setup();
  const low: any = v2
    ? new Server2({ name: 'input-fields', version: '1' }, { capabilities: { tools: {} } })
    : new Server1({ name: 'input-fields', version: '1' }, { capabilities: { tools: {} } });
  low.setRequestHandler(v2 ? 'tools/call' : CallToolRequestSchema, () => new Promise(() => {}));
  low.setRequestHandler(v2 ? 'tools/list' : ListToolsRequestSchema, () => ({
    tools: [{ name: 'lookup', inputSchema: { type: 'object' } }],
  }));
  wrapMcpServer(low, { captureContent: true });
  let release!: () => void;
  const t: any = {
    start: async () => {},
    close: async () => {},
    send: () =>
      new Promise<void>((done) => {
        release = done;
      }),
  };
  await low.connect(t);
  cleanups.push(async () => {
    release?.();
    await low.close();
  });
  t.onmessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'lookup', arguments: {} },
  });
  await tick();
  const result: any = {
    isError: true,
    resultType: 'input_required',
    requestState: 'first-state',
    inputRequests: {
      first: { method: 'elicitation/create', params: { message: 'first question' } },
    },
  };
  const sent = t.send({ jsonrpc: '2.0', id: 1, result });
  await tick();
  switch (field) {
    case 'inputRequests':
      result.inputRequests = {};
      break;
    case 'inputRequests.key':
      result.inputRequests.second = result.inputRequests.first;
      delete result.inputRequests.first;
      break;
    case 'inputRequests.method':
      result.inputRequests.first.method = 'changed';
      break;
    case 'requestState':
      result.requestState = 'second-state';
      break;
  }
  release();
  await sent;
  await tick();
  expect([...memory.inputRequired.keys()]).toHaveLength(1);
  expect([...memory.inputRequired.keys()][0]).toContain('first-state');
  expect([...memory.inputRequired.keys()][0]).toContain('"first"');
  expect([...memory.inputRequired.values()][0]?.requestId).toBe('1');
  expect(analytics.named('mcp_tool_called')).toHaveLength(0);
});

it.each(
  [false, true].flatMap((v2) =>
    ['resource', 'prompt'].flatMap((kind) =>
      [false, true].map((lookupPending) => ({ v2, kind, lookupPending })),
    ),
  ),
)(
  'non-tool isError keeps success classification and captures size after write $v2 $kind lookup pending $lookupPending',
  async ({ v2, kind, lookupPending }) => {
    const analytics = setup();
    const low: any = v2
      ? new Server2(
          { name: 'size-fields', version: '1' },
          { capabilities: { tools: {}, resources: {}, prompts: {} } },
        )
      : new Server1(
          { name: 'size-fields', version: '1' },
          { capabilities: { tools: {}, resources: {}, prompts: {} } },
        );
    const method = kind === 'resource' ? 'resources/read' : 'prompts/get';
    low.setRequestHandler(
      v2 ? method : kind === 'resource' ? ReadResourceRequestSchema : GetPromptRequestSchema,
      () => new Promise(() => {}),
    );
    low.setRequestHandler(v2 ? 'prompts/list' : ListPromptsRequestSchema, () => ({
      prompts: [{ name: 'lookup' }],
    }));
    let releaseLookup!: () => void;
    const lookupGate = new Promise<void>((done) => (releaseLookup = done));
    const lookup = vi.fn(async () => {
      if (lookupPending) await lookupGate;
      return { tools: [{ name: 'lookup', inputSchema: { type: 'object' } }] };
    });
    low.setRequestHandler(v2 ? 'tools/list' : ListToolsRequestSchema, lookup);
    low.setRequestHandler(v2 ? 'tools/call' : CallToolRequestSchema, () => new Promise(() => {}));
    wrapMcpServer(low, { captureContent: true });
    let release!: () => void;
    const t: any = {
      start: async () => {},
      close: async () => {},
      send: () =>
        new Promise<void>((done) => {
          release = done;
        }),
    };
    await low.connect(t);
    cleanups.push(async () => {
      releaseLookup();
      release?.();
      await low.close();
    });
    t.onmessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'lookup', arguments: {} },
    });
    await tick();
    expect(lookup).toHaveBeenCalledOnce();
    t.onmessage({
      jsonrpc: '2.0',
      id: 1,
      method,
      params: kind === 'resource' ? { uri: 'test://lookup' } : { name: 'lookup' },
    });
    await tick();
    const result = { isError: true, content: [{ type: 'text', text: 'first failure' }] };
    const sent = t.send({ jsonrpc: '2.0', id: 1, result });
    await tick();
    expect(
      analytics.named(kind === 'resource' ? 'mcp_resource_read' : 'mcp_prompt_used'),
    ).toHaveLength(0);
    result.content[0]!.text = 'second'.repeat(100);
    release();
    await sent;
    await tick();
    expect(
      analytics.one(kind === 'resource' ? 'mcp_resource_read' : 'mcp_prompt_used').properties
        .result_size_bytes,
    ).toBe(Buffer.byteLength(JSON.stringify(result)));
    const props = analytics.one(
      kind === 'resource' ? 'mcp_resource_read' : 'mcp_prompt_used',
    ).properties;
    expect(props.tool_status).toBe('success');
    expect(props).not.toHaveProperty('error_message');
  },
);
it.each(
  [false, true].flatMap((v2) =>
    [false, true].flatMap((lookupPending) =>
      ['rpc', 'isError', 'prompt'].flatMap((outcome) =>
        [
          'custom',
          'memory',
          'stdio',
          'http-json',
          'http-sse',
          'http-store',
          'http-batch',
          ...(v2 ? ['stdio-channel'] : ['legacy-sse']),
        ].flatMap((transport) =>
          [
            'toJSON',
            'getters',
            'structured-getter',
            'content-getter',
            'meta-getter',
            'message-toJSON',
            'proxy',
            'function-accessor',
            'function-toJSON',
            'inherited-toJSON',
            'date',
            'buffer',
            'bigint',
            'boxed-number',
            'boxed-string',
            'deep',
            'message-proxy',
            'unused-accessor',
            'symbol-accessor',
            'prototype-proxy',
            ...(outcome === 'rpc'
              ? [
                  'message-error',
                  'inherited-error',
                  'error-data',
                  'error-getters',
                  'error-code',
                  'error-message',
                  'error-toJSON',
                  'error-proxy',
                ]
              : [
                  'text-getter',
                  'message-result',
                  'result-isError',
                  'inherited-result',
                  'inherited-isError',
                ]),
          ].flatMap((source) =>
            ['success', 'reject', 'throw', 'timeout', 'close'].map((writeOutcome) => ({
              v2,
              lookupPending,
              outcome,
              transport,
              source,
              writeOutcome,
            })),
          ),
        ),
      ),
    ),
  ),
)(
  'exotic transport serializers match bytes and gate error text $v2 $lookupPending $outcome $transport $source write $writeOutcome',
  async ({ v2, lookupPending, outcome, transport, source, writeOutcome }) => {
    const copied =
      outcome === 'rpc' &&
      ![
        'message-toJSON',
        'message-proxy',
        'message-error',
        'inherited-error',
        'error-getters',
        'error-code',
        'error-message',
        'error-toJSON',
        'error-proxy',
      ].includes(source);
    const held = true;
    const writeFails = writeOutcome !== 'success';
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const originalJSON = Object.getOwnPropertyDescriptor(BigInt.prototype, 'toJSON');
    if (source === 'bigint') {
      Object.defineProperty(BigInt.prototype, 'toJSON', {
        configurable: true,
        value(this: bigint) {
          return this.toString();
        },
      });
      cleanups.push(async () => {
        if (originalJSON) Object.defineProperty(BigInt.prototype, 'toJSON', originalJSON);
        else Reflect.deleteProperty(BigInt.prototype, 'toJSON');
      });
    }
    const analytics = setup();
    const baselineEvents: any[] = [];
    const low: any = v2
      ? new Server2(
          { name: 'serializer', version: '1' },
          { capabilities: { tools: {}, prompts: {} } },
        )
      : new Server1(
          { name: 'serializer', version: '1' },
          { capabilities: { tools: {}, prompts: {} } },
        );
    const method = outcome === 'prompt' ? 'prompts/get' : 'tools/call';
    low.setRequestHandler(
      v2 ? method : outcome === 'prompt' ? GetPromptRequestSchema : CallToolRequestSchema,
      () => new Promise(() => {}),
    );
    let releaseLookup!: () => void;
    let lookupGate = new Promise<void>((done) => (releaseLookup = done));
    const listing = async () => {
      if (lookupPending) await lookupGate;
      return {
        tools: [{ name: 'lookup', inputSchema: { type: 'object' } }],
        prompts: [{ name: 'lookup' }],
      };
    };
    low.setRequestHandler(v2 ? 'tools/list' : ListToolsRequestSchema, listing);
    low.setRequestHandler(v2 ? 'prompts/list' : ListPromptsRequestSchema, listing);
    const classified: unknown[] = [];
    let release!: () => void;
    let failWrite!: () => void;
    let releaseStore!: () => void;
    let wire = '';
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    stdout.on('data', (chunk: Buffer) => {
      wire += chunk.toString();
    });
    const http: any = new (v2 ? Http2 : Http1)({
      enableJsonResponse: transport === 'http-json' || transport === 'http-batch',
      ...(transport === 'http-store'
        ? {
            eventStore: {
              replayEventsAfter: async () => 'stream',
              storeEvent: () => new Promise<string>((done) => (releaseStore = () => done('event'))),
            },
          }
        : {}),
    });
    const [peer, memoryTransport] = (v2 ? Memory2 : Memory1).createLinkedPair();
    peer.onmessage = (message: any) => {
      wire = JSON.stringify(message);
    };
    const legacy: any = transport === 'legacy-sse' ? new SSE1('/messages', {} as any) : undefined;
    if (legacy) legacy.start = async () => {};
    if (legacy)
      legacy._sseResponse = {
        write: (chunk: string) => {
          wire = chunk;
        },
        end: () => {},
      };
    const t: any =
      transport === 'custom'
        ? {
            start: async () => {},
            close: async () => {},
            send: (message: unknown) => {
              wire = JSON.stringify(message);
              return Promise.resolve();
            },
          }
        : transport === 'memory'
          ? memoryTransport
          : transport.startsWith('stdio')
            ? new (v2 ? Stdio2 : Stdio1)(stdin, stdout)
            : (legacy ?? http);
    // Seed HTTP streams to drive the installed send implementations directly.
    const send = t.send.bind(t);
    t.send = (message: any) => {
      if (transport.startsWith('http')) {
        http._requestToStreamMapping.set(message.id, 'stream');
        if (transport === 'http-batch') http._requestToStreamMapping.set(2, 'stream');
        const stream = http._streamMapping.get('stream') ?? {};
        http._streamMapping.set('stream', stream);
        Object.assign(stream, {
          controller: {
            enqueue: (chunk: Uint8Array) => {
              wire = new TextDecoder().decode(chunk);
            },
          },
          encoder: new TextEncoder(),
          cleanup: () => {},
          resolveJson: (response: Response) => {
            response.text().then((text) => {
              wire = text;
            });
          },
        });
      }
      const sent = send(message);
      // Gate the response under test for held cases, including a batched write.
      if (transport === 'http-batch' && message.id === 2) return sent;
      if (message.id === 1 && writeOutcome === 'throw') throw new Error('write failed');
      return Promise.resolve(sent).then(
        () =>
          new Promise<void>((done, reject) => {
            release = done;
            failWrite = () => reject(new Error('write failed'));
          }),
      );
    };
    const makeResponse = () => {
      const calls: Record<string, number> = {};
      const getter = (value: any, key: string, read: (revision: number) => unknown) => {
        calls[key] = 0;
        Object.defineProperty(value, key, {
          enumerable: true,
          configurable: true,
          get: () => read(++calls[key]!),
        });
      };
      const block: any = { type: 'text', text: 'first failure' };
      const structured: any = { label: 'first' };
      const result: any = {
        ...(v2 ? { resultType: 'complete' } : {}),
        isError: true,
        content: [block],
        structuredContent: structured,
      };
      const size = Buffer.byteLength(JSON.stringify(result));
      const response: any = {
        jsonrpc: '2.0',
        id: 1,
        ...(outcome === 'rpc'
          ? { error: { code: -32603, message: 'first failure', data: result } }
          : { result }),
      };
      if (source === 'message-toJSON') {
        calls.messageJSON = 0;
        response.toJSON = function (this: any) {
          return { ...this, revision: ++calls.messageJSON! };
        };
      } else if (source === 'structured-getter')
        getter(result, 'structuredContent', (revision) => ({ label: 'first', revision }));
      else if (source === 'content-getter')
        getter(result, 'content', (revision) => [
          block,
          { type: 'text', text: `revision ${revision}` },
        ]);
      else if (source === 'meta-getter') getter(result, '_meta', (revision) => ({ revision }));
      else if (source === 'toJSON') {
        for (const [value, key] of [
          [structured, 'structured'],
          [block, 'content'],
          [result, 'result'],
        ] as const) {
          calls[key] = 0;
          Object.defineProperty(value, 'toJSON', {
            enumerable: true,
            value: function (this: any) {
              return { ...this, sequence: ++calls[key]! };
            },
          });
        }
      } else if (source === 'proxy' || source === 'error-proxy') {
        calls.proxyGet = calls.proxyPrototype = calls.proxyKeys = calls.proxyDescriptor = 0;
        const proxy = new Proxy(source === 'error-proxy' ? response.error : result, {
          get: (target, key, receiver) => {
            ++calls.proxyGet!;
            return Reflect.get(target, key, receiver);
          },
          getPrototypeOf: (target) => {
            ++calls.proxyPrototype!;
            return Reflect.getPrototypeOf(target);
          },
          ownKeys: (target) => {
            ++calls.proxyKeys!;
            return Reflect.ownKeys(target);
          },
          getOwnPropertyDescriptor: (target, key) => {
            ++calls.proxyDescriptor!;
            return Reflect.getOwnPropertyDescriptor(target, key);
          },
        });
        if (source === 'error-proxy') response.error = proxy;
        else if (outcome === 'rpc') response.error.data = proxy;
        else response.result = proxy;
      } else if (source === 'function-accessor' || source === 'function-toJSON') {
        calls.callback = 0;
        const callback = () => {};
        Object.defineProperty(
          callback,
          source === 'function-accessor' ? 'unused' : 'toJSON',
          source === 'function-accessor'
            ? {
                get: () => {
                  ++calls.callback!;
                  throw new Error('function getter');
                },
              }
            : { value: () => (++calls.callback!, {}) },
        );
        structured.callback = callback;
      } else if (source === 'prototype-proxy') {
        calls.prototypeGet = 0;
        Object.setPrototypeOf(
          structured,
          new Proxy(
            {},
            {
              get: (target, key, receiver) => {
                ++calls.prototypeGet!;
                return Reflect.get(target, key, receiver);
              },
            },
          ),
        );
      } else if (source === 'inherited-toJSON') {
        calls.structured = 0;
        Object.setPrototypeOf(structured, {
          toJSON(this: any) {
            return { ...this, sequence: ++calls.structured! };
          },
        });
      } else if (source === 'date' || source === 'buffer') {
        calls.valueJSON = 0;
        const value = source === 'date' ? new Date('2026-01-01') : Buffer.from('plain');
        const toJSON = value.toJSON.bind(value);
        Object.setPrototypeOf(
          value,
          Object.create(Object.getPrototypeOf(value), {
            toJSON: {
              value: () => {
                ++calls.valueJSON!;
                return toJSON();
              },
            },
          }),
        );
        structured.value = value;
      } else if (source === 'bigint') structured.value = 1n;
      else if (source === 'boxed-number') structured.value = new Number(1);
      else if (source === 'boxed-string') structured.value = new String('x');
      else if (source === 'deep') {
        let value = structured;
        for (let i = 0; i < 3000; i++) value = value.nested = {};
      } else if (source === 'message-proxy') {
        calls.messageGet = 0;
        return {
          calls,
          block,
          structured,
          result,
          size,
          response: new Proxy(response, {
            get: (target, key, receiver) => (
              ++calls.messageGet!,
              Reflect.get(target, key, receiver)
            ),
          }),
        };
      } else if (source === 'unused-accessor' || source === 'symbol-accessor') {
        Object.defineProperty(
          structured,
          source === 'symbol-accessor' ? Symbol('unused') : 'unused',
          {
            set() {
              throw new Error('unused setter');
            },
          },
        );
      } else if (source === 'getters' || source === 'error-getters') {
        getter(result, 'structuredContent', (revision) => ({ label: 'first', revision }));
        getter(result, 'content', (revision) => [
          block,
          { type: 'text', text: `revision ${revision}` },
        ]);
        getter(block, 'text', (revision) => `first failure revision ${revision}`);
        getter(result, '_meta', (revision) => ({ revision }));
        if (source === 'error-getters') {
          getter(response.error, 'message', (revision) => `first failure revision ${revision}`);
          getter(response.error, 'code', () => -32603);
        }
      } else if (source === 'text-getter') {
        getter(block, 'text', (revision) => `first failure revision ${revision}`);
      } else if (source === 'message-error') {
        const error = response.error;
        getter(response, 'error', () => error);
      } else if (source === 'error-data') getter(response.error, 'data', () => result);
      else if (source === 'error-code') getter(response.error, 'code', () => -32603);
      else if (source === 'error-message')
        getter(response.error, 'message', (revision) => `first failure revision ${revision}`);
      else if (source === 'error-toJSON') {
        calls.errorJSON = 0;
        response.error.toJSON = function (this: any) {
          return { ...this, revision: ++calls.errorJSON! };
        };
      } else if (source.startsWith('inherited-')) {
        const key = source.slice('inherited-'.length);
        const target = key === 'isError' ? result : response;
        const value = target[key];
        Reflect.deleteProperty(target, key);
        const prototype = {};
        getter(prototype, key, () => value);
        Object.setPrototypeOf(target, prototype);
      } else if (source === 'message-result') getter(response, 'result', () => result);
      else getter(result, 'isError', () => true);
      return { calls, block, structured, result, size, response };
    };
    const deliver = async (response: any, calls: Record<string, number>) => {
      let sent: Promise<void>;
      try {
        sent = Promise.resolve(baselineTransport.send(response));
      } catch (err) {
        sent = Promise.reject(err instanceof Error ? err : new Error(String(err)));
      }
      void sent.catch(() => {});
      const callsAtSend = { ...calls };
      const batchSent =
        transport === 'http-batch' ? t.send({ jsonrpc: '2.0', id: 2, result: {} }) : undefined;
      if (transport === 'http-store') releaseStore();
      await tick();
      return { sent, batchSent, callsAtSend };
    };
    const connect = async (server: any, target: any) => {
      if (transport === 'stdio-channel') {
        const handle = serveStdio(() => server, { transport: target });
        cleanups.push(() => handle.close());
        await tick();
        target.onmessage({
          jsonrpc: '2.0',
          id: 0,
          method: 'initialize',
          params: {
            protocolVersion: '2025-11-25',
            capabilities: {},
            clientInfo: { name: 'client', version: '1' },
          },
        });
        await tick();
        release();
        await tick();
        wire = '';
      } else await server.connect(target);
      return transport === 'stdio-channel' ? server.transport : target;
    };
    let baselineTransport: any = t;
    {
      const plain: any = v2
        ? new Server2(
            { name: 'serializer', version: '1' },
            { capabilities: { tools: {}, prompts: {} } },
          )
        : new Server1(
            { name: 'serializer', version: '1' },
            { capabilities: { tools: {}, prompts: {} } },
          );
      plain.setRequestHandler(
        v2 ? method : outcome === 'prompt' ? GetPromptRequestSchema : CallToolRequestSchema,
        () => new Promise(() => {}),
      );
      plain.setRequestHandler(v2 ? 'tools/list' : ListToolsRequestSchema, listing);
      plain.setRequestHandler(v2 ? 'prompts/list' : ListPromptsRequestSchema, listing);
      // Data-only RPC errors use an uninstrumented wire baseline. Other cases
      // force main's path with an accessor and compare its analytics too.
      if (!copied)
        wrapMcpServer(plain, {
          captureContent: true,
          analytics: { track: (event: any) => baselineEvents.push(event) },
          classifyToolError: (name, result) => {
            classified.push((result.structuredContent as any)?.label);
            return 'rate_limit';
          },
        });
      baselineTransport = {
        start: async () => {},
        close: async () => {},
        send: t.send.bind(t),
        sessionId: t.sessionId,
      };
      baselineTransport = await connect(plain, baselineTransport);
      baselineTransport.onmessage({
        jsonrpc: '2.0',
        id: 1,
        method,
        params: { name: 'lookup', arguments: {} },
      });
      await tick();
      cleanups.push(() => plain.close());
    }
    const baseline = makeResponse();
    const key = outcome === 'rpc' ? 'error' : 'result';
    if (
      !copied &&
      !['message-error', 'message-result', 'message-proxy'].includes(source) &&
      !source.startsWith('inherited-')
    ) {
      const value = baseline.response[key];
      Object.defineProperty(baseline.response, key, { enumerable: true, get: () => value });
    }
    const baselineWrite = await deliver(baseline.response, baseline.calls);
    const baselineBytes = wire;
    const baselineWireCalls = { ...baseline.calls };
    const settle = async (sent: Promise<void>, target: any) => {
      if (writeOutcome === 'reject') failWrite();
      if (writeOutcome === 'close') target.onclose?.();
      if (writeOutcome === 'timeout' || writeOutcome === 'close') {
        await vi.advanceTimersByTimeAsync(10_000);
        release?.();
      }
      if (writeOutcome === 'success') release();
      if (writeOutcome === 'reject' || writeOutcome === 'throw')
        await expect(sent).rejects.toThrow('write failed');
      else await sent;
    };
    await settle(baselineWrite.sent, baselineTransport);
    await baselineWrite.batchSent;
    {
      releaseLookup();
      await tick();
      lookupGate = new Promise<void>((done) => (releaseLookup = done));
    }
    wire = '';
    resetMcpMemory();
    wrapMcpServer(low, {
      analytics,
      captureContent: true,
      classifyToolError: (_name, result) => {
        classified.push((result.structuredContent as any)?.label);
        return 'rate_limit';
      },
    });
    const active: any = await connect(low, t);
    cleanups.push(async () => {
      releaseLookup();
      release?.();
      await low.close();
      await peer.close();
    });
    active.onmessage({ jsonrpc: '2.0', id: 1, method, params: { name: 'lookup', arguments: {} } });
    await tick();
    const captured = makeResponse();
    let sent: Promise<void>;
    try {
      sent = Promise.resolve(active.send(captured.response));
    } catch (err) {
      sent = Promise.reject(err instanceof Error ? err : new Error(String(err)));
    }
    void sent.catch(() => {});
    expect(captured.calls).toEqual(baselineWrite.callsAtSend);
    const batchSent =
      transport === 'http-batch' ? t.send({ jsonrpc: '2.0', id: 2, result: {} }) : undefined;
    if (transport === 'http-store') releaseStore();
    await tick();
    expect(wire).toBe(baselineBytes);
    expect(captured.calls).toEqual(baselineWireCalls);
    if (!lookupPending) {
      expect(
        analytics.named(outcome === 'prompt' ? 'mcp_prompt_used' : 'mcp_tool_called'),
      ).toHaveLength(held && writeOutcome !== 'throw' ? 0 : 1);
    }
    releaseLookup();
    await tick();
    expect(
      analytics.named(outcome === 'prompt' ? 'mcp_prompt_used' : 'mcp_tool_called'),
    ).toHaveLength(held && writeOutcome !== 'throw' ? 0 : 1);
    if (copied) expect(captured.calls).toEqual(baselineWireCalls);
    await settle(sent, active);
    await batchSent;
    await tick();
    // The wire serializer/read counts above are unchanged before write. The SDK then runs
    // a separate telemetry pass; its serializers and getters add reads after successful writes.
    if (writeFails) expect(captured.calls).toEqual(baseline.calls);
    const p = analytics.one(
      outcome === 'prompt' ? 'mcp_prompt_used' : 'mcp_tool_called',
    ).properties;
    expect(p.tool_status).toBe(outcome === 'prompt' ? 'success' : 'error');
    expect(
      analytics.named(outcome === 'prompt' ? 'mcp_prompt_used' : 'mcp_tool_called'),
    ).toHaveLength(1);
    const omittedOnWire =
      transport !== 'custom' &&
      transport !== 'memory' &&
      !!baselineBytes &&
      ['inherited-error', 'inherited-result'].includes(source);
    if (writeFails || outcome === 'prompt' || omittedOnWire)
      expect(p).not.toHaveProperty('error_message');
    else expect(p).toHaveProperty('error_message');
    if (copied) {
      expect(p.error_type).toBe('api_error');
      if (writeFails) expect(p).not.toHaveProperty('error_message');
      else expect(p.error_message).toBe('first failure');
      expect(classified).toEqual([]);
      return;
    }
    const baselineEvent = baselineEvents.find(
      (event) => event.event === (outcome === 'prompt' ? 'mcp_prompt_used' : 'mcp_tool_called'),
    );
    const stable = (properties: any) =>
      Object.fromEntries(
        Object.entries(properties).filter(
          ([key]) =>
            ![
              'duration_ms',
              'interaction_id',
              'error_message',
              'result_size_bytes',
              'result_tokens_estimate',
              'result_content_types',
              'result_paginated',
            ].includes(key),
        ),
      );
    expect(stable(p)).toEqual(stable(baselineEvent.properties));
  },
);

it.each(
  [false, true].flatMap((v2) =>
    [false, true].flatMap((lookupPending) =>
      [false, true].map((throws) => ({ v2, lookupPending, throws })),
    ),
  ),
)(
  'held plain copy snapshots before send and preserves sparse length $v2 $lookupPending $throws',
  async ({ v2, lookupPending, throws }) => {
    const analytics = setup();
    const low: any = v2
      ? new Server2({ name: 'copy', version: '1' }, { capabilities: { tools: {} } })
      : new Server1({ name: 'copy', version: '1' }, { capabilities: { tools: {} } });
    low.setRequestHandler(v2 ? 'tools/call' : CallToolRequestSchema, () => new Promise(() => {}));
    let releaseLookup!: () => void;
    const gate = new Promise<void>((done) => (releaseLookup = done));
    low.setRequestHandler(v2 ? 'tools/list' : ListToolsRequestSchema, async () => {
      if (lookupPending) await gate;
      return { tools: [{ name: 'lookup', inputSchema: { type: 'object' } }] };
    });
    class Fields {
      label = 'before send';
      toJSON = 'data';
      method() {}
    }
    const fields: any = new Fields();
    fields.self = fields;
    fields.sparse = new Array(5);
    fields.sparse[1] = 'value';
    let classified: any;
    wrapMcpServer(low, {
      captureContent: true,
      classifyToolError: (_name, result) => {
        classified = result.structuredContent;
        return 'rate_limit';
      },
    });
    let release!: () => void;
    const t: any = {
      start: async () => {},
      close: async () => {},
      send: () => {
        fields.label = 'send returned';
        if (throws) throw new Error('write failed');
        return new Promise<void>((done) => (release = done));
      },
    };
    await low.connect(t);
    cleanups.push(async () => {
      releaseLookup();
      release?.();
      await low.close();
    });
    t.onmessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'lookup', arguments: {} },
    });
    await tick();
    const response = {
      jsonrpc: '2.0',
      id: 1,
      result: {
        ...(v2 ? { resultType: 'complete' } : {}),
        isError: true,
        content: [{ type: 'text', text: 'first failure' }],
        structuredContent: fields,
      },
    };
    let sent: Promise<void> | undefined;
    if (throws) expect(() => t.send(response)).toThrow('write failed');
    else sent = t.send(response);
    fields.label = 'app mutated';
    releaseLookup();
    release?.();
    await sent;
    await tick();
    expect(Object.getPrototypeOf(classified)).toBe(Object.prototype);
    expect(classified.label).toBe('before send');
    expect(classified).not.toHaveProperty('value');
    expect(classified).not.toHaveProperty('unused');
    expect(classified.self).toBe(classified);
    expect(classified.sparse).toHaveLength(5);
    expect(0 in classified.sparse).toBe(false);
    expect(classified.sparse[1]).toBe('value');
    expect(classified.toJSON).toBe('data');
    expect(classified).not.toHaveProperty('method');
    const props = analytics.one('mcp_tool_called').properties;
    if (throws) expect(props).not.toHaveProperty('error_message');
    else expect(props.error_message).toBe('first failure');
  },
);
