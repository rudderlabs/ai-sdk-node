import { expect, it, vi } from 'vitest';
import { aiInteraction } from '../src/index.ts';
import { setup } from './helpers.ts';
import { CANARY, directToolReport, mcpToolCall } from './tool-rule-properties-driver.ts';

const versions = [false, true];
const captures = [false, true];
const transports = ['stdio', 'http-json', 'http-sse', 'memory'] as const;
const observed = versions.flatMap((v2) =>
  transports.flatMap((transport) =>
    captures.flatMap((capture) =>
      [false, true].map((ruleAfterWrite) => ({ v2, transport, capture, ruleAfterWrite })),
    ),
  ),
);
const text = (value: unknown) => [{ type: 'text', text: JSON.stringify(value) }];

it.each(observed)(
  'a separately selected getter-backed list item is withheld %j',
  async (options) => {
    const items = [{ id: 1 }];
    const get = vi.fn(() => ({ id: 2, label: CANARY }));
    Object.defineProperty(items, 1, { enumerable: true, get });
    const { properties } = await mcpToolCall({
      ...options,
      handler: () => ({ content: [], structuredContent: { items } }),
      deliver: (result) => ({
        ...result,
        structuredContent: { items: [{ id: 1 }, { id: 2, label: 'PUBLIC' }] },
      }),
      when: () => {
        expect(get).not.toHaveBeenCalled();
        return true;
      },
      properties: (_args, result) => ({ item: result.items[1], scalar: 'kept' }),
    });
    expect(get).toHaveBeenCalledOnce();
    expect(properties).toMatchObject({ scalar: 'kept' });
    expect(properties).not.toHaveProperty('item');
  },
);

it.each(observed.filter(({ capture }) => capture))(
  'error accounting copies do not hide the actual handler root %j',
  async (options) => {
    const row = { id: 1, label: CANARY };
    const { properties } = await mcpToolCall({
      ...options,
      handler: () => ({ isError: true, content: [], structuredContent: { row } }),
      deliver: (result) => ({ ...result, structuredContent: { row: { id: 1, label: 'PUBLIC' } } }),
      properties: (_args, result) => ({ handler: row, callback: result.row }),
    });
    expect(properties?.handler).toEqual({ id: 1, label: 'PUBLIC' });
    expect(properties?.callback).toEqual(properties?.handler);
  },
);

it.each(observed)('reviewer threads and text-array serializer %j', async (options) => {
  for (const kind of ['getter', 'proxy', 'deletion', 'sibling']) {
    const object = kind === 'deletion';
    const input = object ? { id: 1, ssn: CANARY } : [{ label: CANARY }];
    const delivered = object ? input : [{ label: 'PUBLIC' }];
    const serializer = vi.fn(() => ({ label: CANARY }));
    const { received, properties } = await mcpToolCall({
      ...options,
      handler: () => ({ content: text(input) }),
      deliver: () => ({ content: text(delivered) }),
      properties: (_args, result) => {
        if (kind === 'deletion') {
          delete result.ssn;
          return {
            rows: result,
            toJSON() {
              return { rows: structuredClone(this.rows) };
            },
          };
        }
        if (kind === 'getter') {
          return {
            get rows() {
              return result;
            },
            toJSON() {
              return { rows: structuredClone(this.rows) };
            },
          };
        }
        if (kind === 'proxy') return new Proxy({ rows: result }, {});
        const picked = { label: 'PUBLIC' };
        result.toJSON = () => {
          picked.label = CANARY;
          return serializer();
        };
        return { rows: result, picked };
      },
    });
    expect(received.content).toEqual(text(delivered));
    expect(JSON.stringify(properties), kind).not.toContain(CANARY);
    expect(serializer).not.toHaveBeenCalled();
    if (kind === 'sibling') expect(properties?.picked).toEqual({ label: 'PUBLIC' });
  }
});

it.each(observed)(
  'unchanged handler lists are delivered whole; aliases and changed lists are withheld %j',
  async (options) => {
    const row = { child: { label: 'PUBLIC' } };
    const { properties } = await mcpToolCall({
      ...options,
      handler: () => ({
        content: [],
        structuredContent: { left: row, right: row, kept: ['old'], edited: ['old'] },
      }),
      deliver: (result) => ({
        ...result,
        structuredContent: {
          left: { child: { label: CANARY } },
          right: { child: { label: 'PUBLIC' } },
          kept: ['delivered'],
          edited: ['delivered'],
        },
      }),
      properties: (_args, result) => {
        result.edited[0] = CANARY;
        return { alias: result.right.child, kept: result.kept, edited: result.edited };
      },
    });
    expect(properties?.kept).toEqual(['delivered']);
    expect(properties).not.toHaveProperty('alias');
    expect(properties).not.toHaveProperty('edited');
  },
);

it.each(observed.filter(({ transport }) => transport === 'memory'))(
  'memory D strips bytes and respects rule masks %j',
  async (options) => {
    const type = vi.fn(() => 'image');
    const image = { mime_type: 'image/png', data: CANARY };
    const prototype = Object.defineProperty({}, 'type', { get: type });
    Object.setPrototypeOf(image, prototype);
    const { properties } = await mcpToolCall({
      ...options,
      handler: () => ({
        content: [],
        structuredContent: {
          row: { id: 1, label: CANARY },
          image: { mime_type: 'image/png', data: CANARY },
        },
      }),
      deliver: (result) => ({
        ...result,
        structuredContent: {
          row: { id: 1, label: CANARY, raw: Uint8Array.of(83) },
          image,
        },
      }),
      properties: (_args, result) => {
        result.row.label = 'PUBLIC';
        return { row: result.row, image: result.image };
      },
    });
    expect(properties?.row).toEqual({ id: 1, label: 'PUBLIC' });
    expect(properties?.image).toEqual({ mime_type: 'image/png' });
    expect(type).not.toHaveBeenCalled();
  },
);

it.each(captures)(
  'a rejecting gate does not keep a deleted argument child alive (capture=%s)',
  async (capture) => {
    const args: { child?: object } = { child: { large: new Uint8Array(1024 * 1024) } };
    const weak = new WeakRef(args.child!);
    const when = vi.fn(() => {
      globalThis.gc?.();
      expect(weak.deref()).toBeUndefined();
      return false;
    });
    const properties = vi.fn();
    setup({
      captureContent: capture,
      eventRules: { tools: { lookup: { event: 'looked_up', when, properties } } },
    });
    await aiInteraction({ userId: 'u' }, async (interaction) => {
      interaction.recordToolCall(1, [{ id: 't', name: 'lookup', args }]);
      delete args.child;
      await new Promise((resolve) => setImmediate(resolve));
      interaction.recordToolResult('t', { result: {}, error: false });
    });
    expect(when).toHaveBeenCalledOnce();
    expect(properties).not.toHaveBeenCalled();
    expect(weak.deref()).toBeUndefined();
  },
);

it.each(captures)(
  'plain direct values keep main capture policies (capture=%s)',
  async (capture) => {
    const input = {
      image: { type: 'image', data: CANARY },
      buffer: { type: 'Buffer', data: [83] },
      opaque: { toJSON: vi.fn(() => ({ mask: 'PUBLIC' })) },
    };
    const { properties } = await directToolReport({
      capture,
      args: input,
      result: input,
      properties: (args) => {
        delete args.image.type;
        delete args.buffer.type;
        return {
          image: args.image,
          buffer: args.buffer,
          opaque: args.opaque,
          mixed: [{ type: 'image', data: CANARY }, { data: 'PUBLIC' }],
          sparse: Object.assign(new Array<unknown>(2), { 1: 'ready' }),
          getter: {
            get id() {
              return 1;
            },
            toJSON() {
              return { id: this.id };
            },
          },
        };
      },
    });
    expect(JSON.stringify(properties)).not.toContain(CANARY);
    expect(properties).toMatchObject({
      image: {},
      buffer: {},
      opaque: { mask: 'PUBLIC' },
      mixed: [{ type: 'image' }, { data: 'PUBLIC' }],
      sparse: [null, 'ready'],
      getter: { id: 1 },
    });
    expect(properties?.buffer).not.toHaveProperty('data');
    expect(input.opaque.toJSON).toHaveBeenCalledOnce();
  },
);

it.each(captures)(
  'shortening a stale memo does not free budget for a later property (capture=%s)',
  async (capture) => {
    const { properties } = await directToolReport({
      capture,
      args: { list: Array(99_998).fill(null) },
      result: {},
      separateResult: true,
      properties: (args) => {
        args.list.length = 0;
        return { leading: { list: args.list }, trailing: CANARY };
      },
    });
    expect(properties).not.toHaveProperty('trailing');
  },
);

it.each(observed)(
  'whole-list delivery does not restore stripped media fields %j',
  async (options) => {
    const { properties } = await mcpToolCall({
      ...options,
      handler: () => ({
        content: [],
        structuredContent: { list: [{ type: 'image', data: CANARY }] },
      }),
      deliver: (result) => ({ ...result, structuredContent: { list: [{ data: CANARY, id: 1 }] } }),
      properties: (_args, result) => ({ list: result.list }),
    });
    expect(JSON.stringify(properties)).not.toContain(CANARY);
  },
);

it.each(observed)('differential: base telemetry and serializer count %j', async (options) => {
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    const toJSON = vi.fn(() => ({ label: 'PUBLIC' }));
    const { a, properties } = await mcpToolCall({
      ...options,
      handler: () => ({
        content: [],
        structuredContent: { row: { id: 1, label: CANARY, tool: { toJSON } } },
      }),
      deliver: (original) => ({
        ...original,
        structuredContent: {
          row: { id: 1, label: 'PUBLIC', tool: original.structuredContent.row.tool },
        },
      }),
      properties: (_args, result) => ({ row: result.row }),
    });
    const baseline = a.events.filter(({ event }) => event !== 'looked_up');
    expect(JSON.stringify(baseline)).not.toContain(CANARY);
    expect(a.one('mcp_tool_called').properties.result_size_bytes).toBe(94);
    expect(JSON.stringify(properties)).not.toContain(CANARY);
    expect(toJSON.mock.calls.length).toBeLessThanOrEqual(1);
  } finally {
    vi.useRealTimers();
  }
});
