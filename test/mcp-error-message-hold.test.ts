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
} from '@modelcontextprotocol/server';
import {
  CallToolRequestSchema,
  ElicitRequestSchema,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListToolsRequestSchema,
  McpError,
} from '@modelcontextprotocol/sdk/types.js';
import { afterEach, expect, it, vi } from 'vitest';
import { wrapMcpServer } from '../src/mcp/index.ts';
import { resetMcpMemory } from '../src/mcp/memory.ts';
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

it.each(
  [false, true].flatMap((v2) =>
    ['rpc-toJSON', 'rpc-getter', 'rpc-code', 'exotic-content', 'snapshot-getter'].map((source) => ({
      v2,
      source,
    })),
  ),
)('held exotic responses still emit after write $v2 $source', async ({ v2, source }) => {
  const analytics = setup();
  const low: any = v2
    ? new Server2({ name: 'exotic', version: '1' }, { capabilities: { tools: {} } })
    : new Server1({ name: 'exotic', version: '1' }, { capabilities: { tools: {} } });
  low.setRequestHandler(v2 ? 'tools/call' : CallToolRequestSchema, () => new Promise(() => {}));
  const classify = vi.fn(() => undefined);
  wrapMcpServer(low, { captureContent: true, classifyToolError: classify });
  let release!: () => void;
  const written: string[] = [];
  const t: any = {
    start: async () => {},
    close: async () => {},
    send: (message: unknown) => {
      written.push(JSON.stringify(message));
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
    method: 'tools/call',
    params: { name: 'lookup', arguments: {} },
  });
  await tick();
  const exotic = {
    type: 'image',
    get unused(): never {
      throw new Error('unused getter');
    },
    toJSON: () => ({ type: 'image', data: 'small', mimeType: 'image/png' }),
  };
  let reads = 0;
  const result = {
    ...(v2 ? { resultType: 'complete' } : {}),
    isError: true,
    get content() {
      if (source === 'snapshot-getter' && reads++ === 0) throw new Error('snapshot getter');
      return [{ type: 'text', text: 'delivered failure' }, exotic];
    },
    _meta: { 'com.rudderstack/http_status': 429 },
    structuredContent: { statusCode: 429, next_cursor: 'next' },
  };
  const data =
    source === 'rpc-getter'
      ? Object.defineProperty(
          Object.defineProperty({}, 'toJSON', { value: () => null }),
          'unused',
          {
            enumerable: true,
            get: () => {
              throw new Error('error.data getter');
            },
          },
        )
      : { toJSON: () => null };
  const response = {
    jsonrpc: '2.0',
    id: 1,
    ...(source.startsWith('rpc')
      ? {
          error:
            source === 'rpc-code'
              ? {
                  get code(): never {
                    throw new Error('code getter');
                  },
                  message: 'delivered failure',
                  toJSON: () => ({ code: -32603, message: 'delivered failure' }),
                }
              : { code: -32603, message: 'delivered failure', data },
        }
      : { result }),
  };
  const sent = t.send(response);
  expect(written).toHaveLength(1);
  expect(analytics.named('mcp_tool_called')).toHaveLength(0);
  if (source === 'exotic-content') {
    result._meta['com.rudderstack/http_status'] = 401;
    result.structuredContent.statusCode = 401;
  }
  release();
  await sent;
  await tick();
  expect(analytics.named('mcp_tool_called')).toHaveLength(1);
  expect(analytics.one('mcp_tool_called').properties.error_message).toBe('delivered failure');
  if (!source.startsWith('rpc')) {
    expect(classify).toHaveBeenCalledExactlyOnceWith('lookup', result);
    expect(analytics.one('mcp_tool_called').properties.error_type).toBe('rate_limit');
    expect(analytics.one('mcp_tool_called').properties.result_size_bytes).toBe(
      Buffer.byteLength(written[0]!) - Buffer.byteLength('{"jsonrpc":"2.0","id":1,"result":') - 1,
    );
    expect(analytics.one('mcp_tool_called').properties.result_content_types).toEqual([
      'text',
      'image',
      'structured',
    ]);
    expect(analytics.one('mcp_tool_called').properties.result_paginated).toBe(true);
  }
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
          ? { _meta: { 'com.rudderstack/interaction_id': 'fresh-interaction' } }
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

it.each([false, true].flatMap((v2) => ['rpc', 'result'].map((source) => ({ v2, source }))))(
  'held writes snapshot each reused response error text $v2 $source',
  async ({ v2, source }) => {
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
    wrapMcpServer(low, { captureContent: true });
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
              content: [{ type: 'text', text: 'first failure' }],
            },
          }),
    };
    const first = t.send(response);
    response.id = 2;
    if (source === 'rpc') response.error.message = 'second failure';
    else response.result.content[0].text = 'second failure';
    const second = t.send(response);
    expect(writes).toHaveLength(2);
    expect(writes[0]?.data).toContain('first failure');
    expect(writes[1]?.data).toContain('second failure');
    expect(analytics.named('mcp_tool_called')).toHaveLength(0);
    expect(redactions).toEqual([]);
    writes[1]?.resolve();
    await second;
    await tick();
    expect(analytics.named('mcp_tool_called')).toHaveLength(1);
    expect(redactions).toEqual(['request-2']);
    writes[0]?.resolve();
    await first;
    await tick();
    const events = analytics.named('mcp_tool_called');
    expect(events).toHaveLength(2);
    expect(redactions).toEqual(['request-2', 'request-1']);
    expect(events.find((e) => e.properties.request_id === '1')?.properties.error_message).toBe(
      'first failure',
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
    ['success', 'reject', 'close', 'timeout'].map((outcome) => ({ v2, outcome })),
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
    send: (m: any) => (m.result?.isError ? write : Promise.resolve()),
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
  void t.send({ jsonrpc: '2.0', id: 1, result }).catch(() => {});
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
)('unheld response reaches public flush before write $v2 $mode', async ({ v2, mode }) => {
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
  expect(countsAtFlush).toEqual([1]);
  expect(analytics.named('mcp_tool_called')).toHaveLength(1);
  expect(analytics.one('mcp_tool_called').properties.error_message).toBeUndefined();
  expect(observe).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
  release();
  await tick();
  expect(analytics.named('mcp_tool_called')).toHaveLength(1);
});
