import { serializerToolCall } from './mcp-helpers.ts';
/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-deprecated -- cover both MCP SDK lines and native writes */
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Server as Server1 } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport as Stdio1 } from '@modelcontextprotocol/sdk/server/stdio.js';
import { WebStandardStreamableHTTPServerTransport as Http1 } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import {
  WebStandardStreamableHTTPServerTransport as Http2,
  Server as Server2,
} from '@modelcontextprotocol/server';
import { StdioServerTransport as Stdio2 } from '@modelcontextprotocol/server/stdio';
import { PassThrough } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { wrapMcpServer } from '../src/mcp/index.ts';
import { resetMcpMemory } from '../src/mcp/memory.ts';
import { setup } from './helpers.ts';
const tick = () => new Promise((resolve) => setImmediate(resolve));
const transports = [false, true].flatMap((v2) =>
  ['custom', 'stdio', 'http-sse', 'http-json'].map((transport) => ({ v2, transport })),
);

async function harness(
  v2: boolean,
  transport: string,
  properties: any,
  {
    captureContent = true,
    identity,
    when,
  }: {
    captureContent?: boolean;
    identity?: Promise<{ userId: string }>;
    when?: () => boolean;
  } = {},
) {
  const a = setup({ captureContent, redact: false });
  const Server: any = v2 ? Server2 : Server1;
  const server = new Server({ name: 'round1', version: '1' }, { capabilities: { tools: {} } });
  server.setRequestHandler(v2 ? 'tools/call' : CallToolRequestSchema, () => new Promise(() => {}));
  server.setRequestHandler(v2 ? 'tools/list' : ListToolsRequestSchema, () => ({
    tools: [{ name: 'lookup', inputSchema: { type: 'object' } }],
  }));
  const input = new PassThrough(),
    output = new PassThrough();
  output.resume();
  const [peer, memory] = transport === 'memory' ? InMemoryTransport.createLinkedPair() : [];
  const received = vi.fn<(message: any) => void>();
  if (peer) peer.onmessage = received;
  const t: any =
    memory ??
    (transport === 'custom'
      ? { start: async () => {}, close: async () => {}, send: async () => {} }
      : transport === 'stdio'
        ? new (v2 ? Stdio2 : Stdio1)(input, output)
        : new (v2 ? Http2 : Http1)({ enableJsonResponse: transport === 'http-json' }));
  if (transport.startsWith('http')) {
    for (const id of [1, 2]) {
      t._requestToStreamMapping.set(id, `s${id}`);
      t._streamMapping.set(`s${id}`, {
        controller: { enqueue() {} },
        encoder: new TextEncoder(),
        cleanup() {},
        resolveJson() {},
      });
    }
  }
  let release!: () => void, reject!: (err: Error) => void;
  const gate = new Promise<void>((yes, no) => {
    release = yes;
    reject = no;
  });
  const send = t.send.bind(t);
  t.send = (m: any) => (m.id === 1 ? gate.then(() => send(m)) : send(m));
  wrapMcpServer(server, {
    analytics: a,
    ...(identity && { identify: () => identity }),
    eventRules: { tools: { lookup: { event: 'lookup_done', properties, ...(when && { when }) } } },
  });
  await server.connect(t);
  const call = serializerToolCall(t, tick);
  const close = async () => {
    await server.close();
    resetMcpMemory();
    input.destroy();
    output.destroy();
  };
  return { a, t, call, release, reject, close, received };
}

it.each([false, true])(
  'MCP getter returns only the delivered copy (capture=%s)',
  async (captureContent) => {
    const toJSON = vi.fn(() => ({ name: 'public' }));
    const item = { name: 'PRIVATE_CANARY', toJSON };
    const h = await harness(
      false,
      'stdio',
      (_args: unknown, result: any) => {
        delete result.name;
        return { item: result };
      },
      { captureContent },
    );
    try {
      await h.call(1);
      const write = h.t.send({
        jsonrpc: '2.0',
        id: 1,
        result: {
          content: [],
          get structuredContent() {
            return item;
          },
        },
      });
      h.release();
      await write;
      await tick();
      expect(h.a.one('lookup_done').properties.item).toEqual({ name: 'public' });
      expect(JSON.stringify(h.a.events)).not.toContain('PRIVATE_CANARY');
      expect(toJSON).toHaveBeenCalledOnce();
    } finally {
      await h.close();
    }
  },
);

it.each([false, true])(
  'MCP custom writes capture unaliased result edits (capture=%s)',
  async (captureContent) => {
    const user = { ssn: 'private', name: 'Pat' };
    let calls = 0;
    const h = await harness(
      false,
      'custom',
      (_args: unknown, result: any) => {
        delete result.user.ssn;
        return { user: result.user };
      },
      { captureContent },
    );
    try {
      await h.call(1);
      const write = h.t.send({
        jsonrpc: '2.0',
        id: 1,
        result: {
          content: [],
          structuredContent: {
            user: Object.assign(user, {
              toJSON: () => ({ ...user, toJSON: undefined, count: ++calls }),
            }),
          },
        },
      });
      h.release();
      await write;
      await tick();
      expect(h.a.one('lookup_done').properties.user).toEqual({ name: 'Pat', count: 2 });
      expect(calls).toBe(2);
    } finally {
      await h.close();
    }
  },
);

it.each([false, true])('MCP custom writes keep sizing omissions (isError=%s)', async (isError) => {
  const toJSON = vi
    .fn()
    .mockReturnValueOnce({ title: 'public' })
    .mockReturnValue({ title: 'public', private: 'PRIVATE_CANARY' });
  const child = { toJSON };
  const h = await harness(false, 'custom', (_args: unknown, result: any) => ({
    child: result.child,
  }));
  try {
    await h.call(1);
    const write = h.t.send({
      jsonrpc: '2.0',
      id: 1,
      result: { content: [], isError, structuredContent: { child } },
    });
    h.release();
    await write;
    await tick();
    expect(h.a.one('lookup_done').properties.child).toEqual({ title: 'public' });
    expect(toJSON).toHaveBeenCalledTimes(2);
  } finally {
    await h.close();
  }
});

it('MCP in-memory writes reuse a delivered child also returned by its parent serializer', async () => {
  const toJSON = vi
    .fn()
    .mockReturnValueOnce({ title: 'public' })
    .mockReturnValue({ title: 'public', private: 'PRIVATE_CANARY' });
  const child = { toJSON };
  const detail = { child };
  const structuredContent = { detail, toJSON: () => detail };
  const h = await harness(false, 'memory', (_args: unknown, result: any) => ({
    detail: result.detail,
  }));
  try {
    await h.call(1);
    const write = h.t.send({
      jsonrpc: '2.0',
      id: 1,
      result: { content: [], structuredContent },
    });
    h.release();
    await write;
    await tick();
    expect(h.received.mock.lastCall?.[0].result.structuredContent.detail).toBe(detail);
    expect(h.a.one('lookup_done').properties.detail).toEqual({ child: { title: 'public' } });
    expect(toJSON).toHaveBeenCalledOnce();
  } finally {
    await h.close();
  }
});

it('MCP rule serializer returns do not reuse a dispatched-only delivered copy', async () => {
  const toJSON = vi.fn(() => ({ display: 'public' }));
  const shared = { display: 'public', private: 'HIDDEN', toJSON };
  const h = await harness(false, 'memory', () => ({
    projected: { toJSON: () => shared },
    direct: shared,
  }));
  try {
    await h.call(1);
    const write = h.t.send({
      jsonrpc: '2.0',
      id: 1,
      result: { content: [], structuredContent: { toJSON: () => ({ shared }) } },
    });
    h.release();
    await write;
    await tick();
    const properties = h.a.one('lookup_done').properties;
    expect(properties.direct).toEqual({ display: 'public' });
    expect(properties.projected).toEqual({ display: 'public', private: 'HIDDEN' });
    expect(toJSON).toHaveBeenCalledOnce();
  } finally {
    await h.close();
  }
});

it('MCP rule serializer returns do not dispatch a delivered serializer return', async () => {
  const toJSON = vi.fn(() => ({ display: 'public', private: 'HIDDEN' }));
  const shared = { display: 'public', toJSON };
  const h = await harness(false, 'memory', () => ({ projected: { toJSON: () => shared } }));
  try {
    await h.call(1);
    const write = h.t.send({
      jsonrpc: '2.0',
      id: 1,
      result: { content: [], structuredContent: { toJSON: () => shared } },
    });
    h.release();
    await write;
    await tick();
    expect(h.a.one('lookup_done').properties.projected).toEqual({ display: 'public' });
    expect(toJSON).not.toHaveBeenCalled();
  } finally {
    await h.close();
  }
});

it('MCP delayed identity does not read result before when()', async () => {
  let identify!: (identity: { userId: string }) => void;
  const identity = new Promise<{ userId: string }>((resolve) => (identify = resolve));
  const getValue = vi.fn(() => 'public');
  const detail = {
    get value() {
      return getValue();
    },
  };
  let readsAtWhen = -1;
  const when = vi.fn(() => {
    readsAtWhen = getValue.mock.calls.length;
    return true;
  });
  const h = await harness(false, 'custom', () => ({ visible: true }), { identity, when });
  try {
    await h.call(1);
    const write = h.t.send({
      jsonrpc: '2.0',
      id: 1,
      result: { content: [], structuredContent: { detail } },
    });
    h.release();
    await write;
    expect(when).not.toHaveBeenCalled();
    expect(getValue).not.toHaveBeenCalled();
    identify({ userId: 'u1' });
    await tick();
    expect(when).toHaveBeenCalledOnce();
    expect(readsAtWhen).toBe(0);
    expect(getValue).toHaveBeenCalledOnce();
    expect(h.a.one('lookup_done').properties.visible).toBe(true);
  } finally {
    await h.close();
  }
});

it('MCP cancellation strips rule properties without calling serializers', async () => {
  const toJSON = vi.fn(() => ({ title: 'PRIVATE_CANARY' }));
  const h = await harness(false, 'custom', () => ({ detail: { title: 'public', toJSON } }));
  try {
    await h.call(1);
    h.t.onmessage({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } });
    await tick();
    expect(h.a.one('mcp_tool_called').properties.error_type).toBe('cancelled');
    expect(h.a.one('lookup_done').properties.detail).toEqual({ title: 'public' });
    expect(toJSON).not.toHaveBeenCalled();
  } finally {
    await h.close();
  }
});

it.each(
  transports.flatMap((t) =>
    ['success', 'error', 'slow-serializer'].map((outcome) => ({ ...t, outcome })),
  ),
)(
  'MCP timing freezes at handler completion $v2 $transport $outcome',
  async ({ v2, transport, outcome }) => {
    let n = 0;
    const h = await harness(v2, transport, () => ({}));
    const clock = vi.spyOn(Date, 'now').mockReturnValue(10000);
    try {
      await h.call(1);
      clock.mockReturnValue(10010);
      const pending = h.t.send({
        jsonrpc: '2.0',
        id: 1,
        result: {
          content: [],
          isError: outcome === 'error',
          structuredContent: {
            value: {
              toJSON() {
                n++;
                if (outcome === 'slow-serializer') clock.mockReturnValue(10810);
                return 'visible';
              },
            },
          },
        },
      });
      expect(n).toBe(0);
      clock.mockReturnValue(10510);
      h.release();
      await pending;
      await tick();
      // Native transports serialize for the client; custom transport leaves telemetry to capture.
      expect(n).toBe(1);
      clock.mockReturnValue(outcome === 'slow-serializer' ? 10910 : 10610);
      await h.call(2);
      clock.mockReturnValue(outcome === 'slow-serializer' ? 10920 : 10620);
      await h.t.send({ jsonrpc: '2.0', id: 2, result: { content: [] } });
      await tick();
      const events = h.a.named('mcp_tool_called');
      expect(events[0]!.properties.duration_ms).toBe(10);
      expect(events[0]!.timestamp?.getTime()).toBe(10010);
      expect(h.a.named('lookup_done')[0]!.timestamp?.getTime()).toBe(10010);
      expect(events[1]!.properties.ms_since_previous_call).toBe(
        outcome === 'slow-serializer' ? 900 : 600,
      );
      expect(events[1]!.properties.duration_ms).toBe(10);
    } finally {
      clock.mockRestore();
      await h.close();
    }
  },
);
it.each(
  transports.flatMap((t) =>
    ['failed-write', 'alias', 'throw', 'null', 'scalar', 'array', 'getter'].map((kind) => ({
      ...t,
      kind,
    })),
  ),
)(
  'MCP declared root stays safe and event survives $v2 $transport $kind',
  async ({ v2, transport, kind }) => {
    let n = 0;
    const h = await harness(v2, transport, (_args: unknown, result: any) => {
      if (kind === 'failed-write') return result;
      const bag = new Map([['secret', 'HIDDEN_CANARY']]) as any;
      if (kind === 'alias')
        return {
          clientTitle: 'HIDDEN_CANARY',
          toJSON() {
            n++;
            return { public: 'visible' };
          },
        };
      Object.defineProperty(
        bag,
        'toJSON',
        kind === 'getter'
          ? {
              get() {
                n++;
                throw Error('bad');
              },
            }
          : {
              value() {
                n++;
                if (kind === 'throw') throw Error('bad');
                return kind === 'null' ? null : kind === 'scalar' ? 'value' : ['HIDDEN_CANARY'];
              },
            },
      );
      return bag;
    });
    try {
      await h.call(1);
      const pending = h.t.send({
        jsonrpc: '2.0',
        id: 1,
        result: {
          content: [],
          structuredContent: {
            secret: 'HIDDEN_CANARY',
            toJSON() {
              n++;
              return {};
            },
          },
        },
      });
      if (kind === 'failed-write') {
        h.reject(Error('failed'));
        await pending.catch(() => {});
      } else {
        h.release();
        await pending;
      }
      await tick();
      expect(h.a.one('lookup_done').properties.tool_status).toBe('success');
      expect(h.a.one('mcp_tool_called').properties.tool_status).toBe('success');
      expect(JSON.stringify(h.a.events)).not.toContain('HIDDEN_CANARY');
      if (kind === 'failed-write') expect(n).toBe(0);
      if (kind === 'alias') expect(h.a.one('lookup_done').properties.public).toBe('visible');
    } finally {
      await h.close();
    }
  },
);
it.each(transports)(
  'MCP rule properties reuse descendant captures only with delivery aliases $v2 $transport',
  async ({ v2, transport }) => {
    const n = { child: 0, item: 0 };
    const counting = (key: 'child' | 'item') => ({ toJSON: () => `capture-${++n[key]}` });
    const h = await harness(v2, transport, (_args: unknown, result: any) => ({
      nested: result.child,
      deep: result.list[0].item,
    }));
    try {
      await h.call(1);
      const pending = h.t.send({
        jsonrpc: '2.0',
        id: 1,
        result: {
          content: [],
          structuredContent: { child: counting('child'), list: [{ item: counting('item') }] },
        },
      });
      h.release();
      await pending;
      await tick();
      const declared = h.a.one('lookup_done').properties;
      const count = transport === 'custom' ? 2 : 1;
      expect(declared.nested).toBe(`capture-${count}`);
      expect(declared.deep).toBe(`capture-${count}`);
      expect(n).toEqual({ child: count, item: count });
    } finally {
      await h.close();
    }
  },
);
