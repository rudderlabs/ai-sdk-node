/* eslint-disable @typescript-eslint/no-explicit-any -- live tool values of any shape */
import { once } from 'node:events';
import { PassThrough } from 'node:stream';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { describe, expect, it, vi } from 'vitest';
import { wrapMcpServer } from '../src/mcp/index.ts';
import { resetMcpMemory } from '../src/mcp/memory.ts';
import { setup } from './helpers.ts';
import {
  assertToolRuleCaseKnown,
  CANARY,
  captures,
  directToolReport,
  mcpToolCall,
  observedTransports,
  runDirectCase,
  runMcpCase,
  toolRuleFixture,
} from './tool-rule-properties-driver.ts';

const sdks = [
  { v2: false, sdk: 'sdk-v1' },
  { v2: true, sdk: 'server-v2' },
];
/** Transports whose writes the SDK observes; `memory` hands the client objects, not bytes. */
const everyObserved = sdks.flatMap((sdk) =>
  observedTransports(sdk.v2).flatMap((transport) =>
    [true, false].map((capture) => ({ ...sdk, transport, capture })),
  ),
);
const text = (value: unknown) => [{ type: 'text', text: JSON.stringify(value) }];

describe('MCP serializer receiver matrix', () => {
  function trackedSerializer<Receiver, Output>(serialize: (this: Receiver) => Output) {
    const calls = vi.fn(serialize);
    return {
      calls,
      toJSON(this: Receiver) {
        return calls.call(this);
      },
    };
  }

  const shapes = [
    { name: 'single text block', build: (label: string) => ({ content: text([{ label }]) }) },
    {
      name: 'several text blocks',
      build: (label: string) => ({
        content: [{ type: 'text', text: label }, ...text('tail')],
      }),
    },
    {
      name: 'structuredContent object',
      build: (label: string) => ({ content: [], structuredContent: { id: 1, label } }),
    },
    {
      name: 'structuredContent list',
      build: (label: string) => ({ content: [], structuredContent: [{ label }] }),
    },
    {
      name: 'mixed blocks',
      build: (label: string) => ({
        content: [
          { type: 'text', text: label },
          { type: 'image', mimeType: 'image/png', data: 'AA==' },
        ],
      }),
    },
  ];
  const receivers = [
    {
      name: 'direct bag, own serializer',
      wrap: (rows: unknown) => ({ rows }),
      read: (receiver: any) => receiver.rows,
    },
    {
      name: 'nested key, inherited serializer',
      wrap: (rows: unknown) => ({ envelope: { rows } }),
      read: (receiver: any) => receiver.envelope.rows,
      inherited: true,
    },
    {
      name: 'fresh list of objects',
      wrap: (rows: unknown) => ({ entries: [{ rows }] }),
      read: (receiver: any) => receiver.entries[0].rows,
      nested: true,
    },
    {
      name: 'list inside object inside list',
      wrap: (rows: unknown) => ({ entries: [{ list: [rows] }] }),
      read: (receiver: any) => receiver.entries[0].list[0],
      inherited: true,
      nested: true,
    },
    {
      name: 'non-enumerable symbol field',
      wrap: (rows: unknown) => Object.defineProperty({}, Symbol.for('rows'), { value: rows }),
      read: (receiver: any) => receiver[Symbol.for('rows')],
      hidden: true,
    },
  ];
  const cells = everyObserved.flatMap((cell) => [false, true].map((spans) => ({ ...cell, spans })));

  describe.each(shapes)('$name', ({ build, name }) => {
    describe.each(receivers)('$name', ({ wrap, read, inherited, nested, hidden }) => {
      it.each(cells)('$sdk $transport capture=$capture spans=$spans', async (cell) => {
        const privateText = name === 'several text blocks' ? 'PRIVATE' : CANARY;
        const first = (rows: any) => (Array.isArray(rows) ? rows[0] : rows);
        const { calls, toJSON } = trackedSerializer(function (this: object) {
          return { row: JSON.stringify(first(read(this))) };
        });
        const withSerializer = (rows: unknown) => {
          const receiver = wrap(rows);
          if (inherited) Object.setPrototypeOf(receiver, { toJSON });
          else Object.assign(receiver, { toJSON });
          return receiver;
        };
        const { a, properties, received } = await mcpToolCall({
          ...cell,
          rawResponse: name === 'structuredContent list',
          handler: () => build(privateText),
          deliver: (reply) =>
            name === 'several text blocks'
              ? {
                  ...reply,
                  content: [{ ...reply.content[0], text: 'PUBLIC' }, ...reply.content.slice(1)],
                }
              : build('PUBLIC'),
          properties: (_args, result) =>
            nested ? { keep: 'PUBLIC', inner: [withSerializer(result)] } : withSerializer(result),
        });
        expect(received).toEqual(build('PUBLIC'));
        expect(a.named('mcp_tool_called')).toHaveLength(1);
        expect(a.named('looked_up')).toHaveLength(1);
        expect(JSON.stringify(a.events)).not.toContain('PRIVATE');
        const row = JSON.stringify(
          name === 'single text block' || name.startsWith('structuredContent')
            ? { ...(name.endsWith('object') && { id: 1 }), label: 'PUBLIC' }
            : { type: 'text', text: 'PUBLIC' },
        );
        const rebuilt = name !== 'structuredContent object';
        if (rebuilt && inherited && !nested) {
          expect(properties).not.toHaveProperty('row');
          expect((properties?.envelope as { rows: unknown[] }).rows[0]).toEqual(JSON.parse(row));
          expect(calls).not.toHaveBeenCalled();
        } else {
          if (rebuilt && hidden) expect(properties).not.toHaveProperty('row');
          else
            expect(properties).toMatchObject(
              nested ? { keep: 'PUBLIC', inner: [{ row }] } : { row },
            );
          expect(calls).toHaveBeenCalledTimes(1);
        }
      });
    });
  });

  describe.each(shapes.filter(({ name }) => name !== 'structuredContent object'))(
    'array-result getters: $name',
    ({ build, name }) => {
      const getters = [
        {
          variant: 'own enumerable getter',
          make: (read: () => unknown, toJSON: () => unknown) => ({
            get rows() {
              return read();
            },
            toJSON,
          }),
          expected: 'row',
          reads: 1,
        },
        {
          variant: 'own non-enumerable getter',
          make: (read: () => unknown, toJSON: () => unknown) =>
            Object.defineProperty({ toJSON }, 'rows', { get: read }),
          expected: 'absent',
          reads: 0,
        },
        {
          variant: 'inherited getter via class',
          make: (read: () => unknown, toJSON: () => unknown) =>
            new (class {
              toJSON = toJSON;
              get rows() {
                return read();
              }
            })(),
          expected: 'absent',
          reads: 0,
        },
        {
          variant: 'inherited serializer via class',
          make: (read: () => unknown, toJSON: (this: object) => unknown) =>
            new (class {
              rows = read();
              toJSON() {
                return toJSON.call(this);
              }
            })(),
          expected: 'rows',
          reads: 1,
        },
        {
          variant: 'nested enumerable getter returning a slice',
          make: (read: () => unknown, toJSON: () => unknown) => ({
            keep: 'PUBLIC',
            inner: [
              {
                toJSON,
                get rows() {
                  return (read() as unknown[]).slice(0, 1);
                },
              },
            ],
          }),
          expected: 'empty list',
          reads: 0,
        },
        {
          variant: 'nested inherited non-enumerable getter',
          make: (read: () => unknown, toJSON: () => unknown) => ({
            keep: 'PUBLIC',
            inner: {
              toJSON,
              envelope: new (class {
                get rows() {
                  return read();
                }
              })(),
            },
          }),
          expected: 'omit',
          reads: 0,
        },
      ];
      describe.each(getters)('$variant', ({ make, expected, reads }) => {
        it.each(cells)('$sdk $transport capture=$capture spans=$spans', async (cell) => {
          const { calls, toJSON } = trackedSerializer(function (this: any) {
            return { row: JSON.stringify((this.envelope ?? this).rows?.[0]) };
          });
          let read: ReturnType<typeof vi.fn> | undefined;
          const { a, properties, received } = await mcpToolCall({
            ...cell,
            rawResponse: name === 'structuredContent list',
            handler: () => build(name === 'several text blocks' ? 'PRIVATE' : CANARY),
            deliver: (reply) =>
              name === 'several text blocks'
                ? {
                    ...reply,
                    content: [{ ...reply.content[0], text: 'PUBLIC' }, ...reply.content.slice(1)],
                  }
                : build('PUBLIC'),
            properties: (_args, result) => make((read = vi.fn(() => result)), toJSON),
          });
          expect(received).toEqual(build('PUBLIC'));
          expect(a.named('mcp_tool_called')).toHaveLength(1);
          expect(a.named('looked_up')).toHaveLength(1);
          expect(JSON.stringify(a.events)).not.toContain('PRIVATE');
          const first =
            name === 'single text block' || name === 'structuredContent list'
              ? { label: 'PUBLIC' }
              : { type: 'text', text: 'PUBLIC' };
          if (expected === 'row') expect(properties?.row).toBe(JSON.stringify(first));
          else expect(properties).not.toHaveProperty('row');
          if (expected === 'rows') expect((properties?.rows as unknown[])?.[0]).toEqual(first);
          if (expected === 'omit' || expected === 'empty list') {
            expect(properties?.keep).toBe('PUBLIC');
            expect(properties?.inner).toEqual(expected === 'empty list' ? [] : undefined);
          }
          expect(read).toHaveBeenCalledTimes(reads);
          expect(calls).toHaveBeenCalledTimes(expected === 'row' || expected === 'absent' ? 1 : 0);
        });
      });
    },
  );

  it.each(cells)('omits an unpaired receiver ($sdk $transport $capture/$spans)', async (cell) => {
    const { calls, toJSON } = trackedSerializer(function (this: any) {
      return JSON.stringify(this.envelope.rows[0]);
    });
    const { a, properties } = await mcpToolCall({
      ...cell,
      handler: () => ({ content: [...text(CANARY), ...text('tail')] }),
      deliver: () => ({ content: [...text('PUBLIC'), ...text('tail'), ...text('extra')] }),
      properties: (_args, rows) => ({ keep: 'PUBLIC', inner: { envelope: { rows }, toJSON } }),
    });
    expect(JSON.stringify(a.events)).not.toContain(CANARY);
    expect(properties?.keep).toBe('PUBLIC');
    expect(properties).not.toHaveProperty('inner');
    expect(calls).not.toHaveBeenCalled();
  });

  it.each(cells)(
    'pairs the whole handler result under another key ($sdk $transport $capture/$spans)',
    async (cell) => {
      const handlerResult = { content: [{ type: 'text', text: CANARY }, ...text('tail')] };
      const { calls, toJSON } = trackedSerializer(function (this: {
        envelope: { reply: typeof handlerResult };
      }) {
        return { row: JSON.stringify(this.envelope.reply.content[0]) };
      });
      const { a, properties } = await mcpToolCall({
        ...cell,
        rawResponse: true,
        handler: () => handlerResult,
        deliver: () => ({ content: [{ type: 'text', text: 'PUBLIC' }, ...text('tail')] }),
        properties: () => ({ envelope: { reply: handlerResult }, toJSON }),
      });
      expect(JSON.stringify(a.events)).not.toContain(CANARY);
      expect(properties?.row).toBe(JSON.stringify({ type: 'text', text: 'PUBLIC' }));
      expect(calls).toHaveBeenCalledTimes(1);
    },
  );

  it.each(cells)(
    'keeps rule deletions and delivery stripping before serializing ($sdk $transport $capture/$spans)',
    async (cell) => {
      const { calls, toJSON } = trackedSerializer(function (this: any) {
        return { row: JSON.stringify(this.entries[0].rows[0]) };
      });
      const { a, properties } = await mcpToolCall({
        ...cell,
        handler: () => ({ content: text([{ id: 1, deleted: 'PRIVATE', data: CANARY }]) }),
        deliver: () => ({
          content: text([{ id: 1, deleted: 'PUBLIC', data: 'PUBLIC', type: 'image' }]),
        }),
        properties: (_args, rows) => {
          delete rows[0].deleted;
          return { inner: { entries: [{ rows }], toJSON } };
        },
      });
      expect(JSON.stringify(a.events)).not.toContain('PRIVATE');
      expect(properties?.inner).toEqual({ row: JSON.stringify({ id: 1, type: 'image' }) });
      expect(calls).toHaveBeenCalledTimes(1);
    },
  );

  it.each(cells)(
    'does not introduce another serializer identity when detaching ($sdk $transport $capture/$spans)',
    async (cell) => {
      const { calls, toJSON } = trackedSerializer(function (this: any) {
        return { row: JSON.stringify(this.rows[0]) };
      });
      const { a, properties } = await mcpToolCall({
        ...cell,
        handler: () => ({ content: [{ type: 'text', text: CANARY }, ...text('tail')] }),
        deliver: () => ({ content: [{ type: 'text', text: 'PUBLIC' }, ...text('tail')] }),
        properties: (_args, rows) => {
          const inner = { rows, toJSON };
          return {
            outer: {
              inner,
              toJSON() {
                return { wrapper: { inner: this.inner } };
              },
            },
            inner,
          };
        },
      });
      expect(JSON.stringify(a.events)).not.toContain(CANARY);
      expect(properties).not.toHaveProperty('outer');
      expect(properties?.inner).toEqual({ row: JSON.stringify({ type: 'text', text: 'PUBLIC' }) });
      expect(calls).toHaveBeenCalledTimes(1);
    },
  );
});

describe.each(
  everyObserved.flatMap((cell) =>
    [false, true].map((ruleAfterWrite) => ({ ...cell, ruleAfterWrite })),
  ),
)('MCP intersection ($sdk $transport capture=$capture late=$ruleAfterWrite)', (cell) => {
  it('omits a child stripped by its delivered media parent', async () => {
    const { properties } = await mcpToolCall({
      ...cell,
      handler: () => ({
        content: [],
        structuredContent: { image: { id: 1, data: { label: 'PUBLIC' } } },
      }),
      deliver: (result) => {
        result.structuredContent.image.mime_type = 'image/png';
        result.structuredContent.image.data.label = 'PRIVATE';
        return result;
      },
      properties: (_args, result) => ({ pick: result.image.data }),
    });
    expect(properties).not.toHaveProperty('pick');
  });

  it('compares Dates in their captured form', async () => {
    const { properties } = await mcpToolCall({
      ...cell,
      handler: () => ({ content: [], structuredContent: { id: 1, stamp: new Date(0) } }),
      properties: (_args, result) => ({ pick: result, stamp: result.stamp }),
    });
    const stamp = new Date(0).toISOString();
    expect(properties).toMatchObject({ pick: { id: 1, stamp }, stamp });
  });

  it('keeps a matching map when middleware adds an unrelated Date', async () => {
    const { properties } = await mcpToolCall({
      ...cell,
      handler: () => ({ content: [], structuredContent: { row: { id: 1 } } }),
      deliver: (result) => ({
        ...result,
        structuredContent: { ...result.structuredContent, stamp: new Date(0) },
      }),
      properties: (_args, result) => ({ pick: result.row }),
    });
    expect(properties?.pick).toEqual({ id: 1 });
  });

  it('does not count an undefined handler key as shared with delivery', async () => {
    const { properties } = await mcpToolCall({
      ...cell,
      handler: () => ({ content: [], structuredContent: { row: { optional: undefined } } }),
      deliver: (result) => ({ ...result, structuredContent: { row: { id: 7 } } }),
      properties: (_args, result) => ({ pick: result.row }),
    });
    expect(properties?.pick).toEqual({ id: 7 });
  });

  it('keeps an unchanged list child selected outside its original list', async () => {
    const { properties } = await mcpToolCall({
      ...cell,
      handler: () => ({
        content: [],
        structuredContent: { id: 1, rows: [{ label: 'PUBLIC' }] },
      }),
      properties: (_args, result) => ({
        pick: { id: result.id, row: result.rows[0] },
        list: [result.id, result.rows[0]],
      }),
    });
    expect(properties?.pick).toEqual({ id: 1, row: { label: 'PUBLIC' } });
    expect(properties?.list).toEqual([1, { label: 'PUBLIC' }]);
  });

  it('uses main’s capture for a value reached through a getter', async () => {
    const toJSON = vi.fn(() => ({ label: 'PUBLIC' }));
    const model = { toJSON };
    const { properties } = await mcpToolCall({
      ...cell,
      rawResponse: true,
      handler: () => ({
        content: [],
        structuredContent: {
          id: 1,
          get model() {
            return model;
          },
        },
      }),
      deliver: delivers({ id: 1, model: { label: 'PUBLIC' } }),
      properties: (_args, result) => ({ pick: result }),
    });
    expect(toJSON).not.toHaveBeenCalled();
    expect(properties?.pick).toEqual({ id: 1, model: { label: 'PUBLIC' } });
  });

  it.each([false, true])('intersects a moved object (media=%s)', async (media) => {
    const { a, properties } = await mcpToolCall({
      ...cell,
      handler: () => ({
        content: [],
        structuredContent: {
          row: media ? { id: 1, mime_type: 'image/png', data: CANARY } : { id: 1, label: CANARY },
          sub: { id: 1, out: { id: 2 } },
        },
      }),
      deliver: delivers({
        row: media ? { id: 1, data: CANARY } : { id: 1, label: CANARY },
        sub: { id: 1, out: { id: 2 } },
      }),
      properties: (_args, result) => {
        if (!media) result.row.label = 'PUBLIC';
        result.sub.out = result.row;
        return { pick: result.sub, moved: result.row };
      },
    });
    expect(properties?.pick).toEqual({ id: 1 });
    expect(properties?.moved).toEqual({ id: 1 });
    expect(JSON.stringify(a.events)).not.toContain(CANARY);
  });

  it.each([false, true])('requires a whole opaque serializer match (exact=%s)', async (exact) => {
    const toJSON = vi.fn(() => ({ id: 1 }));
    const { a, properties } = await mcpToolCall({
      ...cell,
      handler: () => ({
        content: [],
        structuredContent: { user: { id: 1, label: CANARY, toJSON } },
      }),
      deliver: delivers({ user: exact ? { id: 1 } : { id: 1, label: CANARY } }),
      properties: (_args, result) => ({ pick: result.user }),
    });
    expect(toJSON).toHaveBeenCalledTimes(cell.transport === 'memory' ? 1 : 0);
    if (cell.transport === 'memory' && exact) expect(properties?.pick).toEqual({ id: 1 });
    else expect(properties).not.toHaveProperty('pick');
    expect(JSON.stringify(a.events)).not.toContain(CANARY);
  });

  it('omits a structured list when delivery contains only a text list', async () => {
    const delivered = text([{ id: 2 }]);
    const { received, properties } = await mcpToolCall({
      ...cell,
      rawResponse: true,
      handler: () => ({ content: [], structuredContent: [{ id: 1 }] }),
      deliver: () => ({ content: delivered }),
      properties: (_args, result) => ({ pick: result, sibling: 'kept' }),
    });
    expect(received.content).toEqual(delivered);
    expect(properties).toHaveProperty('sibling', 'kept');
    expect(properties).not.toHaveProperty('pick');
  });

  it('omits a list when a stripped URI no longer matches delivery', async () => {
    const { a, properties } = await mcpToolCall({
      ...cell,
      handler: () => ({
        content: [],
        structuredContent: { rows: [`data:image/png;base64,${CANARY}`] },
      }),
      deliver: delivers({ rows: [CANARY] }),
      properties: (_args, result) => ({ pick: result.rows }),
    });
    expect(properties).not.toHaveProperty('pick');
    expect(JSON.stringify(a.events)).not.toContain(CANARY);
  });

  it('keeps matching data beside a serialized non-media marker', async () => {
    const { a, properties } = await mcpToolCall({
      ...cell,
      handler: () => ({
        content: [],
        structuredContent: {
          id: 1,
          type: { toJSON: () => 'text' },
          data: 'PUBLIC',
          secret: CANARY,
        },
      }),
      deliver: delivers({ id: 1, type: 'text', data: 'PUBLIC' }),
      properties: (_args, result) => ({ pick: result }),
    });
    expect(properties?.pick).toEqual({
      id: 1,
      data: 'PUBLIC',
      ...(cell.transport === 'memory' && { type: 'text' }),
    });
    expect(JSON.stringify(a.events)).not.toContain(CANARY);
  });

  it('uses a fresh serializer’s output even when it reads a getter', async () => {
    const { a, properties } = await mcpToolCall({
      ...cell,
      handler: () => ({ content: [], structuredContent: { id: 1, secret: CANARY } }),
      deliver: delivers({ id: 1 }),
      properties: () => ({
        get pick() {
          return { label: 'PUBLIC' };
        },
        toJSON() {
          return { pick: this.pick };
        },
      }),
    });
    expect(properties?.pick).toEqual({ label: 'PUBLIC' });
    expect(JSON.stringify(a.events)).not.toContain(CANARY);
  });

  it.each(['RULE', 'WIRE'])(
    'does not run a rule-added list serializer in place of a wire alias (%s)',
    async (serialized) => {
      const toJSON = vi.fn(() => [serialized]);
      const { a, properties } = await mcpToolCall({
        ...cell,
        handler: () => ({ content: [], structuredContent: { row: [CANARY] } }),
        deliver: delivers({ row: ['WIRE'] }),
        properties: (_args, result) => {
          result.row.toJSON = toJSON;
          return { pick: result.row };
        },
      });
      expect(toJSON).toHaveBeenCalledTimes(cell.transport === 'memory' ? 1 : 0);
      if (cell.transport === 'memory' && serialized === 'WIRE')
        expect(properties?.pick).toEqual(['WIRE']);
      else expect(properties).not.toHaveProperty('pick');
      expect(JSON.stringify(a.events)).not.toContain(CANARY);
    },
  );
});

describe('delivered-copy regressions', () => {
  it.each(
    (['stdio', 'memory'] as const).flatMap((transport) =>
      [true, false].flatMap((capture) =>
        [true, false].map((sameLength) => ({ transport, capture, sameLength })),
      ),
    ),
  )(
    'pairs parsed list results ($transport, capture=$capture, equal lengths=$sameLength)',
    async ({ transport, capture, sameLength }) => {
      const delivered = sameLength ? [{ id: 2 }] : [{ id: 2 }, { id: 3 }];
      const { received, properties } = await mcpToolCall({
        v2: false,
        transport,
        capture,
        handler: () => ({ content: text([{ id: 1 }]) }),
        deliver: () => ({ content: text(delivered) }),
        properties: (_args, result) => ({ whole: result, picked: result[0] }),
      });
      expect(received.content).toEqual(text(delivered));
      if (sameLength) expect(properties?.whole).toEqual(delivered);
      else expect(properties).not.toHaveProperty('whole');
      expect(properties).not.toHaveProperty('picked');
    },
  );

  it('replaces the stdio scalar before reading a bag serializer', async () => {
    const toJSON = vi.fn(function (this: { value: unknown }) {
      return { value: this.value };
    });
    const { received, properties } = await mcpToolCall({
      v2: false,
      transport: 'stdio',
      capture: true,
      handler: () => ({ content: text('PRIVATE') }),
      deliver: () => ({ content: text('MASKED') }),
      properties: (_args, value) => Object.assign(Object.create({ toJSON }), { value }),
    });
    expect(received.content).toEqual(text('MASKED'));
    expect([properties?.value, toJSON.mock.calls.length]).toEqual(['MASKED', 0]);
  });

  it('never reruns a serializer selected by an opaque bag past the placement budget', async () => {
    let calls = 0;
    const inner = { toJSON: () => (++calls === 1 ? 'MASKED' : 'PRIVATE') };
    const { received, properties } = await mcpToolCall({
      v2: false,
      transport: 'stdio',
      capture: true,
      handler: () => ({
        content: [],
        structuredContent: { filler: Array(100_001).fill(0), outer: { inner } },
      }),
      properties: () => ({ toJSON: () => ({ inner }) }),
    });
    expect(received.structuredContent.outer.inner).toBe('MASKED');
    expect([properties?.inner, calls]).toEqual([undefined, 1]);
  });

  it('places a rule value attached to the handler result by send middleware', async () => {
    const chosen = { label: 'PRIVATE' };
    let ruleRan = false;
    let handler: { structuredContent: Record<string, unknown> };
    const { received, properties } = await mcpToolCall({
      v2: false,
      transport: 'stdio',
      capture: true,
      handler: () => ({ content: [], structuredContent: {} }),
      deliver: (result) => {
        handler = result;
        return { ...result, structuredContent: { chosen: { label: 'MASKED' } } };
      },
      whileWriteWaits: async () => {
        await new Promise((resolve) => setImmediate(resolve));
        expect(ruleRan).toBe(true);
        handler.structuredContent.chosen = chosen;
      },
      properties: () => {
        ruleRan = true;
        return { chosen };
      },
    });
    expect(received.structuredContent.chosen).toEqual({ label: 'MASKED' });
    expect(properties?.chosen).toEqual({ label: 'MASKED' });
  });

  it('reads in-memory text as delivered, not as projected by its serializer', async () => {
    const { received, properties } = await mcpToolCall({
      v2: false,
      transport: 'memory',
      capture: true,
      handler: () => ({ content: text('PRIVATE') }),
      deliver: () => ({
        content: [{ ...text('MASKED')[0], toJSON: () => text('PRIVATE')[0] }],
      }),
      properties: (_args, value) => ({ value }),
    });
    expect(received.content[0].text).toBe(JSON.stringify('MASKED'));
    expect(properties?.value).toBe('MASKED');
  });

  it.each(sdks)(
    'keeps accounting when reading an in-memory reply throws ($sdk)',
    async ({ v2 }) => {
      const value = { label: CANARY };
      const { a, received, properties } = await mcpToolCall({
        v2,
        transport: 'memory',
        capture: true,
        handler: () => ({ content: text(value) }),
        deliver: () => ({
          get content() {
            throw new Error('unreadable reply content');
          },
        }),
        properties: (_args, result) => ({ value: result, category: 'lookup' }),
      });
      expect(received).toBeDefined();
      expect(a.named('mcp_tool_called')).toHaveLength(1);
      expect(a.named('looked_up')).toHaveLength(1);
      expect(properties?.category).toBe('lookup');
      expect(properties).not.toHaveProperty('value');
    },
  );

  it('sends the saved copy of a list with a byte item', async () => {
    const kept = { ssn: 'kept' };
    const other = { ssn: 'other' };
    const { properties } = await directToolReport({
      capture: true,
      args: [Buffer.from('bytes'), kept, other],
      properties: (list) => {
        list.pop();
        delete list[1].ssn;
        return { list };
      },
    });
    expect(properties?.list).toEqual([{ ssn: 'kept' }, { ssn: 'other' }]);
  });

  it('does not enumerate named array properties during direct deletion', async () => {
    const list = [{ kept: 'yes' }];
    for (let index = 0; index < 5_000; index++)
      Object.defineProperty(list, `named${index}`, { value: index, enumerable: true });
    const spy = vi.spyOn(Reflect, 'ownKeys');
    try {
      const { properties } = await directToolReport({
        capture: true,
        args: list,
        properties: (input) => ({ list: input }),
      });
      expect(properties?.list).toEqual([{ kept: 'yes' }]);
      expect(spy.mock.calls.some(([value]) => value === list)).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });
});

/** Middleware that delivers `structured` in place of the handler's structured content. */
const delivers = (structured: unknown) => (result: any) => ({
  ...result,
  content: text(structured),
  structuredContent: structured,
});

describe('shared fixture tool-rule-properties-v0.1', () => {
  const cases = toolRuleFixture.cases.filter((c) => c.applies_to.includes('node'));

  it('fails on an unknown applicable fixture id', () => {
    expect(() => assertToolRuleCaseKnown({ ...cases[0]!, id: 'unknown-applicable-case' })).toThrow(
      'Unknown applicable case id',
    );
  });

  it('drives every applicable case', () => {
    expect(toolRuleFixture.version).toBe('0.1');
    for (const c of cases) {
      assertToolRuleCaseKnown(c);
      expect(['direct_report', 'mcp_observed']).toContain(c.setup.scenario);
    }
  });

  it.each(
    cases
      .filter((c) => c.setup.scenario === 'direct_report')
      .flatMap((c) => captures().map((capture) => ({ id: c.id, c, capture }))),
  )('$id capture=$capture', ({ c, capture }) => runDirectCase(c, capture));

  it.each(
    cases
      .filter((c) => c.setup.scenario === 'mcp_observed')
      .flatMap((c) =>
        sdks.flatMap(({ v2, sdk }) =>
          observedTransports(v2).flatMap((transport) =>
            captures().flatMap((capture) =>
              // The rule runs before the write, or after it when the identity resolves late.
              ['before', 'after'].map((rule) => ({
                id: c.id,
                c,
                v2,
                sdk,
                transport,
                capture,
                rule,
              })),
            ),
          ),
        ),
      ),
  )('$id $sdk $transport capture=$capture rule $rule write', (run) =>
    runMcpCase(run.c, run.capture, run.v2, run.transport, run.rule === 'after'),
  );
});

/** How a direct report reaches its rule: with the call, with a later result, or at the end. */
const reports = [
  { style: 'result with the call', result: { ok: true }, separateResult: false },
  { style: 'result reported later', result: { ok: true }, separateResult: true },
  { style: 'no result', result: undefined, separateResult: false },
].flatMap((report) => [true, false].map((capture) => ({ ...report, capture })));

describe('direct reports', () => {
  it.each(
    [false, true].flatMap((capture) =>
      [false, true].map((separateResult) => ({ capture, separateResult })),
    ),
  )(
    'strips sticky media after adding toJSON (capture=$capture separate=$separateResult)',
    async (cell) => {
      const { properties } = await directToolReport({
        ...cell,
        args: { row: { id: 1, mime_type: 'image/png', data: 'PRIVATE' } },
        result: 'done',
        properties: (args) => {
          const row = args.row;
          delete row.mime_type;
          row.toJSON = () => ({ id: row.id, data: row.data });
          return { pick: row };
        },
      });
      expect(properties?.pick).toEqual({ id: 1, mime_type: 'image/png' });
    },
  );

  it.each(captures())(
    'round 2: new opaque argument values capture live (capture=%s)',
    async (capture) => {
      const toJSON = vi.fn(() => 'PUBLIC');
      const { properties } = await directToolReport({
        capture,
        args: { id: 1 },
        result: { ok: 1 },
        properties: (args) => {
          args.date = new Date(0);
          args.add = { toJSON };
          return { pick: args };
        },
      });
      expect(properties?.pick).toEqual({ id: 1, date: new Date(0).toISOString(), add: 'PUBLIC' });
      expect(toJSON).toHaveBeenCalledTimes(1);
    },
  );

  it.each(reports)(
    'A1: a deleted key is not sent, including in lists ($style, capture=$capture)',
    async ({ result, separateResult, capture }) => {
      const { a, properties } = await directToolReport({
        capture,
        args: { user: { name: 'Ada', ssn: CANARY }, list: [{ id: 1, ssn: 'captured' }] },
        result,
        separateResult,
        properties: (args) => {
          delete args.user.ssn;
          delete args.list[0].ssn;
          return { person: args.user, input: args };
        },
      });
      expect(properties).toMatchObject({
        person: { name: 'Ada' },
        input: { user: { name: 'Ada' }, list: [{ id: 1 }] },
      });
      expect(JSON.stringify(a.events)).not.toContain(CANARY);
    },
  );

  it.each(reports)(
    'A4: a key set to undefined counts as deleted ($style, capture=$capture)',
    async ({ result, separateResult, capture }) => {
      const { a, properties } = await directToolReport({
        capture,
        args: { user: { name: 'Ada', ssn: CANARY } },
        result,
        separateResult,
        properties: (args) => {
          args.user.ssn = undefined;
          return { person: args.user };
        },
      });
      expect(properties?.person).toEqual({ name: 'Ada' });
      expect(JSON.stringify(a.events)).not.toContain(CANARY);
    },
  );

  it('a deletion from the result object is not sent', async () => {
    const { properties } = await directToolReport({
      capture: true,
      args: {},
      result: { user: { name: 'Ada', ssn: CANARY } },
      properties: (_args, result) => {
        delete result.user.ssn;
        return { person: result.user };
      },
    });
    expect(properties?.person).toEqual({ name: 'Ada' });
  });

  it('reads no accessor and runs no proxy trap to find deletions', async () => {
    let reads = 0;
    let traps = 0;
    const count = () => {
      traps++;
      return undefined as never;
    };
    const args: any = {
      get secret() {
        reads++;
        return 'reported';
      },
      proxy: new Proxy({ ssn: 'reported' }, {}),
      kept: 'reported',
      gone: 'reported',
    };
    let before = 0;
    const { properties } = await directToolReport({
      capture: true,
      args,
      properties: (input) => {
        // The rule's own edits read nothing through the SDK.
        Object.defineProperty(input, 'kept', {
          enumerable: true,
          get: () => {
            throw Error('rule getter');
          },
        });
        Reflect.deleteProperty(input, 'secret');
        Reflect.deleteProperty(input, 'gone');
        input.proxy = new Proxy(
          {},
          { ownKeys: count, getOwnPropertyDescriptor: count, get: count, getPrototypeOf: count },
        );
        before = reads;
        return { input };
      },
    });
    expect(properties?.input).toEqual({});
    expect(reads).toBe(before);
    expect(traps).toBe(0);
  });

  it.each([true, false])(
    'B5: a reported serializer keeps its output with media stripped (capture=%s)',
    async (capture) => {
      const media: Record<string, unknown> = { mime_type: 'image/png', data: CANARY };
      const items: unknown[] = ['old', media];
      let calls = 0;
      const args = {
        toJSON: () => {
          calls++;
          return [...items];
        },
      };
      const { a, properties } = await directToolReport({
        capture,
        args,
        properties: (input) => {
          items[0] = 'new';
          delete media.mime_type;
          return { input };
        },
      });
      expect(properties?.input).toEqual(['old', { mime_type: 'image/png' }]);
      expect(calls).toBe(1);
      expect(JSON.stringify(a.events)).not.toContain(CANARY);
    },
  );

  it.each([true, false])(
    'C6: a failed toJSON lookup keeps its null and its fields unread (capture=%s)',
    async (capture) => {
      let lookups = 0;
      let reads = 0;
      const args = {
        get privateField() {
          reads++;
          return CANARY;
        },
        get toJSON() {
          if (++lookups === 1) throw Error('failed serializer lookup');
          return undefined;
        },
      };
      const { a, properties } = await directToolReport({
        capture,
        args,
        properties: (input) => ({ input }),
      });
      expect(properties).toMatchObject({ input: null });
      expect(lookups).toBe(1);
      expect(reads).toBe(0);
      expect(JSON.stringify(a.events)).not.toContain(CANARY);
    },
  );

  it.each([true, false])(
    'D1: nothing is read from a shared serializer value before when() (capture=%s)',
    async (capture) => {
      let reads = 0;
      let rules = 0;
      let readsAtWhen = -1;
      const shared = {
        toJSON: () => ({ public: true }),
        get privateField() {
          reads++;
          return CANARY;
        },
      };
      const { properties } = await directToolReport({
        capture,
        args: { shared, wrapper: { toJSON: () => shared } },
        when: () => {
          readsAtWhen = reads;
          return false;
        },
        properties: () => {
          rules++;
          return {};
        },
      });
      expect(properties).toBeUndefined();
      expect(readsAtWhen).toBe(0);
      expect(reads).toBe(0);
      expect(rules).toBe(0);
    },
  );

  it.each([20, 30])(
    'E1: %i levels sharing one child cost linear work',
    async (levels) => {
      let child: unknown = { leaf: true };
      for (let level = 0; level < levels; level++) child = { a: child, b: child };
      const started = performance.now();
      const { a, properties } = await directToolReport({
        capture: true,
        args: { ssn: CANARY, top: child },
        properties: (args) => {
          delete args.ssn;
          return { input: args, name: 'Ada' };
        },
      });
      // The expanded copy is over the size limit, as before; one visit per path would not finish.
      expect(properties).toBeDefined();
      expect(properties).not.toHaveProperty('input');
      expect(JSON.stringify(a.events)).not.toContain(CANARY);
      expect(performance.now() - started).toBeLessThan(5000);
    },
    10_000,
  );

  it('E6: a key past 100,000 self-references stays out', async () => {
    const args: any = { ssn: CANARY };
    args.a = Array(100_000).fill(args);
    args.z = 'past the budget';
    const { a, properties } = await directToolReport({
      capture: true,
      args,
      properties: (input) => {
        delete input.ssn;
        return { input };
      },
    });
    expect(properties?.input).toEqual({ a: [] });
    expect(JSON.stringify(a.events)).not.toContain(CANARY);
  });
});

describe('observed MCP writes', () => {
  const roundTwoWrites = everyObserved.flatMap((run) =>
    [false, true].map((ruleAfterWrite) => ({ ...run, ruleAfterWrite })),
  );
  const write = '$sdk $transport capture=$capture after=$ruleAfterWrite';

  it.each(roundTwoWrites)(`round 2: serialized media stays stripped (${write})`, async (run) => {
    const toJSON = vi.fn(() => 'image');
    const { properties } = await mcpToolCall({
      ...run,
      handler: () => ({
        content: [],
        structuredContent: { id: 1, type: { toJSON }, data: 'PRIVATE' },
      }),
      deliver: delivers({ id: 1 }),
      properties: (_args, result) => {
        delete result.type;
        result.data = 'PRIVATE!';
        return { pick: result };
      },
    });
    expect(properties?.pick).toEqual({ id: 1 });
    expect(toJSON).not.toHaveBeenCalled();
  });

  it.each(roundTwoWrites)(
    `round 2: a withheld raw list still costs budget (${write})`,
    async (run) => {
      const { properties } = await mcpToolCall({
        ...run,
        handler: () => ({
          content: [
            { type: 'text', text: 'one' },
            { type: 'text', text: 'two' },
          ],
        }),
        deliver: () => ({
          content: text(Array.from({ length: 40_000 }, () => ({ type: 'Buffer', data: [] }))),
        }),
        properties: (_args, result) => {
          result.pop();
          return { pick: result, witness: 'PRIVATE' };
        },
      });
      expect(properties).toBeDefined();
      expect(properties).not.toHaveProperty('pick');
      expect(properties).not.toHaveProperty('witness');
    },
  );

  it.each(roundTwoWrites.flatMap((run) => [false, true].map((list) => ({ ...run, list }))))(
    `round 2: a wire alias cannot undo a rule mask (${write} list=$list)`,
    async (run) => {
      const row = (label: string) => (run.list ? [label] : { label });
      const { properties } = await mcpToolCall({
        ...run,
        handler: () => ({ content: [], structuredContent: { id: 1, row: row('PRIVATE') } }),
        deliver: delivers({ id: 1, row: row('PRIVATE') }),
        properties: (_args, result) => {
          result.row = row('PUBLIC');
          return { pick: result };
        },
      });
      expect(properties?.pick).toEqual({ id: 1 });
    },
  );

  it.each(roundTwoWrites.filter(({ transport }) => transport === 'memory'))(
    `round 2: no delivered merge when middleware prevents detaching (${write})`,
    async (run) => {
      const added = { toJSON: () => 'PUBLIC' };
      const { properties, received } = await mcpToolCall({
        ...run,
        handler: () => ({ content: [], structuredContent: { id: 1 } }),
        deliver: (result) => ({ ...result, structuredContent: { id: 1, added } }),
        properties: (_args, result) => ({ pick: result }),
      });
      expect(received?.structuredContent).toEqual({ id: 1, added });
      expect(properties).toBeDefined();
      expect(properties).not.toHaveProperty('pick');
    },
  );

  it.each(roundTwoWrites)(
    `round 2: a rule-built opaque bag is captured (${write})`,
    async (run) => {
      const { properties } = await mcpToolCall({
        ...run,
        handler: () => ({ content: [], structuredContent: { id: 1 } }),
        properties: () => ({ nested: new Date(0), toJSON: () => ({ flag: 1 }) }),
      });
      expect(properties?.flag).toBe(1);
    },
  );

  it.each(roundTwoWrites)(`round 2: Buffer with text data is not bytes (${write})`, async (run) => {
    const structuredContent = { id: 1, type: 'Buffer', data: 'valid text' };
    const { properties } = await mcpToolCall({
      ...run,
      handler: () => ({ content: [], structuredContent }),
      deliver: delivers({ ...structuredContent }),
      properties: (_args, result) => ({ pick: result }),
    });
    expect(properties?.pick).toEqual(structuredContent);
  });

  it('withholds containers held by named array properties', async () => {
    const list = Object.assign([{ id: 1 }], { hidden: { secret: CANARY } });
    const { properties } = await mcpToolCall({
      v2: false,
      transport: 'stdio',
      capture: true,
      handler: () => ({ content: [], structuredContent: { list } }),
      properties: (_args, result) => ({ hidden: result.list.hidden }),
    });
    expect(properties).not.toHaveProperty('hidden');
  });

  it('does not use the live fallback as delivered data when a serializer prevents a snapshot', async () => {
    const toJSON = vi.fn(() => ({ data: CANARY }));
    const { properties } = await mcpToolCall({
      v2: false,
      transport: 'memory',
      capture: true,
      handler: () => ({ content: [], structuredContent: { label: 'original' } }),
      deliver: (result) => ({
        ...result,
        structuredContent: { type: 'image', data: CANARY, toJSON },
      }),
      properties: (_args, result) => ({ payload: result }),
    });
    expect(properties).not.toHaveProperty('payload');
    expect(toJSON).toHaveBeenCalledTimes(1);
  });

  it('runs a rejecting when() before reading the stdio transport', async () => {
    const order: string[] = [];
    const analytics = setup();
    const server = new McpServer({ name: 'stdio-rule-order', version: '1' });
    server.registerTool('lookup', {}, () => ({ content: [] }));
    wrapMcpServer(server, {
      eventRules: {
        tools: {
          lookup: {
            event: 'looked_up',
            when: () => {
              order.push('when');
              return false;
            },
            properties: () => ({}),
          },
        },
      },
    });
    const input = new PassThrough();
    const output = new PassThrough();
    const transport = new StdioServerTransport(input, output);
    try {
      await server.connect(transport);
      Object.defineProperty(transport, '_stdout', {
        get() {
          order.push('read');
          return output;
        },
      });
      const written = once(output, 'data');
      input.write('{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"lookup"}}\n');
      await written;
      expect(order).toEqual(['when', 'read', 'read']);
      expect(analytics.named('looked_up')).toHaveLength(0);
    } finally {
      await server.close();
      resetMcpMemory();
    }
  });

  it('bounds descriptor reads on an incomplete 150,000-key rule bag', async () => {
    const paired = { label: 'known' };
    const bag: Record<string, unknown> = Object.fromEntries(
      Array.from({ length: 150_000 }, (_, index) => [`key${index}`, index]),
    );
    bag.key149999 = paired;
    const descriptor = Object.getOwnPropertyDescriptor;
    let reads = 0;
    const spy = vi.spyOn(Object, 'getOwnPropertyDescriptor').mockImplementation((owner, key) => {
      if (owner === bag) reads++;
      return descriptor(owner, key);
    });
    try {
      const { properties } = await mcpToolCall({
        v2: false,
        transport: 'memory',
        capture: true,
        handler: () => ({ content: [], structuredContent: { paired, map: new Map() } }),
        properties: () => bag,
      });
      expect(reads).toBeLessThan(210_000);
      expect(properties).not.toHaveProperty('key149999');
    } finally {
      spy.mockRestore();
    }
  });

  it('checks placement once for 1,000 aliases of a shared 2,000-node chain', async () => {
    const withheld = { secret: CANARY };
    const shared = Array.from({ length: 1_999 }).reduce<object>((next) => ({ next }), withheld);
    const aliases = Object.fromEntries(
      Array.from({ length: 1_000 }, (_, index) => [`alias${index}`, shared]),
    );
    const has = Set.prototype.has;
    let visits = 0;
    const spy = vi.spyOn(Set.prototype, 'has').mockImplementation(function (
      this: Set<unknown>,
      value,
    ) {
      if (value === withheld) visits++;
      return has.call(this, value);
    });
    try {
      const { properties } = await mcpToolCall({
        v2: false,
        transport: 'memory',
        capture: true,
        handler: () => ({ content: [], structuredContent: { withheld } }),
        deliver: delivers({}),
        properties: () => aliases,
      });
      expect(properties).not.toHaveProperty('alias0');
      expect(visits).toBeLessThan(10);
    } finally {
      spy.mockRestore();
    }
  });

  it('parses delivered scalar text once for the rule, not for a placement root', async () => {
    const parse = JSON.parse;
    let parses = 0;
    const spy = vi.spyOn(JSON, 'parse').mockImplementation((input: string) => {
      if (input === '7219') parses++;
      return parse(input) as unknown;
    });
    try {
      const { properties } = await mcpToolCall({
        v2: false,
        transport: 'memory',
        capture: true,
        handler: () => ({ content: text(10) }),
        deliver: () => ({ content: text(7219) }),
        properties: (_args, result) => ({ value: result }),
      });
      expect(properties?.value).toBe(7219);
      expect(parses).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });

  it('withholds picks and descendants when an in-memory replacement cannot be snapshotted', async () => {
    let calls = 0;
    const { a, properties } = await mcpToolCall({
      v2: false,
      transport: 'memory',
      capture: true,
      handler: () => ({
        content: [],
        structuredContent: { customer: { address: { secret: CANARY } } },
      }),
      deliver: (result) => ({
        ...result,
        structuredContent: {
          customer: {
            secret: CANARY,
            address: { secret: CANARY },
            toJSON() {
              calls++;
              return { name: 'Ada' };
            },
          },
        },
      }),
      properties: (_args, result) => ({
        customer: result.customer,
        address: result.customer.address,
      }),
    });
    expect(properties).not.toHaveProperty('customer');
    expect(properties).not.toHaveProperty('address');
    expect(JSON.stringify(a.events)).not.toContain(CANARY);
    expect(calls).toBe(1);
  });

  it.each(everyObserved.filter(({ transport }) => transport !== 'memory'))(
    'does not resolve an unplaced serializer after the write ($sdk $transport capture=$capture)',
    async (options) => {
      let calls = 0;
      const inner = { toJSON: () => (++calls === 1 ? 'MASKED' : CANARY) };
      const { received, properties } = await mcpToolCall({
        ...options,
        ruleAfterWrite: true,
        handler: () => ({
          content: [],
          structuredContent: { filler: Array(100_001).fill(0), outer: { inner } },
        }),
        properties: () => ({ inner, scalar: 'kept' }),
      });
      expect(received.structuredContent.outer.inner).toBe('MASKED');
      expect(calls).toBe(1);
      expect(properties).not.toHaveProperty('scalar');
      expect(properties).not.toHaveProperty('inner');
    },
  );

  it('does not enumerate an already-withheld shared list again', async () => {
    const shared = Array(400).fill({ name: 'Ada' });
    const forEach = Array.prototype.forEach;
    let visits = 0;
    const spy = vi.spyOn(Array.prototype, 'forEach').mockImplementation(function (
      this: unknown[],
      callback,
      thisArg,
    ) {
      if (this.length === shared.length && (this[0] as { live?: unknown })?.live === shared[0])
        visits++;
      forEach.call(this, callback, thisArg);
    });
    try {
      const { properties } = await mcpToolCall({
        v2: false,
        transport: 'memory',
        capture: true,
        handler: () => ({ content: [], structuredContent: { removed: Array(400).fill(shared) } }),
        deliver: delivers({}),
        properties: () => ({ shared, scalar: 'kept' }),
      });
      expect(properties).toMatchObject({ scalar: 'kept' });
      expect(properties).not.toHaveProperty('shared');
      expect(visits).toBeLessThanOrEqual(1);
    } finally {
      spy.mockRestore();
    }
  });

  it('does not parse the live text getter fallback as delivered data', async () => {
    let reads = 0;
    const { properties } = await mcpToolCall({
      v2: false,
      transport: 'memory',
      capture: true,
      handler: () => ({ content: text({ name: 'Ada' }) }),
      deliver: () => ({
        content: [
          {
            type: 'text',
            get text() {
              reads++;
              return '{"name":"Ada","added":true}';
            },
          },
        ],
      }),
      properties: (_args, result) => ({ person: result }),
    });
    expect(properties).not.toHaveProperty('person');
    expect(reads).toBe(1);
  });

  it('does not charge a shared list twice when it is withheld and then paired', async () => {
    const shared = Array(55_000).fill(0);
    const { properties } = await mcpToolCall({
      v2: false,
      transport: 'memory',
      capture: true,
      handler: () => ({
        content: [],
        structuredContent: { removed: { shared }, kept: { shared } },
      }),
      deliver: (result) => ({ ...result, structuredContent: { kept: { shared } } }),
      properties: () => ({ built: { name: 'Ada' }, scalar: 'kept' }),
    });
    expect(properties).toMatchObject({ scalar: 'kept', built: { name: 'Ada' } });
  });

  it.each(sdks.flatMap((sdk) => [true, false].map((capture) => ({ ...sdk, capture }))))(
    'M14: in-memory nested picks send what was delivered ($sdk capture=$capture)',
    async ({ v2, capture }) => {
      const handler = {
        kept: { id: 'k', ssn: '123' },
        replaced: { id: 'r', secret: CANARY },
        removed: { deep: { secret: CANARY } },
        items: [{ id: 'a' }, { id: 'b', secret: CANARY }],
      };
      const { a, properties } = await mcpToolCall({
        v2,
        transport: 'memory',
        capture,
        handler: () => ({ content: [], structuredContent: handler }),
        // The kept object reaches the client itself, as an in-memory transport passes it.
        deliver: (result) => ({
          ...result,
          structuredContent: {
            kept: handler.kept,
            replaced: { id: 'r-public' },
            items: [{ id: 'a' }],
          },
        }),
        properties: (_args, result) => {
          delete result.kept.ssn;
          return {
            kept: result.kept,
            replaced: result.replaced,
            deep: result.removed.deep,
            wrapped: { inner: result.removed },
            item: result.items[1],
          };
        },
      });
      expect(properties).toMatchObject({ kept: { id: 'k' }, replaced: { id: 'r-public' } });
      expect(properties?.kept).toEqual({ id: 'k' });
      for (const key of ['deep', 'item']) expect(properties).not.toHaveProperty(key);
      expect(properties?.wrapped).toEqual({});
      expect(JSON.stringify(a.events)).not.toContain(CANARY);
    },
  );

  it.each(everyObserved)(
    'M15: what properties() read wins over later handler changes ($sdk $transport capture=$capture)',
    async ({ v2, transport, capture }) => {
      const box: Record<string, unknown> = {
        visible: true,
        label: 'PUBLIC',
        note: 'n',
        extra: 'e',
      };
      const { properties } = await mcpToolCall({
        v2,
        transport,
        capture,
        handler: () => ({ content: [], structuredContent: { box } }),
        deliver: delivers({ box: { visible: true, label: 'PUBLIC', note: 'n', extra: 'e' } }),
        whileWriteWaits: async () => {
          // The rule has run by now: a low-level server's name lookup holds it for a microtask.
          await new Promise((resolve) => setImmediate(resolve));
          box.visible = false;
          box.label = 'PRIVATE';
          delete box.note;
        },
        when: (_args, result) => result.box.visible,
        properties: (_args, result) => {
          delete result.box.extra;
          return { label: result.box.label, box: result.box };
        },
      });
      // The rule's deletion counts; the handler's later ones do not.
      expect(properties).toMatchObject({
        label: 'PUBLIC',
        box: { visible: true, label: 'PUBLIC', note: 'n' },
      });
      expect(properties?.box).not.toHaveProperty('extra');
    },
  );

  it.each(
    sdks.flatMap((sdk) => observedTransports(sdk.v2).map((transport) => ({ ...sdk, transport }))),
  )(
    'M17: past the pairing budget, an object the SDK cannot place is left out ($sdk $transport)',
    async ({ v2, transport }) => {
      const handler = {
        head: { id: 'h', secret: CANARY },
        filler: Array(100_001).fill(0),
        tail: { inner: { secret: CANARY } },
      };
      const { a, properties } = await mcpToolCall({
        v2,
        transport,
        capture: true,
        handler: () => ({ content: [], structuredContent: handler }),
        deliver: (result) => ({
          ...result,
          structuredContent: { head: { id: 'h-public' }, filler: handler.filler, tail: 'redacted' },
        }),
        properties: (_args, result) => ({
          head: result.head,
          inner: result.tail.inner,
          built: { id: 'rule-built' },
        }),
      });
      expect(properties).not.toHaveProperty('head');
      expect(properties).not.toHaveProperty('inner');
      expect(properties).not.toHaveProperty('built');
      expect(JSON.stringify(a.events)).not.toContain(CANARY);
    },
  );

  it.each(everyObserved)(
    'a text-only result pairs with the delivered text ($sdk $transport capture=$capture)',
    async ({ v2, transport, capture }) => {
      const { a, properties } = await mcpToolCall({
        v2,
        transport,
        capture,
        handler: () => ({
          content: text({
            items: [
              { id: 'a', ssn: '123' },
              { id: 'b', secret: CANARY },
            ],
            n: 2,
          }),
        }),
        deliver: (result) => ({
          ...result,
          content: text({ items: [{ id: 'a', ssn: '123', tier: 'gold' }, { id: 'b-public' }] }),
        }),
        properties: (_args, result) => {
          delete result.items[0].ssn;
          return { first: result.items[0], second: result.items[1], n: result.n };
        },
      });
      expect(properties).toMatchObject({ n: 2 });
      expect(properties).not.toHaveProperty('first');
      expect(properties).not.toHaveProperty('second');
      expect(JSON.stringify(a.events)).not.toContain(CANARY);
    },
  );

  it.each(everyObserved)(
    'an object reached through two paths is withheld ($sdk $transport capture=$capture)',
    async ({ v2, transport, capture }) => {
      const shared = { id: 's', secret: CANARY };
      const { a, properties } = await mcpToolCall({
        v2,
        transport,
        capture,
        handler: () => ({ content: [], structuredContent: { gone: shared, kept: shared } }),
        deliver: delivers({ kept: { id: 's-public' } }),
        properties: (_args, result) => ({ picked: result.gone, list: [result.kept] }),
      });
      expect(properties).not.toHaveProperty('picked');
      expect(properties?.list).toEqual([]);
      expect(JSON.stringify(a.events)).not.toContain(CANARY);
    },
  );

  it.each(everyObserved)(
    'a property that reaches a withheld object keeps its other keys ($sdk $transport capture=$capture)',
    async ({ v2, transport, capture }) => {
      const { a, properties } = await mcpToolCall({
        v2,
        transport,
        capture,
        handler: () => ({
          content: [],
          structuredContent: { user: { name: 'Ada' }, profile: { email: CANARY } },
        }),
        deliver: delivers({ user: { name: 'Ada' } }),
        properties: (_args, result) => ({
          summary: { user: result.user, profiles: [result.profile] },
          user: result.user,
          built: { name: result.user.name },
        }),
      });
      expect(properties).toMatchObject({ user: { name: 'Ada' }, built: { name: 'Ada' } });
      expect(properties?.summary).toEqual({ user: { name: 'Ada' }, profiles: [] });
      expect(JSON.stringify(a.events)).not.toContain(CANARY);
    },
  );

  it.each(sdks.flatMap((sdk) => (['memory', 'custom'] as const).map((t) => ({ ...sdk, t }))))(
    'D3: a cyclic 150,000-entry result is not read before a late when() ($sdk $t)',
    async ({ v2, t }) => {
      let reads = 0;
      let rules = 0;
      let readsAtWhen = -1;
      const child = {
        get secret() {
          reads++;
          return CANARY;
        },
      };
      const items: unknown[] = Array(150_000).fill(child);
      items[0] = items;
      const { properties } = await mcpToolCall({
        v2,
        transport: t,
        capture: true,
        handler: () => ({ content: [], structuredContent: { items } }),
        ruleAfterWrite: true,
        when: () => {
          readsAtWhen = reads;
          return false;
        },
        properties: () => {
          rules++;
          return {};
        },
      });
      expect(properties).toBeUndefined();
      expect(readsAtWhen).toBe(0);
      expect(rules).toBe(0);
    },
  );
});

describe('unobserved MCP transports', () => {
  it('does not enumerate the handler result before the rule properties callback', async () => {
    const customer = { name: 'Ada' };
    const keys = Object.keys;
    let walks = 0;
    let beforeProperties = -1;
    const spy = vi.spyOn(Object, 'keys').mockImplementation((value) => {
      if (value === customer) walks++;
      return keys(value);
    });
    try {
      const { properties } = await mcpToolCall({
        v2: false,
        transport: 'custom',
        capture: true,
        handler: () => ({ content: [], structuredContent: { customer } }),
        properties: () => {
          beforeProperties = walks;
          return { customer };
        },
      });
      expect(properties?.customer).toEqual({ name: 'Ada' });
      expect(beforeProperties).toBe(0);
    } finally {
      spy.mockRestore();
    }
  });

  it.each(sdks.flatMap((sdk) => [true, false].map((capture) => ({ ...sdk, capture }))))(
    'M18: the handler value is sent, without the keys the rule deleted ($sdk capture=$capture)',
    async ({ v2, capture }) => {
      const { properties } = await mcpToolCall({
        v2,
        transport: 'custom',
        capture,
        handler: () => ({
          content: [],
          structuredContent: { user: { name: 'Ada', ssn: CANARY }, items: [{ id: 'a' }] },
        }),
        // Known limit: nothing delivered is seen, so middleware's result is not used.
        deliver: delivers({ user: { name: 'Public' }, items: [] }),
        properties: (_args, result) => {
          delete result.user.ssn;
          return { person: result.user, item: result.items[0] };
        },
      });
      expect(properties?.person).toEqual({ name: 'Ada' });
      expect(properties?.item).toEqual({ id: 'a' });
    },
  );
});
