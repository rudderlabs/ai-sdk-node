import { Client as Client1 } from '@modelcontextprotocol/sdk/client/index.js';
import { Client as Client2 } from '@modelcontextprotocol/client';
import { Server as Server1 } from '@modelcontextprotocol/sdk/server/index.js';
import { InMemoryTransport as Memory1 } from '@modelcontextprotocol/sdk/inMemory.js';
import { Server as Server2, InMemoryTransport as Memory2 } from '@modelcontextprotocol/server';
import {
  CallToolRequestSchema,
  ElicitRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { afterEach, expect, it, vi } from 'vitest';
import { wrapMcpServer } from '../src/mcp/index.ts';
import { resetMcpMemory } from '../src/mcp/memory.ts';
import { setup } from './helpers.ts';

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
