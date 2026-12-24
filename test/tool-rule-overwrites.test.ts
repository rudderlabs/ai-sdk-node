import { readFileSync } from 'node:fs';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { expect, it, vi } from 'vitest';
import { aiInteraction } from '../src/index.ts';
import { setup } from './helpers.ts';
import {
  CANARY,
  directToolReport,
  mcpToolCall,
  observedTransports,
} from './tool-rule-properties-driver.ts';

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
const observedWithSpans = observed.flatMap((options) =>
  [false, true].map((spans) => ({ ...options, spans })),
);
const text = (value: unknown) => [{ type: 'text', text: JSON.stringify(value) }];

it.each(
  versions.flatMap((v2) =>
    transports.flatMap((transport) =>
      captures.flatMap((capture) =>
        [false, true].flatMap((spans) =>
          ['proxy', 'subclass', 'toJSON'].flatMap((shape) =>
            [false, true].map((envelope) => ({ v2, transport, capture, spans, shape, envelope })),
          ),
        ),
      ),
    ),
  ),
)('uses verified MCP delivery for non-plain selected arrays %j', async (options) => {
  const block = (value: string) => ({ type: 'text', text: value });
  const blocks = [block('PRIVATE'), block('PUBLIC')];
  const delivered = [block('PUBLIC'), block('PUBLIC')];
  const toJSON = vi.fn(() => blocks);
  const content =
    options.shape === 'proxy'
      ? new Proxy(blocks, {})
      : options.shape === 'subclass'
        ? new (class extends Array<ReturnType<typeof block>> {})(...blocks)
        : Object.assign([...blocks], { toJSON });
  const { properties } = await mcpToolCall({
    ...options,
    rawResponse: true,
    handler: () => ({ content }),
    deliver: () => ({ content: delivered }),
    properties: (_args, rows) =>
      options.envelope
        ? {
            box: {
              rows,
              toJSON() {
                return { rows: this.rows };
              },
            },
          }
        : { rows },
  });
  expect(properties).toMatchObject(
    options.envelope ? { box: { rows: delivered } } : { rows: delivered },
  );
  expect(toJSON).not.toHaveBeenCalled();
});

it.each(
  captures.flatMap((capture) =>
    [false, true].flatMap((spans) => [false, true].map((nested) => ({ capture, spans, nested }))),
  ),
)('uses the later report when a tool serializer recovers %j', async (options) => {
  const toJSON = vi
    .fn()
    .mockImplementationOnce(() => {
      throw new Error('unavailable');
    })
    .mockReturnValue({ ok: true });
  const row = { label: CANARY, toJSON };
  const { a, properties } = await directToolReport({
    ...options,
    separateResult: true,
    args: { row },
    result: { row },
    properties: (_args, result) => ({ picked: options.nested ? { row: result.row } : result.row }),
  });
  expect(toJSON).toHaveBeenCalledTimes(2);
  expect(properties).toMatchObject({
    picked: options.nested ? { row: { ok: true } } : { ok: true },
    result_size_bytes: 19,
  });
  expect(JSON.stringify(a.events)).not.toContain(CANARY);
});

it.each([false, true])(
  'releases stripped strings after settled tool rules (when=%s)',
  async (allowed) => {
    setFlagsFromString('--expose_gc');
    const gc = runInNewContext('gc') as () => void;
    const heap = async () => {
      await new Promise((resolve) => setImmediate(resolve));
      gc();
      gc();
      return process.memoryUsage().heapUsed;
    };
    const analytics = setup({
      captureContent: false,
      eventRules: {
        tools: {
          lookup: {
            event: 'looked_up',
            when: () => allowed,
            properties: () => ({ label: 'PUBLIC' }),
          },
        },
      },
    });
    const before = await heap();
    const settled = await aiInteraction({ userId: 'u' }, (interaction) => {
      for (let index = 0; index < 8; index++) {
        const prefix = `${CANARY}${index}`;
        const data = Buffer.alloc(4 * 1024 * 1024 - prefix.length, 'x').toString() + prefix;
        interaction.recordToolCall(1, [
          { id: String(index), name: 'lookup', args: { type: 'image', data }, result: {} },
        ]);
      }
      return interaction;
    });
    expect((await heap()) - before).toBeLessThan(8 * 1024 * 1024);
    expect(settled.ended).toBe(true);
    expect(analytics.named('looked_up')).toHaveLength(allowed ? 8 : 0);
  },
);

it.each(captures)(
  'keeps data URIs restricted when the app removes their prefixes before the result (capture=%s)',
  async (capture) => {
    const args = {
      photo: `data:image/png;base64,${CANARY}`,
      parts: [Buffer.from('PRIVATE'), `data:audio/wav;base64,${CANARY}`, 'PUBLIC'],
      label: 'PUBLIC',
    };
    const { properties } = await directToolReport({
      capture,
      separateResult: true,
      args,
      result: { status: 'PUBLIC' },
      beforeResult: () => {
        args.photo = CANARY;
        args.parts[1] = CANARY;
      },
      properties: (input) => ({ picked: input, copied: { ...input }, extracted: input.photo }),
    });
    expect(properties?.picked).toEqual({
      photo: 'data:image/png',
      parts: ['data:audio/wav', 'PUBLIC'],
      label: 'PUBLIC',
    });
    expect(properties?.copied).toEqual({ parts: ['data:audio/wav', 'PUBLIC'], label: 'PUBLIC' });
    expect(properties).not.toHaveProperty('extracted');
  },
);

it.each(
  captures.flatMap((capture) => [false, true].map((fromResult) => ({ capture, fromResult }))),
)('does not send moved or reshaped snapshot payloads %j', async ({ capture, fromResult }) => {
  const input = {
    photo: { type: 'image', data: CANARY, label: 'PUBLIC' },
    bytes: { type: 'Buffer', data: [...Buffer.from(CANARY)] },
    native: Uint8Array.from(Buffer.from(CANARY)),
    blob: new Blob([CANARY]),
  };
  const { properties } = await directToolReport({
    capture,
    args: fromResult ? {} : input,
    result: fromResult ? input : {},
    properties: (args, result) => {
      const picked = fromResult ? result : args;
      const photo = picked.photo.data;
      const bytes = picked.bytes.data;
      picked.photo.sibling = photo;
      delete picked.photo.data;
      delete picked.photo.type;
      delete picked.bytes.type;
      picked.native = CANARY;
      picked.blob = CANARY;
      return { picked, moved: { photo, bytes, label: 'PUBLIC' } };
    },
  });
  expect(properties?.picked).toEqual({ photo: { label: 'PUBLIC' }, blob: {} });
  expect(properties?.moved).toEqual({ label: 'PUBLIC' });
});

it.each(
  captures.flatMap((capture) =>
    [false, true].flatMap((spans) =>
      ['args', 'result', 'late-args'].flatMap((route) =>
        ['native', 'media', 'buffer'].map((shape) => ({ capture, spans, route, shape })),
      ),
    ),
  ),
)('withholds cloned, appended and sliced snapshot bytes %j', async (options) => {
  const binary = Buffer.from(CANARY);
  const data = options.shape === 'native' ? binary : Array.from(binary);
  const type = options.shape === 'buffer' ? 'Buffer' : 'image';
  const input = {
    media: { type, data },
    label: 'PUBLIC',
    publicList: [1, 2, 3],
  };
  const copy = () => {
    Object.assign(input, {
      cloned: structuredClone(Array.from(data)),
      appended: [...data, 0, 'PUBLIC'],
      sliced: [...Uint8Array.from(data).subarray(1, -1)],
      nativeCopy: Buffer.from(data),
      wrapped: { payload: [[[...data]]] },
    });
  };
  const { properties } = await directToolReport({
    ...options,
    args: options.route === 'result' ? {} : input,
    result: options.route === 'result' ? input : {},
    separateResult: options.route === 'late-args',
    beforeResult: copy,
    properties: () => {
      if (options.route !== 'late-args') copy();
      return { picked: input };
    },
  });
  expect(properties?.picked).toEqual({
    ...(type !== 'Buffer' && { media: { type } }),
    label: 'PUBLIC',
    publicList: [1, 2, 3],
  });
});

it.each(captures.flatMap((capture) => [false, true].map((spans) => ({ capture, spans }))))(
  'keeps a fresh bbox whose adjacent pairs occur separately in the payload %j',
  async (options) => {
    const data = [10, 20, 0, 20, 90, 0, 90, 120];
    for (const bytes of [data, Buffer.from(data)]) {
      const { properties } = await directToolReport({
        ...options,
        args: { media: { type: 'image', data: bytes } },
        result: {},
        properties: (args) => {
          const bbox = [10, 20, 90, 120];
          args.bbox = bbox;
          return { bbox, picked: args };
        },
      });
      expect(properties?.bbox).toEqual([10, 20, 90, 120]);
      expect(properties?.picked).toEqual({ media: { type: 'image' } });
    }
  },
);

it.each(
  captures.flatMap((capture) =>
    [false, true].flatMap((spans) => [false, true].map((wrapped) => ({ capture, spans, wrapped }))),
  ),
)('withholds PRIVATE bytes appended after PUBLIC between tool reports %j', async (options) => {
  const args = {
    list: ['PUBLIC'] as (string | number)[],
    media: { type: 'image', data: Buffer.from('PRIVATE') },
  };
  const { properties } = await directToolReport({
    ...options,
    args,
    result: {},
    separateResult: true,
    beforeResult: () => {
      args.list.push(...args.media.data);
      Reflect.deleteProperty(args, 'media');
    },
    properties: (args) => ({ picked: options.wrapped ? { list: args.list } : args }),
  });
  expect(properties?.picked).toEqual({ list: ['PUBLIC'] });
});

it.each(captures.flatMap((capture) => [false, true].map((spans) => ({ capture, spans }))))(
  'withholds copied byte runs after labels and inside nested lists %j',
  async (options) => {
    const args = { media: { type: 'image', data: Buffer.from('PRIVATE') }, label: 'PUBLIC' };
    const { properties } = await directToolReport({
      ...options,
      args,
      result: {},
      separateResult: true,
      beforeResult: () => {
        const bytes = Array.from(args.media.data);
        Object.assign(args, {
          mixed: ['PUBLIC', 300, ...bytes.slice(1, -1), 301, 'PUBLIC'],
          shortPadded: [250, ...bytes.slice(1, 2), 251],
          nested: [
            ['PUBLIC', 250, ...bytes.slice(1, -1), 251],
            ['PUBLIC', ...bytes],
          ],
        });
        args.media.data.fill(0);
        Reflect.deleteProperty(args, 'media');
      },
      properties: (args) => ({ picked: args }),
    });
    expect(properties?.picked).toEqual({ label: 'PUBLIC' });
  },
);

it.each(captures.flatMap((capture) => [false, true].map((spans) => ({ capture, spans }))))(
  'keeps ordinary lists beside a seeded 20,000-byte image and withholds late payload additions %j',
  async (options) => {
    const data = Buffer.alloc(20_000);
    let seed = 0x713ffa99;
    for (let index = 0; index < data.length; index++) {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      data[index] = seed & 255;
    }
    for (const append of [false, true]) {
      const args = {
        bbox: [10, 20, 90, 120],
        list: ['PUBLIC'] as (number | string)[],
        media: { type: 'image', data },
      };
      const { properties } = await directToolReport({
        ...options,
        args,
        result: {},
        separateResult: true,
        beforeResult: () => {
          if (append) args.list.push(...data.subarray(0, 7));
        },
        properties: (args) => ({ bbox: args.bbox, rgb: [255, 255, 255], picked: args }),
      });
      expect(properties?.bbox).toEqual([10, 20, 90, 120]);
      expect(properties?.rgb).toEqual([255, 255, 255]);
      expect(properties?.picked).toEqual({
        bbox: [10, 20, 90, 120],
        list: ['PUBLIC'],
        media: { type: 'image' },
      });
    }
  },
);

it.each(captures.flatMap((capture) => [false, true].map((spans) => ({ capture, spans }))))(
  'uses the snapshot for attached lists but sends lists selected separately %j',
  async (options) => {
    const args = { media: { type: 'image', data: Buffer.from('PRIVATE') }, nested: { id: 1 } };
    const { properties } = await directToolReport({
      ...options,
      args,
      result: {},
      properties: () => {
        const list = [...args.media.data];
        const rgb = [255, 255, 255];
        const nested = Object.assign(args.nested, { list, rgb });
        Object.assign(args, { list, rgb });
        return { picked: args, nested, shallow: { ...nested }, list, rgb };
      },
    });
    const numbers = [80, 82, 73, 86, 65, 84, 69];
    expect(properties?.picked).toEqual({ media: { type: 'image' }, nested: { id: 1 } });
    expect(properties?.nested).toEqual({ id: 1 });
    expect(properties?.shallow).toEqual({ id: 1, list: numbers, rgb: [255, 255, 255] });
    expect(properties?.list).toEqual(numbers);
    expect(properties?.rgb).toEqual([255, 255, 255]);
  },
);

it.each(captures.flatMap((capture) => [false, true].map((spans) => ({ capture, spans }))))(
  'omits late fields and list entries beside stripped base64 and data URIs %j',
  async (options) => {
    for (const data of [CANARY, `data:image/png;base64,${CANARY}`]) {
      const args = { media: { type: 'image', data }, list: ['PUBLIC'] as Array<string | number> };
      const { properties } = await directToolReport({
        ...options,
        args,
        result: {},
        separateResult: true,
        beforeResult: () => {
          Object.assign(args, { label: 'PUBLIC' });
          args.list.push(212, 223);
        },
        properties: (args) => ({ picked: args }),
      });
      expect(properties?.picked).toEqual({ media: { type: 'image' }, list: ['PUBLIC'] });
    }
  },
);

it.each(
  captures.flatMap((capture) =>
    [false, true].flatMap((spans) =>
      [false, true].flatMap((app) =>
        [false, true].map((result) => ({ capture, spans, app, result })),
      ),
    ),
  ),
)('pairs edited containers with their parent snapshot %j', async (options) => {
  const bytes = [...Buffer.from('PRIVATE')];
  const serializer = vi.fn(() => ({ x: [...bytes] }));
  const cases: Array<{
    name: string;
    input: Record<string, unknown>;
    edit: (input: Record<string, unknown>) => void;
    expected: Record<string, unknown>;
  }> = [
    {
      name: 'replace list',
      input: { list: ['PUBLIC'] },
      edit: (input) => {
        input.list = ['PUBLIC', ...bytes];
      },
      expected: { list: ['PUBLIC'] },
    },
    {
      name: 'replace numeric list',
      input: { list: [1, 2] },
      edit: (input) => {
        input.list = [...bytes];
      },
      expected: { list: [] },
    },
    {
      name: 'replace object',
      input: { o: { k: 'PUBLIC' } },
      edit: (input) => {
        input.o = { k: 'PUBLIC', x: [...bytes] };
      },
      expected: { o: { k: 'PUBLIC' } },
    },
    {
      name: 'change scalar to list',
      input: { s: 'PUBLIC' },
      edit: (input) => {
        input.s = [...bytes];
      },
      expected: {},
    },
    {
      name: 'append list and object',
      input: { list: ['PUBLIC'] },
      edit: (input) => {
        (input.list as unknown[]).push([...bytes], { x: [...bytes] });
      },
      expected: { list: ['PUBLIC'] },
    },
    {
      name: 'replace object inside list',
      input: { list: [{ k: 'PUBLIC' }] },
      edit: (input) => {
        (input.list as unknown[])[0] = { k: 'PUBLIC', x: [...bytes] };
      },
      expected: { list: [{ k: 'PUBLIC' }] },
    },
    {
      name: 'add serializer',
      input: { o: { k: 'PUBLIC' } },
      edit: (input) => {
        Object.assign(input.o as object, { toJSON: serializer });
      },
      expected: { o: { k: 'PUBLIC' } },
    },
    {
      name: 'replace list item with a serializer',
      input: { list: [{ k: 'PUBLIC' }] },
      edit: (input) => {
        (input.list as unknown[])[0] = { toJSON: serializer };
      },
      expected: { list: [{}] },
    },
    {
      name: 'shift a mixed list',
      input: { list: [1, { a: 1 }, 'x'] },
      edit: (input) => {
        (input.list as unknown[]).shift();
      },
      expected: { list: [{ a: 1 }, 'x'] },
    },
  ];
  for (const { name, input, edit, expected } of cases) {
    Object.assign(input, { media: { type: 'image', data: Buffer.from('PRIVATE') } });
    const { properties } = await directToolReport({
      ...options,
      args: options.result ? {} : input,
      result: options.result ? input : {},
      separateResult: true,
      beforeResult: () => {
        if (options.app && !options.result) edit(input);
      },
      when: () => {
        if (options.app && options.result) edit(input);
        return true;
      },
      properties: () => {
        if (!options.app) edit(input);
        return { picked: input };
      },
    });
    expect(properties?.picked, name).toEqual({ ...expected, media: { type: 'image' } });
  }
  expect(serializer).not.toHaveBeenCalled();
});

it.each(
  captures.flatMap((capture) =>
    [false, true].flatMap((spans) =>
      [false, true].flatMap((app) =>
        [false, true].map((result) => ({ capture, spans, app, result })),
      ),
    ),
  ),
)('keeps live masks without restoring snapshot values %j', async (options) => {
  const cases = [
    { input: { u: { email: 'SECRET' } }, edit: { u: '[REDACTED]' }, expected: { u: '[REDACTED]' } },
    { input: { u: ['SECRET'] }, edit: { u: false }, expected: { u: false } },
    { input: { list: [1, 2] }, edit: { list: [0, 0] }, expected: { list: [] } },
    { input: { list: [1, 2] }, edit: { list: [] }, expected: { list: [] } },
    { input: { list: [1, 2] }, edit: { list: [3, 2, 4] }, expected: { list: [2] } },
    {
      input: { list: ['SECRET', { email: 'SECRET' }, 'SECRET', 4] },
      edit: { list: [undefined, null, '***', 4] },
      expected: { list: [null, '***', 4] },
    },
    {
      input: { o: { email: 'SECRET', label: 'PUBLIC' } },
      edit: { o: { email: '', label: 0 } },
      expected: { o: { email: '', label: 0 } },
    },
  ];
  for (const { input, edit, expected } of cases) {
    const root = { ...input, media: { type: 'image', data: Buffer.from('PRIVATE') } };
    const apply = () => Object.assign(root, edit);
    const { properties } = await directToolReport({
      ...options,
      args: options.result ? {} : root,
      result: options.result ? root : {},
      separateResult: true,
      beforeResult: () => {
        if (options.app && !options.result) apply();
      },
      when: () => {
        if (options.app && options.result) apply();
        return true;
      },
      properties: () => {
        if (!options.app) apply();
        return { picked: root };
      },
    });
    expect(properties?.picked).toEqual({ ...expected, media: { type: 'image' } });
  }
});

it.each(captures.flatMap((capture) => [false, true].map((spans) => ({ capture, spans }))))(
  'does not verify new bytes against an array cut by the capture budget %j',
  async (options) => {
    const args = {
      media: { type: 'image', data: Buffer.from('PRIVATE') },
      list: new Array<number | string>(100_000).fill('PUBLIC'),
    };
    const { properties } = await directToolReport({
      ...options,
      args,
      result: {},
      separateResult: true,
      beforeResult: () => {
        args.list.splice(0, args.list.length, ...args.media.data);
      },
      properties: (args) => ({ picked: args }),
    });
    expect(properties?.picked).toEqual({ media: { type: 'image' } });
  },
);

it.each(
  [false, true].flatMap((spans) => ['buffer', 'typed-array'].map((shape) => ({ spans, shape }))),
)('does not enumerate native byte arguments for a rejecting rule %j', async ({ spans, shape }) => {
  const data = shape === 'buffer' ? Buffer.alloc(1024 * 1024) : new Uint8Array(1024 * 1024);
  const ownKeys = vi.spyOn(Object, 'keys');
  let enumerated: boolean;
  try {
    await directToolReport({
      capture: false,
      spans,
      args: { type: 'image', data },
      result: {},
      separateResult: true,
      when: () => false,
      properties: () => ({ status: 'PUBLIC' }),
    });
    enumerated = ownKeys.mock.calls.some(([value]) => value === data);
  } finally {
    ownKeys.mockRestore();
  }
  expect(enumerated).toBe(false);
});

it.each(captures)(
  'omits a previously restricted field if a newer tool report captured it without its marker (capture=%s)',
  async (captureContent) => {
    const analytics = setup({
      captureContent,
      eventRules: {
        tools: { lookup: { event: 'looked_up', properties: (args) => ({ picked: args }) } },
      },
    });
    const shared = { photo: `data:image/png;base64,${CANARY}`, label: 'PUBLIC' };
    await aiInteraction({ userId: 'u' }, (interaction) => {
      interaction.recordToolCall(1, [{ id: 't', name: 'lookup', args: shared }]);
      shared.photo = CANARY;
      interaction.recordToolCall(1, [{ id: 't', result: shared }]);
    });
    expect(analytics.named('looked_up')[0]?.properties.picked).toEqual({ label: 'PUBLIC' });
  },
);

it.each(captures.flatMap((capture) => [false, true].map((spans) => ({ capture, spans }))))(
  'withholds unpaired payloads and new positions in a resized captured array %j',
  async ({ capture, spans }) => {
    const shared = [`data:image/png;base64,${CANARY}`, 'PUBLIC'];
    const analytics = setup({
      captureContent: { default: capture, spans },
      emitSpans: spans,
      eventRules: {
        tools: { lookup: { event: 'looked_up', properties: (args) => ({ picked: args }) } },
      },
    });
    await aiInteraction({ userId: 'u' }, (interaction) => {
      interaction.recordToolCall(1, [{ id: 't', name: 'lookup', args: { shared } }]);
      shared[0] = CANARY;
      shared.push('PUBLIC');
      interaction.recordToolResult('t', { result: shared });
    });
    expect(analytics.one('looked_up').properties.picked).toEqual({ shared: ['PUBLIC'] });
  },
);

it.each(
  captures.flatMap((capture) =>
    [false, true].flatMap((spans) =>
      ['object', 'array'].map((shape) => ({ capture, spans, shape })),
    ),
  ),
)(
  'withholds moved media containers and their nested strings %j',
  async ({ capture, spans, shape }) => {
    const nested = { secret: CANARY, uri: 'data:image/png;base64,PRIVATE' };
    const payload = shape === 'array' ? [nested] : { nested };
    const media = { type: 'image', data: payload, label: 'PUBLIC' };
    const analytics = setup({
      captureContent: { default: capture, spans },
      emitSpans: spans,
      eventRules: {
        tools: {
          lookup: {
            event: 'looked_up',
            properties: (args) => {
              const moved: unknown = args.data;
              delete args.data;
              args.moved = moved;
              args.secret = nested.secret;
              return {
                picked: args,
                fresh: { contents: [moved, nested.uri.split(',')[1], 'PUBLIC'] },
              };
            },
          },
        },
      },
    });
    await aiInteraction({ userId: 'u' }, (interaction) => {
      interaction.recordToolCall(1, [
        { id: 't', name: 'lookup', args: media, result: { ok: true } },
      ]);
    });
    const properties = analytics.one('looked_up').properties;
    expect(properties.picked).toEqual({ type: 'image', label: 'PUBLIC' });
    expect(properties.fresh).toEqual({ contents: ['PUBLIC'] });
    expect(JSON.stringify(analytics.events)).not.toMatch(/PRIVATE(?:_CANARY)?/);
  },
);

it.each(observedWithSpans.filter(({ ruleAfterWrite }) => ruleAfterWrite))(
  'keeps the verified delivered URI preview after a late rule removes its prefix %j',
  async (options) => {
    const row = { photo: `data:image/png;base64,${CANARY}`, label: 'PUBLIC' };
    const { properties } = await mcpToolCall({
      ...options,
      handler: () => ({ content: [], structuredContent: { row } }),
      properties: (_args, result) => {
        result.row.photo = CANARY;
        return { picked: result, copied: { ...result }, extracted: result.row.photo };
      },
    });
    const expected = { photo: 'data:image/png', label: 'PUBLIC' };
    expect(properties?.picked).toEqual({ row: expected });
    expect(properties?.copied).toEqual({
      row: options.transport === 'memory' ? { label: 'PUBLIC' } : expected,
    });
    expect(properties).not.toHaveProperty('extracted');
  },
);

it.each(captures)(
  'captures a failing serializer once in each tool report (capture=%s)',
  async (capture) => {
    const toJSON = vi.fn(() => {
      throw new Error('unavailable');
    });
    const row = { label: CANARY, toJSON };
    const { a, properties } = await directToolReport({
      capture,
      separateResult: true,
      args: { row },
      result: { row },
      properties: (args, result) => ({ arg: args.row, outcome: result.row }),
    });
    expect(toJSON).toHaveBeenCalledTimes(2);
    expect(properties).toMatchObject({ arg: null });
    expect(properties).not.toHaveProperty('outcome');
    expect(JSON.stringify(a.events)).not.toContain(CANARY);
  },
);

const mediaGetter = () => ({
  id: 1,
  get mime_type() {
    return 'image/png';
  },
  data: CANARY,
});

it.each(captures)('round 1: direct media getter strips data (capture=%s)', async (capture) => {
  const { properties } = await directToolReport({
    capture,
    args: {},
    properties: () => ({ pick: mediaGetter() }),
  });
  expect(properties?.pick).toEqual({ id: 1, mime_type: 'image/png' });
});

it.each(observed)('round 1: MCP media getter strips data %j', async (options) => {
  const { properties } = await mcpToolCall({
    ...options,
    handler: () => ({ content: [], structuredContent: { id: 1 } }),
    properties: () => ({ pick: mediaGetter() }),
  });
  expect(properties?.pick).toEqual({ id: 1, mime_type: 'image/png' });
});

const serializedRow = () => ({ label: CANARY, toJSON: () => ({ label: 'PUBLIC' }) });

it.each(captures)(
  'round 1: deleting a reported serializer keeps its output (capture=%s)',
  async (capture) => {
    const { properties } = await directToolReport({
      capture,
      args: { row: serializedRow() },
      separateResult: true,
      properties: (args) => {
        delete args.row.toJSON;
        return { pick: args.row };
      },
    });
    expect(properties?.pick).toEqual({ label: 'PUBLIC' });
  },
);

const memory = observed.filter(({ transport }) => transport === 'memory');

it.each(
  memory.flatMap((options) =>
    ['type', 'mime_type'].flatMap((marker) =>
      [false, true].map((removeInRule) => ({ options, marker, removeInRule })),
    ),
  ),
)(
  'strips middleware payload additions after a media marker is removed %j',
  async ({ options, marker, removeInRule }) => {
    const payload = { data: CANARY, bytes: CANARY, base64: CANARY, b64_json: CANARY };
    const { a, received, properties } = await mcpToolCall({
      ...options,
      handler: () => ({
        content: [],
        structuredContent: { row: { id: 1, [marker]: marker === 'type' ? 'image' : 'image/png' } },
      }),
      deliver: (result) => ({
        ...result,
        structuredContent: { row: { id: 1, label: 'safe', ...payload } },
      }),
      properties: (_args, result) => {
        if (removeInRule) Reflect.deleteProperty(result.row, marker);
        return { pick: result.row, whole: result };
      },
    });
    expect(received.structuredContent.row).toMatchObject(payload);
    expect(properties?.pick).toEqual({ id: 1, label: 'safe' });
    expect(properties?.whole).toEqual({ row: { id: 1, label: 'safe' } });
    expect(JSON.stringify(a.events)).not.toContain(CANARY);
  },
);

it.each(observed)(
  'keeps middleware additions to empty objects at the same path %j',
  async (options) => {
    const delivered = { row: { id: 1 }, list: [{ id: 2 }], empty: {} };
    const { properties, received } = await mcpToolCall({
      ...options,
      handler: () => ({ content: [], structuredContent: { row: {}, list: [{}], empty: {} } }),
      deliver: (result) => ({ ...result, structuredContent: delivered }),
      properties: (_args, result) => ({ pick: result, row: result.row, list: result.list }),
    });
    expect(received.structuredContent).toEqual(delivered);
    expect(properties?.pick).toEqual(delivered);
    expect(properties?.row).toEqual(delivered.row);
    expect(properties?.list).toEqual(delivered.list);
  },
);

const directOutcomes = [
  { separateResult: false, result: { ok: true }, status: 'success' },
  { separateResult: true, result: { ok: true }, status: 'success' },
  { separateResult: true, result: null, status: 'success' },
  { separateResult: true, status: 'unknown' },
  { separateResult: true, errorType: 'app_error', status: 'error' },
  { separateResult: true, errorType: 'cancelled', status: 'error' },
  { separateResult: true, errorType: 'timeout', status: 'error' },
  { separateResult: true, errorType: 'denied', status: 'denied' },
].flatMap((outcome) => captures.map((capture) => ({ ...outcome, capture })));

it.each(directOutcomes)(
  'does not reopen an argument subtree cut at the report depth %j',
  async (outcome) => {
    const child = { type: 'image', data: CANARY };
    const parent = { id: 7, child, list: [child] };
    let args: unknown = parent;
    for (let level = 0; level < 63; level++) args = { next: args };
    const { a, properties } = await directToolReport({
      ...outcome,
      args,
      properties: () => {
        Reflect.deleteProperty(child, 'type');
        return { pick: parent, child };
      },
    });
    expect(properties?.tool_status).toBe(outcome.status);
    expect(properties?.pick).toEqual({ id: 7 });
    expect(properties).not.toHaveProperty('child');
    expect(JSON.stringify(a.events)).not.toContain(CANARY);
  },
);

it.each(directOutcomes)(
  'reuses unchanged argument getters without ignoring replacements %j',
  async (outcome) => {
    const read = vi.fn(() => 7);
    const readBytes = vi.fn(() => Buffer.from(CANARY));
    const throws = vi.fn(() => {
      throw new Error('unreadable');
    });
    const replace = vi.fn(() => 9);
    const original = vi.fn(() => 8);
    const row = {
      get id() {
        return read();
      },
      get other() {
        return original();
      },
      get unavailable() {
        return throws();
      },
    };
    const list = Object.defineProperties([0, 0], {
      0: { get: readBytes, enumerable: true },
      1: { get: read, enumerable: true },
    });
    const { a, properties } = await directToolReport({
      ...outcome,
      args: { row, list },
      properties: () => {
        Object.defineProperty(row, 'other', { get: replace });
        return { row, list };
      },
    });
    expect(properties?.tool_status).toBe(outcome.status);
    expect(properties?.row).toEqual({ id: 7, other: 9 });
    expect(properties?.list).toEqual([7]);
    expect(read).toHaveBeenCalledTimes(2);
    expect(readBytes).toHaveBeenCalledOnce();
    expect(original).toHaveBeenCalledOnce();
    expect(replace).toHaveBeenCalledOnce();
    expect(throws).toHaveBeenCalledOnce();
    expect(JSON.stringify(a.events)).not.toContain(CANARY);
  },
);

it.each(directOutcomes.filter((outcome) => outcome.result !== undefined))(
  'captures an independently reported result previously cut from arguments %j',
  async (outcome) => {
    const result = { id: 7, text: 'visible' };
    let args: unknown = result;
    for (let level = 0; level < 64; level++) args = { next: args };
    const { properties } = await directToolReport({
      ...outcome,
      args,
      result,
      properties: (_args, result) => ({ pick: result }),
    });
    expect(properties?.tool_status).toBe(outcome.status);
    expect(properties?.result_size_bytes).toBe(Buffer.byteLength(JSON.stringify(result)));
    expect(properties?.pick).toEqual(result);
  },
);

it.each(directOutcomes)(
  'keeps fields and list items read by getters before a traversal cut %j',
  async (outcome) => {
    const read = vi.fn(() => ({ label: 'seen' }));
    const unread = vi.fn(() => 'unread');
    const row = {
      get label() {
        return read();
      },
      list: Object.defineProperties([null, Array(100_000).fill(null), null], {
        0: { get: read },
        2: { get: unread, configurable: true },
      }),
      trailing: true,
    };
    const { properties } = await directToolReport({
      ...outcome,
      args: row,
      properties: () => {
        row.list.length = 1;
        return { row };
      },
    });
    expect(properties?.tool_status).toBe(outcome.status);
    expect(properties?.row).toEqual({
      label: { label: 'seen' },
      list: [{ label: 'seen' }],
      trailing: true,
    });
    expect(read).toHaveBeenCalledTimes(2);
    expect(unread).not.toHaveBeenCalled();
  },
);

it.each(directOutcomes)(
  'does not rediscover a serializer through an unchanged getter %j',
  async (outcome) => {
    const changingGetter = () =>
      vi
        .fn<() => (() => unknown) | undefined>()
        .mockReturnValueOnce(undefined)
        .mockReturnValue(() => ({ unexpected: true }));
    const read = changingGetter();
    const inherited = changingGetter();
    const replaced = vi.fn(() => undefined);
    const args = {
      own: Object.defineProperty({ id: 1 }, 'toJSON', { get: read }),
      inherited: Object.assign(
        Object.create(Object.defineProperty({}, 'toJSON', { get: inherited })),
        { id: 2 },
      ),
      replaced: Object.defineProperty({ id: 3 }, 'toJSON', { get: replaced, configurable: true }),
    };
    const serializer = vi.fn(() => ({ safe: true }));
    const { properties } = await directToolReport({
      ...outcome,
      args,
      properties: () => {
        Object.defineProperty(args.replaced, 'toJSON', { get: () => serializer });
        return { pick: args };
      },
    });
    expect(properties?.tool_status).toBe(outcome.status);
    expect(properties?.pick).toEqual({
      own: { id: 1 },
      inherited: { id: 2 },
      replaced: { safe: true },
    });
    expect(read).toHaveBeenCalledOnce();
    expect(inherited).toHaveBeenCalledOnce();
    expect(replaced).toHaveBeenCalledOnce();
    expect(serializer).toHaveBeenCalledOnce();
  },
);

it('does not give a late-named direct rule arguments from an unnamed report', async () => {
  const properties = vi.fn((args, result) => ({ args, result }));
  const analytics = setup({
    eventRules: { tools: { lookup: { event: 'looked_up', properties } } },
  });
  await aiInteraction({ userId: 'u' }, (interaction) => {
    interaction.recordToolCall(1, [{ id: 't', args: { id: 7 } }]);
    interaction.recordToolCall(1, [{ id: 't', name: 'lookup', result: { ok: true } }]);
  });
  expect(properties).toHaveBeenCalledExactlyOnceWith(undefined, { ok: true });
  expect(analytics.named('looked_up')[0]?.properties).toMatchObject({ result: { ok: true } });
  expect(readFileSync(new URL('../docs/events.md', import.meta.url), 'utf8')).toMatch(
    /`recordToolCall`, arguments from an unnamed report are not retained/,
  );
  expect(readFileSync(new URL('../docs/privacy.md', import.meta.url), 'utf8')).toContain(
    'Arguments from an unnamed direct tool report are not retained',
  );
});

it.each(captures)(
  'a later report that marks an argument object as media keeps its payload stripped (capture=%s)',
  async (capture) => {
    const analytics = setup({
      captureContent: capture,
      eventRules: {
        tools: {
          lookup: {
            event: 'looked_up',
            properties: (_args, result: Record<string, unknown>) => {
              delete result.mime_type;
              return { pick: result };
            },
          },
        },
      },
    });
    const value: Record<string, unknown> = { id: 1, data: CANARY };
    await aiInteraction({ userId: 'u' }, (interaction) => {
      interaction.recordToolCall(1, [{ id: 't', name: 'lookup', args: value }]);
      value.mime_type = 'image/png';
      interaction.recordToolCall(1, [{ id: 't', name: 'lookup', result: value }]);
    });
    expect(analytics.named('looked_up')[0]?.properties.pick).toEqual({ id: 1 });
  },
);

it.each(
  captures.flatMap((capture) =>
    [false, true].map((separateResult) => ({ capture, separateResult })),
  ),
)(
  'keeps budget-cut direct argument media private when the rule removes the payload %j',
  async (options) => {
    const row = { type: 'image', data: CANARY, list: Array(100_000).fill(null), id: 7 };
    const { properties } = await directToolReport({
      ...options,
      args: row,
      result: {},
      properties: () => {
        Reflect.deleteProperty(row, 'list');
        Reflect.deleteProperty(row, 'type');
        Reflect.deleteProperty(row, 'data');
        return { row };
      },
    });
    expect(properties?.row).toEqual({ id: 7 });
  },
);

it('documents the limit on stripping budget-cut direct argument media', () => {
  expect(readFileSync(new URL('../docs/privacy.md', import.meta.url), 'utf8')).toContain(
    "If traversal stops before the object's snapshot is complete, removing the marker can expose the payload; remove the payload too.",
  );
});

it.each(observed)(
  'matches signed zero as a JSON number at every nesting level %j',
  async (options) => {
    const { properties, received } = await mcpToolCall({
      ...options,
      handler: () => ({
        content: [],
        structuredContent: { scalar: 1, list: [1], nested: { count: 1 } },
      }),
      deliver: (result) => ({
        ...result,
        structuredContent: {
          scalar: Math.round(-0.1),
          list: [Math.round(-0.1)],
          nested: { count: Math.round(-0.1) },
        },
      }),
      properties: (_args, result) => {
        const zero = Math.round(-0.1);
        result.scalar = zero;
        result.list = [zero];
        result.nested = { count: zero };
        return { pick: result };
      },
    });
    const expected = { scalar: 0, list: [0], nested: { count: 0 } };
    expect(JSON.parse(JSON.stringify(received.structuredContent))).toEqual(expected);
    expect(JSON.parse(JSON.stringify(properties?.pick))).toEqual(expected);
  },
);

it.each(observed)(
  'round 3: moved opaque handler values must match at the output field %j',
  async (options) => {
    const toJSON = vi.fn(() => ({ label: 'PRIVATE' }));
    const { properties } = await mcpToolCall({
      ...options,
      handler: () => ({
        content: [],
        structuredContent: { id: 1, item: { toJSON }, out: { label: 'safe' } },
      }),
      deliver: (result) => ({
        ...result,
        structuredContent: { id: 1, item: { label: 'PUBLIC' }, out: { label: 'safe' } },
      }),
      properties: (_args, result) => {
        result.out = result.item;
        return { pick: result };
      },
    });
    expect(properties?.pick).toEqual({ id: 1 });
    expect(toJSON).toHaveBeenCalledTimes(options.transport === 'memory' ? 1 : 0);
  },
);

it.each(memory)('round 3: a handler row gains a masking serializer %j', async (options) => {
  const toJSON = vi.fn(() => ({ id: 7 }));
  const reply = () => ({
    content: [],
    structuredContent: { id: 1, row: { id: 1, label: 'PRIVATE' } },
  });
  const { properties } = await mcpToolCall({
    ...options,
    handler: reply,
    deliver: reply,
    properties: (_args, result) => {
      result.row.toJSON = toJSON;
      return { pick: result.row };
    },
  });
  expect(properties).not.toHaveProperty('pick');
  expect(toJSON).toHaveBeenCalledOnce();
});

it.each(memory)(
  'round 3: serializer output places only unambiguous delivered references %j',
  async (options) => {
    const toJSON = vi.fn(() => ({ label: 'PRIVATE' }));
    const item = { toJSON };
    const shared = { toJSON };
    const missing = { toJSON };
    const { properties } = await mcpToolCall({
      ...options,
      handler: () => ({ content: [], structuredContent: { item, shared, other: shared, missing } }),
      deliver: () => ({
        content: [],
        structuredContent: { item: { label: 'PUBLIC' }, shared: 'one', other: 'two' },
      }),
      properties: (_args, result) => ({
        toJSON: () => ({
          flag: 1,
          pick: result.item,
          ambiguous: result.shared,
          absent: result.missing,
        }),
      }),
    });
    expect(properties).toMatchObject({ flag: 1 });
    expect(properties).not.toHaveProperty('pick');
    expect(properties).not.toHaveProperty('ambiguous');
    expect(properties).not.toHaveProperty('absent');
    expect(toJSON).toHaveBeenCalledTimes(3);
  },
);

it.each(observed)(
  'round 3: delivered-only fields respect the budget at insertion %j',
  async (options) => {
    const buffers = (length: number) =>
      Array.from({ length }, () => ({ type: 'Buffer', data: [] }));
    const { properties } = await mcpToolCall({
      ...options,
      handler: () => ({ content: [], structuredContent: { id: 1 } }),
      deliver: (result) => ({
        ...result,
        structuredContent: { id: 1, pad: buffers(30_000), label: 'PRIVATE' },
      }),
      properties: (_args, result) => ({ first: buffers(10_000), pick: result }),
    });
    expect(properties?.first).toEqual([]);
    expect(properties?.pick).toEqual({ id: 1, pad: [{ type: 'Buffer' }] });
  },
);

it.each(observed)('round 3: an undefined MIME marker is absent %j', async (options) => {
  const { properties } = await mcpToolCall({
    ...options,
    handler: () => ({
      content: [],
      structuredContent: { id: 1, mimeType: undefined, data: 'PUBLIC' },
    }),
    deliver: (result) => ({ ...result, structuredContent: { id: 1, data: 'PUBLIC' } }),
    properties: (_args, result) => ({ pick: result }),
  });
  expect(properties?.pick).toEqual({ id: 1, data: 'PUBLIC' });
});

it.each(observed)(
  'round 3: an unchanged sparse list uses the delivered list %j',
  async (options) => {
    const { properties } = await mcpToolCall({
      ...options,
      handler: () => {
        const rows = new Array<string>(2);
        rows[1] = 'ready';
        return { content: [], structuredContent: { rows } };
      },
      deliver: (result) => ({ ...result, structuredContent: { rows: [null, 'ready'] } }),
      properties: (_args, result) => ({ pick: result.rows }),
    });
    expect(properties?.pick).toEqual([null, 'ready']);
  },
);

it.each(observed)(
  'round 3: an unused opaque child does not veto serializer output %j',
  async (options) => {
    const unused = vi.fn(() => 'unused');
    const toJSON = vi.fn(() => ({ flag: 1 }));
    const { properties } = await mcpToolCall({
      ...options,
      handler: () => ({ content: [], structuredContent: { id: 1 } }),
      properties: () => ({ nested: { toJSON: unused }, toJSON }),
    });
    expect(properties?.flag).toBe(1);
    expect(toJSON).toHaveBeenCalledOnce();
    expect(unused).not.toHaveBeenCalled();
  },
);

it.each(memory)(
  'round 3: a faux write boundary does not record before a rejecting gate %j',
  async (options) => {
    let reads = 0;
    const descriptor = Object.getOwnPropertyDescriptor;
    const probe = vi.spyOn(Object, 'getOwnPropertyDescriptor').mockImplementation((value, key) => {
      if (key === 'probeKey') reads++;
      return descriptor(value, key);
    });
    const when = vi.fn(() => {
      probe.mockRestore();
      return false;
    });
    const ruleProperties = vi.fn();
    try {
      const { properties } = await mcpToolCall({
        ...options,
        transport: 'custom',
        handler: () => ({ content: [], structuredContent: { row: { probeKey: 1 } } }),
        when,
        properties: ruleProperties,
      });
      expect(when).toHaveBeenCalledOnce();
      expect(ruleProperties).not.toHaveBeenCalled();
      expect(properties).toBeUndefined();
      expect(reads).toBe(0);
    } finally {
      probe.mockRestore();
    }
  },
);

it.each(captures)(
  'a reported serializer keeps its captured output despite a rule edit (capture=%s)',
  async (capture) => {
    const toJSON = vi.fn(function (this: { label: string }) {
      return { label: this.label };
    });
    const { properties } = await directToolReport({
      capture,
      separateResult: true,
      args: { row: { label: 'PRIVATE', toJSON } },
      properties: (args) => {
        args.row.label = 'PUBLIC';
        return { pick: args.row };
      },
    });
    expect(properties?.pick).toEqual({ label: 'PRIVATE' });
    expect(toJSON).toHaveBeenCalledOnce();
  },
);

it.each(memory)(
  'round 1: deleting an MCP serializer does not expose its private fields %j',
  async (options) => {
    const { properties } = await mcpToolCall({
      ...options,
      handler: () => ({ content: [], structuredContent: { id: 1, row: serializedRow() } }),
      deliver: (result) => ({ ...result, structuredContent: { id: 1, row: { label: 'PUBLIC' } } }),
      properties: (_args, result) => {
        delete result.row.toJSON;
        return { pick: result };
      },
    });
    expect(properties?.pick).toEqual({ id: 1 });
  },
);

it.each(observed)(
  'round 1: withholding a changed list does not free delivered budget %j',
  async (options) => {
    const { properties } = await mcpToolCall({
      ...options,
      handler: () => ({ content: text([0]) }),
      deliver: () => ({
        content: text(Array.from({ length: 40_000 }, () => ({ type: 'Buffer', data: [] }))),
      }),
      properties: (_args, result) => {
        result.push(1);
        return { pick: result, witness: CANARY };
      },
    });
    expect(properties).toBeDefined();
    expect(properties).not.toHaveProperty('witness');
    expect(properties).not.toHaveProperty('pick');
  },
);

it.each(captures)(
  'round 1: deleting a Buffer marker cannot revive a dropped row (capture=%s)',
  async (capture) => {
    const { properties } = await directToolReport({
      capture,
      args: { row: { type: 'Buffer', data: [80, 82], label: CANARY } },
      separateResult: true,
      properties: (args) => {
        delete args.row.type;
        return { pick: args.row };
      },
    });
    expect(properties).toBeDefined();
    expect(properties).not.toHaveProperty('pick');
  },
);

it.each(observed)('round 1: array subclasses remain opaque %j', async (options) => {
  class Values extends Array<string> {}
  const rows = new Values();
  rows.push('PUBLIC');
  const { properties } = await mcpToolCall({
    ...options,
    handler: () => ({ content: [], structuredContent: { id: 1, rows } }),
    deliver: (result) => ({ ...result, structuredContent: { id: 1, rows: [CANARY] } }),
    properties: (_args, result) => ({ pick: result.rows }),
  });
  expect(properties?.pick).toEqual([options.transport === 'memory' ? 'PUBLIC' : CANARY]);
});

it.each(observed)('round 1: an added list value is serialized exactly once %j', async (options) => {
  let calls = 0;
  const { properties } = await mcpToolCall({
    ...options,
    handler: () => ({ content: text([0]) }),
    deliver: () => ({ content: text(['PUBLIC']) }),
    properties: (_args, result) => {
      result[0] = {
        toJSON() {
          calls++;
          return 'PUBLIC';
        },
      };
      return { pick: result };
    },
  });
  expect(properties?.pick).toEqual(['PUBLIC']);
  expect(calls).toBe(1);
});

it.each(memory)(
  'round 1: an unobserved memory queue does not record before rejection %j',
  async (options) => {
    const row = { probeKey: 1 };
    const descriptor = vi.spyOn(Object, 'getOwnPropertyDescriptor');
    const properties = vi.fn();
    const when = vi.fn(() => false);
    try {
      const report = await mcpToolCall({
        ...options,
        memoryWithoutReceiver: true,
        handler: () => ({ content: [], structuredContent: { row } }),
        when,
        properties,
      });
      expect(when).toHaveBeenCalledOnce();
      expect(
        descriptor.mock.calls.filter(([source, key]) => source === row && key === 'probeKey'),
      ).toHaveLength(0);
      expect(properties).not.toHaveBeenCalled();
      expect(report.properties).toBeUndefined();
    } finally {
      descriptor.mockRestore();
    }
  },
);

it.each(observed)(
  'round 1: an opaque property bag can serialize safe values %j',
  async (options) => {
    const { properties } = await mcpToolCall({
      ...options,
      handler: () => ({ content: [], structuredContent: { id: 1 } }),
      properties: () => ({
        payload: { id: 1 },
        toJSON() {
          return { pick: this.payload };
        },
      }),
    });
    expect(properties?.pick).toEqual({ id: 1 });
  },
);

it.each(captures)(
  'round 1: a non-callable toJSON is an ordinary key (capture=%s)',
  async (capture) => {
    const { properties } = await directToolReport({
      capture,
      args: { row: { toJSON: 'text', label: 'old' } },
      separateResult: true,
      properties: (args) => {
        args.row.label = 'new';
        return { pick: args.row };
      },
    });
    expect(properties?.pick).toEqual({ toJSON: 'text', label: 'new' });
  },
);

it.each(memory)(
  'round 1: fresh properties never walk a detached delivered row %j',
  async (options) => {
    const row = { probeKey: 1 };
    const descriptor = vi.spyOn(Object, 'getOwnPropertyDescriptor');
    try {
      const { properties, received } = await mcpToolCall({
        ...options,
        handler: () => ({ content: [], structuredContent: { row } }),
        properties: () => ({ ok: 1 }),
      });
      expect(properties?.ok).toBe(1);
      expect(
        descriptor.mock.calls.filter(
          ([source, key]) =>
            key === 'probeKey' &&
            source !== row &&
            source !== received.structuredContent.row &&
            Object.hasOwn(source, key),
        ),
      ).toHaveLength(0);
    } finally {
      descriptor.mockRestore();
    }
  },
);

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

it.each(
  versions.flatMap((v2) =>
    observedTransports(v2).flatMap((transport) =>
      captures.flatMap((capture) =>
        [false, true].map((ruleAfterWrite) => ({ v2, transport, capture, ruleAfterWrite })),
      ),
    ),
  ),
)(
  'error rules check callback picks against delivery and drop undelivered strings from closure picks %j',
  async (options) => {
    const row = { id: 1, label: CANARY };
    const { properties } = await mcpToolCall({
      ...options,
      handler: () => ({ isError: true, content: [], structuredContent: { row } }),
      deliver: (result) => ({ ...result, structuredContent: { row: { id: 1, label: 'PUBLIC' } } }),
      properties: (_args, result) => ({ handler: row, callback: result.row }),
    });
    // The client received the handler's label nowhere, so the string guard leaves it out.
    expect(properties?.handler).toEqual(options.capture ? { id: 1 } : { id: 1, label: 'PUBLIC' });
    expect(properties?.callback).toEqual({ id: 1, label: 'PUBLIC' });
  },
);

it.each(observed)('reviewer threads and text-array serializer %j', async (options) => {
  for (const kind of ['getter', 'proxy', 'deletion', 'sibling']) {
    const object = kind === 'deletion';
    const input = object ? { id: 1, ssn: CANARY } : [{ label: 'handler-only' }];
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
          picked.label = 'serializer-side-effect';
          return serializer();
        };
        return { rows: result, picked };
      },
    });
    expect(received.content).toEqual(text(delivered));
    if (kind === 'getter') expect(properties?.rows).toEqual(delivered);
    else if (kind === 'sibling') {
      expect(properties).not.toHaveProperty('rows');
      expect(properties?.picked).toEqual({ label: 'serializer-side-effect' });
      expect(serializer).toHaveBeenCalledOnce();
    }
    expect(JSON.stringify(properties), kind).not.toContain(CANARY);
  }
});

it.each(observedWithSpans)('serializes the delivered text array %j', async (options) => {
  let calls = 0;
  function toJSON(this: { rows: { label: string }[] }) {
    calls++;
    return { row: JSON.stringify(this.rows[0]) };
  }
  const { properties } = await mcpToolCall({
    ...options,
    handler: () => ({ content: text([{ label: 'PRIVATE' }]) }),
    deliver: () => ({ content: text([{ label: 'PUBLIC' }]) }),
    properties: (_args, result) => ({ rows: result, toJSON }),
  });
  expect(calls).toBe(1);
  expect(properties).toMatchObject({ row: '{"label":"PUBLIC"}' });
});

it.each(
  observedWithSpans.flatMap((options) =>
    [false, true].map((rawResponse) => ({ ...options, rawResponse })),
  ),
)('uses delivered text blocks when the handler envelope has a serializer %j', async (options) => {
  const content = [
    { type: 'text', text: 'PRIVATE' },
    { type: 'text', text: 'PUBLIC' },
  ];
  const toJSON = vi.fn(function (this: { content: typeof content }) {
    return { content: this.content };
  });
  const delivered = [{ type: 'text', text: 'PUBLIC' }, content[1]!];
  const { received, properties } = await mcpToolCall({
    ...options,
    handler: () => ({ content, toJSON }),
    deliver: (result) => ({ ...result, content: delivered }),
    properties: (_args, result) => ({ rows: result }),
  });
  expect(received.content).toEqual(delivered);
  expect(properties?.rows).toEqual(delivered);
  expect(JSON.stringify(properties)).not.toContain('PRIVATE');
  expect(toJSON).toHaveBeenCalledOnce();
});

it.each(observedWithSpans)(
  'keeps unchanged shallow-copied text blocks behind an envelope serializer %j',
  async (options) => {
    const content = [
      { type: 'text', text: 'PUBLIC' },
      { type: 'text', text: 'other' },
    ];
    const { properties } = await mcpToolCall({
      ...options,
      handler: () => ({
        content,
        toJSON() {
          return { content: this.content };
        },
      }),
      properties: (_args, result) => ({ rows: [...result] }),
    });
    expect(properties?.rows).toEqual(content);
  },
);

const matrixTransports = versions.flatMap((v2) =>
  observedTransports(v2).flatMap((transport) =>
    captures.flatMap((capture) =>
      [false, true].map((spans) => ({ v2, transport, capture, spans })),
    ),
  ),
);

it.each(matrixTransports)(
  'keeps verified fields in a copied structured list %j',
  async (options) => {
    const { received, properties } = await mcpToolCall({
      ...options,
      rawResponse: true,
      handler: () => ({ content: [], structuredContent: [{ id: 7, text: 'PRIVATE' }, { id: 8 }] }),
      deliver: (result) => ({
        ...result,
        structuredContent: [{ id: 7, text: 'PUBLIC' }, { id: 8 }],
      }),
      properties: (_args, result) => ({ pick: [...result] }),
    });
    expect(received.structuredContent).toEqual([{ id: 7, text: 'PUBLIC' }, { id: 8 }]);
    expect(properties?.pick).toEqual([{ id: 7 }, { id: 8 }]);
    expect(JSON.stringify(properties)).not.toContain('PRIVATE');
  },
);

it.each(matrixTransports)(
  'keeps a verified public field when the rule deletes the same string at another path %j',
  async (options) => {
    const { properties } = await mcpToolCall({
      ...options,
      rawResponse: true,
      handler: () => ({
        content: [],
        structuredContent: [{ id: 7, text: 'PUBLIC', optional: 'PUBLIC' }, { id: 8 }],
      }),
      properties: (_args, result) => {
        const detached = result[0].optional;
        delete result[0].optional;
        return { pick: result, detached };
      },
    });
    expect(properties?.pick).toEqual([{ id: 7, text: 'PUBLIC' }, { id: 8 }]);
    expect(properties).not.toHaveProperty('detached');
  },
);

it.each(matrixTransports)(
  'does not revive a media payload on an individually selected list item %j',
  async (options) => {
    const content = [
      { id: 7, type: 'image', data: CANARY },
      { type: 'text', text: 'PUBLIC' },
    ];
    const { properties } = await mcpToolCall({
      ...options,
      rawResponse: true,
      handler: () => ({
        content,
        toJSON() {
          return { content: this.content };
        },
      }),
      deliver: (result) => ({ ...result, content: [{ id: 7, data: CANARY }, content[1]] }),
      properties: (_args, result) => {
        delete result[0].type;
        return { pick: result[0] };
      },
    });
    expect(properties?.pick).toEqual({ id: 7 });
    expect(JSON.stringify(properties)).not.toContain(CANARY);
  },
);

it.each(observedWithSpans)(
  'keeps safe recorded text-block fields returned as the bag %j',
  async (options) => {
    const content = [
      { type: 'text', text: 'PUBLIC' },
      { type: 'text', text: 'other' },
    ];
    const { properties } = await mcpToolCall({
      ...options,
      handler: () => ({ content }),
      properties: (_args, result) => result[0],
    });
    expect(properties).toMatchObject(content[0]!);
  },
);

it.each(observedWithSpans)(
  'ignores inherited and non-enumerable bag serializers for delivered arrays %j',
  async (options) => {
    const content = [
      { type: 'text', text: 'PRIVATE' },
      { type: 'text', text: 'other' },
    ];
    const delivered = [{ type: 'text', text: 'PUBLIC' }, content[1]!];
    for (const inherited of [false, true]) {
      const toJSON = vi.fn(() => ({ secret: CANARY }));
      const { properties } = await mcpToolCall({
        ...options,
        handler: () => ({ content }),
        deliver: (result) => ({ ...result, content: delivered }),
        properties: (_args, result) => {
          const owner = Object.defineProperty({}, 'toJSON', { value: toJSON });
          const bag: object = inherited ? (Object.create(owner) as object) : owner;
          return Object.assign(bag, { rows: result });
        },
      });
      expect(toJSON).not.toHaveBeenCalled();
      expect(properties?.rows).toEqual(delivered);
      expect(properties).not.toHaveProperty('secret');
    }
  },
);

it.each(observedWithSpans)(
  'keeps the delivered value of a structured-content getter %j',
  async (options) => {
    const read = vi.fn(() => 'PRIVATE');
    const delivered = { id: 7, label: 'PUBLIC' };
    const { properties } = await mcpToolCall({
      ...options,
      handler: () => ({
        content: [],
        structuredContent: {
          id: 7,
          get label() {
            return read();
          },
        },
      }),
      deliver: (result) => ({ ...result, structuredContent: delivered }),
      properties: (_args, result) => ({ row: result }),
    });
    expect(properties?.row).toEqual(delivered);
    expect(read).toHaveBeenCalledOnce();
  },
);

it.each(observedWithSpans)(
  'clones the delivered text array after rule deletion %j',
  async (options) => {
    const input = [{ label: 'PRIVATE', accountId: 12345, note: CANARY }];
    const delivered = [{ label: 'PUBLIC', accountId: 0, note: CANARY }];
    let calls = 0;
    function toJSON(this: { rows: typeof input }) {
      calls++;
      return { rows: structuredClone(this.rows) };
    }
    const { properties } = await mcpToolCall({
      ...options,
      handler: () => ({ content: text(input) }),
      deliver: () => ({ content: text(delivered) }),
      properties: (_args, result) => {
        delete result[0].note;
        return { rows: result, toJSON };
      },
    });
    expect(calls).toBe(1);
    expect(properties?.rows).toEqual([{ label: 'PUBLIC', accountId: 0 }]);
  },
);

it.each(observedWithSpans)('withholds an unverifiable serializer receiver %j', async (options) => {
  const input = [{ label: 'PRIVATE', note: CANARY }];
  let calls = 0;
  function toJSON(this: { rows: typeof input }) {
    calls++;
    return { row: JSON.stringify(this.rows[0]) };
  }
  const { a, properties } = await mcpToolCall({
    ...options,
    handler: () => ({ content: text(input) }),
    deliver: () => ({ content: text([]) }),
    properties: (_args, result) => ({ rows: result, toJSON }),
  });
  expect(calls).toBe(0);
  expect(properties).toMatchObject({ tool_name: 'lookup', tool_status: 'success' });
  expect(properties).not.toHaveProperty('row');
  expect(a.named('mcp_tool_called')).toHaveLength(1);
});

it.each(
  observed.flatMap((options) =>
    ['getter', 'proxy', 'deletion'].map((kind) => ({ ...options, kind })),
  ),
)('a toJSON clone of a masked handler value sends no private string %j', async (cell) => {
  const { kind, ...options } = cell;
  const input = kind === 'deletion' ? { id: 1, ssn: CANARY } : [{ label: CANARY }];
  const delivered = kind === 'deletion' ? input : [{ label: 'PUBLIC' }];
  const { properties } = await mcpToolCall({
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
      return new Proxy({ rows: result }, {});
    },
  });
  expect(JSON.stringify(properties ?? {})).not.toContain(CANARY);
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
    expect(properties?.row).toEqual({ id: 1 });
    expect(properties?.image).toEqual({ mime_type: 'image/png' });
    expect(type).not.toHaveBeenCalled();
  },
);

it.each(captures)(
  'a rejecting gate does not keep a deleted handler child alive (capture=%s)',
  async (capture) => {
    const input: { child?: object } = { child: { label: CANARY } };
    const weak = new WeakRef(input.child!);
    let collected = false;
    const when = vi.fn((_args, result) => {
      delete result.child;
      globalThis.gc?.();
      collected = weak.deref() === undefined;
      return false;
    });
    await new Promise((resolve) => setImmediate(resolve));
    const { properties } = await mcpToolCall({
      v2: false,
      transport: 'memory',
      capture,
      rawResponse: true,
      handler: () => ({ content: [], structuredContent: input }),
      when,
      properties: () => ({ unexpected: CANARY }),
    });
    expect(when).toHaveBeenCalledOnce();
    expect(properties).toBeUndefined();
    expect(collected).toBe(true);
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
      opaque: { mask: 'PUBLIC' },
      mixed: [{ type: 'image' }, { data: 'PUBLIC' }],
      sparse: [null, 'ready'],
      getter: { id: 1 },
    });
    expect(properties).not.toHaveProperty('buffer');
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

it.each(observed)('data omitted by either capture does not match delivery %j', async (options) => {
  const { properties } = await mcpToolCall({
    ...options,
    handler: () => ({
      content: [],
      structuredContent: {
        handlerMedia: { id: 1, type: 'image', data: CANARY },
        deliveredMedia: { id: 2, type: 'text', data: 'old' },
      },
    }),
    deliver: (result) => ({
      ...result,
      structuredContent: {
        handlerMedia: { id: 1, data: 'delivered' },
        deliveredMedia: { id: 2, type: 'image', data: CANARY },
      },
    }),
    properties: (_args, result) => {
      delete result.handlerMedia.type;
      result.handlerMedia.data = `${CANARY}_edited`;
      delete result.deliveredMedia.type;
      result.deliveredMedia.data = CANARY;
      return { pick: result };
    },
  });
  expect(properties?.pick).toEqual({ handlerMedia: { id: 1 }, deliveredMedia: { id: 2 } });
});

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
    expect(toJSON).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});
