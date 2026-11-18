import { PassThrough } from 'node:stream';
import { isDeepStrictEqual } from 'node:util';
import { SSEServerTransport as SSE1 } from '@modelcontextprotocol/sdk/server/sse.js';
import { StdioServerTransport as Stdio1 } from '@modelcontextprotocol/sdk/server/stdio.js';
import { WebStandardStreamableHTTPServerTransport as Http1 } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { StdioServerTransport as Stdio2 } from '@modelcontextprotocol/server/stdio';
import { Server as Server1 } from '@modelcontextprotocol/sdk/server/index.js';
import { InMemoryTransport as Memory1 } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  Server as Server2,
  InMemoryTransport as Memory2,
  WebStandardStreamableHTTPServerTransport as Http2,
} from '@modelcontextprotocol/server';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { expect, it } from 'vitest';
import { wrapMcpServer } from '../src/mcp/index.ts';
import { resetMcpMemory } from '../src/mcp/memory.ts';
import { setup } from './helpers.ts';

/* eslint-disable @typescript-eslint/no-explicit-any -- exercise raw transport responses */
/* eslint-disable @typescript-eslint/no-deprecated -- real low-level SDK servers */

const tick = () => new Promise<void>((done) => setImmediate(done));
const kinds = [
  'json',
  'date',
  'buffer',
  'getter',
  'own-toJSON',
  'inherited-toJSON',
  'proxy',
  'bigint',
  'boxed',
] as const;
const fields = [
  'error',
  'error.message',
  'error.data',
  'result',
  'result.isError',
  'result.structuredContent',
] as const;
const transports = [
  'stdio',
  'memory',
  'http-sse',
  'http-json',
  'http-store',
  'http-batch',
  'legacy-sse',
] as const;
interface Cell {
  v2: boolean;
  kind: (typeof kinds)[number];
  field: (typeof fields)[number];
  transport: (typeof transports)[number];
  reject: boolean;
  pending: boolean;
  reuse: boolean;
  capture: boolean;
}
interface Run {
  wire: string[];
  events: any[];
  revisions: number[];
}
// Legacy SSE does not exist in SDK 2.x. Raw sends permit all value/field pairs,
// including malformed protocol values; these must preserve their wire behavior.
const cells: Cell[] = [];
for (const v2 of [false, true])
  for (const transport of transports) {
    if (v2 && transport === 'legacy-sse') continue;
    for (const kind of kinds)
      for (const field of fields)
        for (const reject of [false, true])
          for (const pending of [false, true])
            for (const reuse of [false, true])
              cells.push({ v2, transport, kind, field, reject, pending, reuse, capture: true });
    cells.push({
      v2,
      transport,
      kind: 'json',
      field: 'result',
      reject: false,
      pending: true,
      reuse: true,
      capture: false,
    });
  }
const key = (cell: Cell) =>
  [
    cell.v2 ? '2.x' : '1.x',
    cell.transport,
    cell.kind,
    cell.field,
    cell.reject ? 'reject' : 'resolve',
    cell.pending ? 'pending' : 'done',
    cell.reuse ? 'reuse' : 'fresh',
    cell.capture ? 'on' : 'off',
  ].join('/');

async function run(cell: Cell, instrumented: boolean): Promise<Run> {
  resetMcpMemory();
  const analytics = setup();
  const events: any[] = [];
  const revisions: number[] = [];
  let revision = 1;
  const low: any = new (cell.v2 ? Server2 : Server1)(
    { name: 'matrix', version: '1' },
    { capabilities: { tools: {} } },
  );
  low.setRequestHandler(
    cell.v2 ? 'tools/call' : CallToolRequestSchema,
    () => new Promise(() => {}),
  );
  let releaseLookup!: () => void;
  const lookup = new Promise<void>((done) => {
    releaseLookup = done;
  });
  low.setRequestHandler(cell.v2 ? 'tools/list' : ListToolsRequestSchema, async () => {
    if (cell.pending) await lookup;
    return { tools: [{ name: 'lookup', inputSchema: { type: 'object' } }] };
  });
  if (instrumented)
    wrapMcpServer(low, {
      captureContent: cell.capture,
      analytics: {
        track: (event: any) => {
          events.push(event);
          if (event.event === 'mcp_tool_called') revisions.push(revision);
        },
      },
    });
  const wire: string[] = [];
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  stdout.on('data', (chunk: Buffer) => wire.push(chunk.toString()));
  const [peer, memory] = (cell.v2 ? Memory2 : Memory1).createLinkedPair();
  peer.onmessage = (message: any) => wire.push(JSON.stringify(message));
  const storeReleases: Array<() => void> = [];
  const http: any = new (cell.v2 ? Http2 : Http1)({
    enableJsonResponse: ['http-json', 'http-batch'].includes(cell.transport),
    ...(cell.transport === 'http-store'
      ? {
          eventStore: {
            replayEventsAfter: async () => 'stream',
            storeEvent: () =>
              new Promise<string>((done) => storeReleases.push(() => done('event'))),
          },
        }
      : {}),
  });
  const legacy: any =
    cell.transport === 'legacy-sse' ? new SSE1('/messages', {} as any) : undefined;
  if (legacy) {
    legacy.start = async () => {};
    legacy._sseResponse = { write: (chunk: string) => wire.push(chunk), end: () => {} };
  }
  const t: any =
    cell.transport === 'stdio'
      ? new (cell.v2 ? Stdio2 : Stdio1)(stdin, stdout)
      : cell.transport === 'memory'
        ? memory
        : (legacy ?? http);
  const send = t.send.bind(t);
  const writes: Array<{ resolve: () => void; reject: () => void }> = [];
  t.send = (message: any) => {
    const messageId = Number(message.id);
    if (cell.transport.startsWith('http')) {
      const streamId = `stream-${message.id}`;
      const requestId =
        cell.transport === 'http-batch' && message.id > 100 ? messageId - 100 : messageId;
      const id = `stream-${requestId}`;
      http._requestToStreamMapping.set(message.id, cell.transport === 'http-batch' ? id : streamId);
      if (cell.transport === 'http-batch') http._requestToStreamMapping.set(requestId + 100, id);
      if (!http._streamMapping.has(id))
        http._streamMapping.set(id, {
          controller: {
            enqueue: (chunk: Uint8Array) => wire.push(new TextDecoder().decode(chunk)),
          },
          encoder: new TextEncoder(),
          cleanup: () => {},
          resolveJson: (response: Response) => {
            void response.text().then((text) => wire.push(text));
          },
        });
    }
    const sent = Promise.resolve(send(message));
    if (message.id > 100) return sent;
    const gate = new Promise<void>((resolve, reject) =>
      writes.push({ resolve, reject: () => reject(new Error('write failed')) }),
    );
    return sent.then(() => gate);
  };
  const original = Object.getOwnPropertyDescriptor(BigInt.prototype, 'toJSON');
  if (cell.kind === 'bigint')
    Object.defineProperty(BigInt.prototype, 'toJSON', {
      configurable: true,
      value(this: bigint) {
        return this.toString();
      },
    });
  const result = () => ({
    ...(cell.v2 ? { resultType: 'complete' } : {}),
    isError: true,
    content: [{ type: 'text', text: `failure ${revision}` }],
    structuredContent: { label: `request ${revision}` },
  });
  const base = () =>
    cell.field === 'error'
      ? { code: -32603, message: `failure ${revision}` }
      : cell.field === 'error.message'
        ? `failure ${revision}`
        : cell.field === 'result'
          ? result()
          : cell.field === 'result.isError'
            ? true
            : { label: `request ${revision}` };
  const value = () => {
    const plain: any = base();
    switch (cell.kind) {
      case 'json':
      case 'getter':
        return plain;
      case 'date':
        return new Date('2026-01-01T00:00:00.000Z');
      case 'buffer':
        return Buffer.from(`request ${revision}`);
      case 'bigint':
        return BigInt(revision);
      case 'boxed':
        return new String(`request ${revision}`);
      case 'own-toJSON':
        return {
          toJSON() {
            return base();
          },
        };
      case 'inherited-toJSON': {
        class Value {
          toJSON() {
            return base();
          }
        }
        return new Value();
      }
      case 'proxy':
        return new Proxy(typeof plain === 'object' ? plain : { value: plain }, {
          get: Reflect.get,
          getOwnPropertyDescriptor: Reflect.getOwnPropertyDescriptor,
          ownKeys: Reflect.ownKeys,
          getPrototypeOf: Reflect.getPrototypeOf,
        });
    }
  };
  const response: any = {
    jsonrpc: '2.0',
    id: 1,
    ...(cell.field.startsWith('error')
      ? { error: { code: -32603, message: 'failure 1', data: {} } }
      : { result: result() }),
  };
  const apply = () => {
    response.id = revision;
    Reflect.deleteProperty(response, 'error');
    Reflect.deleteProperty(response, 'result');
    if (cell.field.startsWith('error'))
      response.error = { code: -32603, message: `failure ${revision}`, data: {} };
    else response.result = result();
    const parts = cell.field.split('.');
    const target = parts.length === 1 ? response : response[parts[0]!];
    const field = parts.at(-1)!;
    if (cell.kind === 'getter')
      Object.defineProperty(target, field, {
        configurable: true,
        enumerable: true,
        get: () => {
          return base();
        },
      });
    else target[field] = value();
  };
  try {
    await low.connect(t);
    apply();
    const pendingWrites: Promise<void>[] = [];
    for (let request = 1; request <= (cell.reuse ? 2 : 1); request++) {
      t.onmessage({
        jsonrpc: '2.0',
        id: request,
        method: 'tools/call',
        params: { name: 'lookup', arguments: { request } },
      });
      await tick();
      const sent = Promise.resolve(t.send(response));
      void sent.catch(() => {});
      pendingWrites.push(sent);
      if (cell.transport === 'http-batch')
        pendingWrites.push(t.send({ jsonrpc: '2.0', id: request + 100, result: {} }));
      // Reuse immediately, before the write or lookup can complete.
      if (request === 1 && cell.reuse) {
        revision = 2;
        apply();
      }
    }
    for (const release of storeReleases) release();
    await tick();
    releaseLookup();
    await tick();
    for (const write of writes) {
      if (cell.reject) write.reject();
      else write.resolve();
    }
    await Promise.allSettled(pendingWrites);
    await tick();
    return {
      wire,
      revisions,
      events: events
        .filter((event) => event.event === 'mcp_tool_called')
        .map((event) => event.properties),
    };
  } finally {
    releaseLookup();
    for (const release of storeReleases) release();
    for (const write of writes) write.resolve();
    await low.close();
    await peer.close();
    stdin.destroy();
    stdout.destroy();
    if (original) Object.defineProperty(BigInt.prototype, 'toJSON', original);
    else Reflect.deleteProperty(BigInt.prototype, 'toJSON');
    resetMcpMemory();
    expect(analytics.events).toEqual([]);
  }
}

// Exotic values need app reads; reused responses retain capture-off's read timing.
// error.data is never read by the copy.
const reusedAppReadLimit = (cell: Cell) =>
  cell.reuse && cell.kind !== 'json' && cell.field !== 'error.data';

const stable = (event: any) =>
  Object.fromEntries(
    Object.entries(event ?? {}).filter(
      ([name]) =>
        ![
          'duration_ms',
          'interaction_id',
          'mcp_session_id',
          'ms_since_previous_call',
          'error_message',
          'result_size_bytes',
          'result_tokens_estimate',
          'result_content_types',
          'result_paginated',
        ].includes(name),
    ),
  );

const hasErrorText = (cell: Cell) =>
  cell.field === 'error.data' ||
  cell.field === 'result.structuredContent' ||
  (['json', 'getter', 'proxy', 'own-toJSON', 'inherited-toJSON'].includes(cell.kind) &&
    !(cell.kind === 'proxy' && ['error.message', 'result.isError'].includes(cell.field)));

it('exhaustive held error_message matrix', async () => {
  expect(cells).toHaveLength(5629);
  const failures: string[] = [];
  let passed = 0;
  for (const cell of cells) {
    const id = key(cell);
    const raw = await run(cell, false);
    const reference = await run({ ...cell, capture: false }, true);
    const wrapped = await run(cell, true);
    const limited = reusedAppReadLimit(cell);
    // A fresh capture-off response supplies request 1's values before reuse.
    const own =
      cell.reuse && !limited
        ? await run({ ...cell, capture: false, reuse: false }, true)
        : reference;
    const cellFailures: string[] = [];
    if (!isDeepStrictEqual(raw.wire, wrapped.wire)) cellFailures.push('bytes');
    if (wrapped.events.length !== (cell.reuse ? 2 : 1)) cellFailures.push('event count');
    if (wrapped.events.some((event, index) => event.request_id !== String(index + 1)))
      cellFailures.push('request identity');
    for (let index = 0; index < wrapped.events.length; index++) {
      const event = wrapped.events[index];
      const expected = index === 0 ? own.events[index] : reference.events[index];
      if (!isDeepStrictEqual(stable(event), stable(expected)))
        cellFailures.push(`${limited ? 'capture-off' : 'own request'} values:${index + 1}`);
      const revision = limited ? reference.revisions[index] : index + 1;
      const delivered = raw.wire
        .flatMap((frame) => frame.split('\n'))
        .flatMap((line) => {
          const json = line.startsWith('data: ') ? line.slice(6) : line;
          if (!json.startsWith('{') && !json.startsWith('[')) return [];
          try {
            const value = JSON.parse(json);
            return Array.isArray(value) ? value : [value];
          } catch {
            return [];
          }
        })
        .find((message) => String(message.id) === event.request_id);
      const wireText =
        typeof delivered?.error?.message === 'string'
          ? delivered.error.message
          : delivered?.result
            ? delivered.result.content
                ?.filter((part: any) => part.type === 'text')
                .map((part: any) => part.text)
                .join('\n')
            : undefined;
      if (
        cell.transport !== 'memory' &&
        delivered?.result !== undefined &&
        cell.field.startsWith('result')
      ) {
        const bytes =
          !cell.reject && delivered?.result !== undefined
            ? Buffer.byteLength(JSON.stringify(delivered.result))
            : undefined;
        if (event.result_size_bytes !== bytes)
          cellFailures.push(`delivered result size:${index + 1}`);
        if (
          event.result_tokens_estimate !== (bytes === undefined ? undefined : Math.floor(bytes / 4))
        )
          cellFailures.push(`delivered result tokens:${index + 1}`);
      }
      const capturedText =
        cell.transport !== 'memory' && delivered
          ? wireText
          : cell.field === 'error.message' && cell.kind === 'boxed'
            ? `request ${revision}`
            : cell.field === 'error.message' && cell.kind === 'date'
              ? '2026-01-01T00:00:00.000Z'
              : cell.field === 'error.message' && cell.kind === 'bigint'
                ? String(revision)
                : hasErrorText(cell)
                  ? `failure ${revision}`
                  : undefined;
      const text =
        cell.capture &&
        !cell.reject &&
        event.tool_status === 'error' &&
        event.error_type !== 'cancelled' &&
        capturedText !== undefined
          ? capturedText
          : undefined;
      if (
        event.error_message !== text ||
        Object.hasOwn(event, 'error_message') !== (text !== undefined)
      )
        cellFailures.push(`${limited ? 'capture-off' : 'own request'} error_message:${index + 1}`);
    }
    if (!cellFailures.length) passed++;
    failures.push(...cellFailures.map((failure) => `${id}: ${failure}`));
  }
  console.log(JSON.stringify({ cells: cells.length, pass: passed, fail: cells.length - passed }));
  expect(failures, 'matrix failures').toEqual([]);
}, 240_000);
