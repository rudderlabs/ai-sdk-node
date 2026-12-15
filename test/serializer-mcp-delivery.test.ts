import { serializerToolCall } from './mcp-helpers.ts';
/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-deprecated -- cover both MCP SDK lines and native writes */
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
  rewrite: (message: any) => any = (message: any) => message,
) {
  const a = setup({ captureContent: true, redact: false });
  const Server: any = v2 ? Server2 : Server1;
  const server = new Server({ name: 'round1', version: '1' }, { capabilities: { tools: {} } });
  server.setRequestHandler(v2 ? 'tools/call' : CallToolRequestSchema, () => new Promise(() => {}));
  server.setRequestHandler(v2 ? 'tools/list' : ListToolsRequestSchema, () => ({
    tools: [{ name: 'lookup', inputSchema: { type: 'object' } }],
  }));
  const input = new PassThrough(),
    output = new PassThrough();
  output.resume();
  const t: any =
    transport === 'custom'
      ? { start: async () => {}, close: async () => {}, send: async () => {} }
      : transport === 'stdio'
        ? new (v2 ? Stdio2 : Stdio1)(input, output)
        : new (v2 ? Http2 : Http1)({ enableJsonResponse: transport === 'http-json' });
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
  t.send = (m: any) => (m.id === 1 ? gate.then(() => send(rewrite(m))) : send(m));
  wrapMcpServer(server, {
    analytics: a,
    eventRules: { tools: { lookup: { event: 'lookup_done', properties } } },
  });
  await server.connect(t);
  const call = serializerToolCall(t, tick);
  const close = async () => {
    await server.close();
    resetMcpMemory();
    input.destroy();
    output.destroy();
  };
  return { a, t, call, release, reject, close };
}

it.each(transports.filter(({ transport }) => transport !== 'custom'))(
  'MCP applies rule edits to delivered copies, not the wire ($v2 $transport)',
  async ({ v2, transport }) => {
    const root = {
      ssn: 'delete-root',
      unchanged: 'handler-secret',
      nested: { ssn: 'delete-nested', mask: 'private', nullable: 'private' },
    };
    const delivered = {
      ssn: 'middleware-root',
      unchanged: 'middleware-mask',
      nested: { ssn: 'middleware-nested', mask: 'middleware', nullable: 'middleware' },
    };
    const wire = { content: [], structuredContent: delivered };
    const h = await harness(
      v2,
      transport,
      (_args: unknown, result: typeof root) => {
        Reflect.deleteProperty(result, 'ssn');
        Reflect.deleteProperty(result.nested, 'ssn');
        Object.assign(result.nested, { mask: '***', nullable: null, added: 'private' });
        return { root: result, nested: result.nested };
      },
      (message) => ({ ...message, result: wire }),
    );
    try {
      await h.call(1);
      const write = h.t.send({
        jsonrpc: '2.0',
        id: 1,
        result: { content: [], structuredContent: root },
      });
      h.release();
      await write;
      await tick();
      const nested = { mask: '***', nullable: null };
      expect(h.a.one('lookup_done').properties.root).toEqual({
        unchanged: 'middleware-mask',
        nested,
      });
      expect(h.a.one('lookup_done').properties.nested).toEqual(nested);
      expect(h.a.one('mcp_tool_called').properties.result_size_bytes).toBe(
        Buffer.byteLength(JSON.stringify(wire)),
      );
      expect(delivered.ssn).toBe('middleware-root');
      expect(delivered.nested.ssn).toBe('middleware-nested');
    } finally {
      await h.close();
    }
  },
);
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
  'MCP rule properties reuse delivered descendant captures $v2 $transport',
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
      expect(declared.nested).toBe('capture-1');
      expect(declared.deep).toBe('capture-1');
      expect(n).toEqual({ child: 1, item: 1 });
    } finally {
      await h.close();
    }
  },
);
