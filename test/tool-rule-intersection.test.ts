/* eslint-disable @typescript-eslint/no-explicit-any -- rules reshape live values */
import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { aiInteraction } from '../src/index.ts';
import { setup } from './helpers.ts';
import { directToolReport } from './tool-rule-properties-driver.ts';

vi.mock('node:crypto', { spy: true });

const modes = [false, true].flatMap((capture) =>
  [false, true].map((spans) => ({ capture, spans })),
);
const media = () => ({ type: 'image', data: Buffer.from('PRIVATE') });

const orderCases = [
  { name: 'remove first', order: [1, 2] },
  { name: 'remove middle', order: [0, 2] },
  { name: 'swap', order: [1, 0, 2] },
  { name: 'reverse', order: [2, 1, 0] },
  { name: 'shallow copies', order: [2, 0], copy: 'shallow' },
  { name: 'equal copies', order: [2, 0], copy: 'deep' },
  { name: 'nested lists', order: [1, 2, 0], copy: 'lists' },
  { name: 'swap and mask', order: [1, 0, 2], mask: true },
];

it.each(modes.flatMap((mode) => orderCases.map((entry) => ({ ...mode, ...entry }))))(
  'A: keeps surviving rows in live order ($name, capture=$capture, spans=$spans)',
  async ({ order, copy, mask, ...mode }) => {
    const rows = [
      { id: 'a', bbox: [10, 5, 90, 50] },
      { id: 'b', bbox: [10, 20, 90, 120] },
      { id: 'c', bbox: [1, 2, 3, 4] },
    ];
    const source: Array<number[] | (typeof rows)[number]> =
      copy === 'lists' ? rows.map(({ bbox }) => bbox) : rows;
    const args = { media: media(), rows: source };
    const expected = order.map((index) =>
      mask && index === 1 ? { bbox: rows[index]!.bbox } : structuredClone(source[index]),
    );
    const { properties } = await directToolReport({
      ...mode,
      args,
      result: {},
      separateResult: true,
      properties: () => {
        const reordered = order.map((index) => source[index]!);
        if (mask) rows[1]!.id = '[REDACTED]';
        args.rows =
          copy === 'deep'
            ? structuredClone(reordered)
            : copy === 'shallow'
              ? reordered.map((row) => (Array.isArray(row) ? row : { ...row }))
              : reordered;
        return { picked: args };
      },
    });
    expect(properties?.picked).toEqual({ media: { type: 'image' }, rows: expected });
  },
);

it.each(
  modes.flatMap((mode) =>
    [false, true].flatMap((payload) =>
      ['[REDACTED]', null, 0, 'S***T', { whole: '[REDACTED]' }].map((mask) => ({
        ...mode,
        payload,
        mask,
      })),
    ),
  ),
)('B/C: verifies masks only beside payloads %j', async ({ payload, mask, ...mode }) => {
  const args = { ...(payload && { media: media() }), u: { email: 'SECRET', k: 1 } };
  const edited = typeof mask === 'object' && mask ? mask.whole : { email: mask, k: 1 };
  const { properties } = await directToolReport({
    ...mode,
    args,
    result: {},
    separateResult: true,
    properties: (live) => {
      live.u = edited;
      return { picked: live };
    },
  });
  expect(properties?.picked).toEqual(
    payload
      ? { media: { type: 'image' }, ...(typeof edited === 'object' && { u: { k: 1 } }) }
      : { u: edited },
  );
});

it.each(modes.flatMap((mode) => [false, true].map((reverse) => ({ ...mode, reverse }))))(
  'D: serializes the direct selection independently of key order %j',
  async ({ reverse, ...mode }) => {
    const args = { media: media(), user: { field: 'PUBLIC' } };
    const toJSON = vi.fn(() => 'MASKED');
    const { properties } = await directToolReport({
      ...mode,
      args,
      result: {},
      separateResult: true,
      properties: (live) => {
        live.user = { field: 'PRIVATE', toJSON };
        return reverse ? { user: live.user, picked: live } : { picked: live, user: live.user };
      },
    });
    expect(properties?.user).toBe('MASKED');
    expect(JSON.stringify(properties)).not.toContain('PRIVATE');
    expect(toJSON).toHaveBeenCalledTimes(1);
  },
);

it.each(modes.flatMap((mode) => [false, true].map((unchanged) => ({ ...mode, unchanged }))))(
  'E: strips a payload beside an added marker before verification %j',
  async ({ unchanged, ...mode }) => {
    const { properties } = await directToolReport({
      ...mode,
      args: { media: { type: 'image', data: Buffer.from('OTHER') }, blob: { data: 'public-data' } },
      result: {},
      separateResult: true,
      properties: (live) => {
        Object.assign(
          live.blob,
          unchanged ? { mime_type: undefined } : { mime_type: 'image/png', data: 'REPLACED' },
        );
        return { picked: live };
      },
    });
    expect(properties?.picked).toEqual({ media: { type: 'image' }, blob: {} });
  },
);

it.each(modes)('F: rejects cloned numeric payload in a combined report %j', async (mode) => {
  const { properties } = await directToolReport({
    ...mode,
    args: { media: { type: 'image', data: [...Buffer.from('PRIVATE')] } },
    result: {},
    properties: (live) => {
      live.media = structuredClone({ data: live.media.data });
      return { picked: live };
    },
  });
  expect(properties?.picked).toEqual({ media: {} });
});

it.each(modes)('G: strips fresh media with a captured serialized marker %j', async (mode) => {
  let format = 'image/png';
  const toJSON = vi.fn(() => format);
  const { properties } = await directToolReport({
    ...mode,
    args: { media: media(), fmt: { toJSON } },
    result: {},
    separateResult: true,
    properties: (live) => {
      format = 'image/jpeg';
      return { fresh: { mime_type: live.fmt, data: 'UFJJVkFURQ==' } };
    },
  });
  expect(properties?.fresh).not.toHaveProperty('data');
});

it.each(modes)('H: does not hash repeated payloads before rejecting a rule %j', async (mode) => {
  const payload = { type: 'image', data: 'x'.repeat(1024 * 1024) };
  const calls = vi.mocked(createHash);
  calls.mockClear();
  const when = vi.fn(() => false);
  const properties = vi.fn();
  await directToolReport({
    ...mode,
    args: { photos: Array.from({ length: 1024 }, () => payload) },
    result: {},
    separateResult: true,
    when,
    properties,
  });
  expect(when).toHaveBeenCalledOnce();
  expect(calls).not.toHaveBeenCalled();
  expect(properties).not.toHaveBeenCalled();
});

it.each(modes)('honors Map deletions without guarding the payload-free result %j', async (mode) => {
  const row = new Map([
    ['removed', 'SECRET'],
    ['masked', 'SECRET'],
    ['kept', 'PUBLIC'],
  ]);
  const result = { status: 'original' };
  const { properties } = await directToolReport({
    ...mode,
    args: { media: media(), row, list: [null, 1] },
    result,
    separateResult: true,
    properties: (args) => {
      row.delete('removed');
      row.set('masked', '[REDACTED]');
      args.list = [undefined, 1];
      result.status = 'changed';
      return { picked: args, result_pick: result };
    },
  });
  expect(properties?.picked).toEqual({
    media: { type: 'image' },
    row: { kept: 'PUBLIC' },
    list: [1],
  });
  expect(properties?.result_pick).toEqual({ status: 'changed' });
});

it.each(modes)(
  'verifies a root against its first snapshot when reported again %j',
  async (mode) => {
    const args = { photo: 'data:image/png;base64,PRIVATE', label: 'PUBLIC' };
    const { properties } = await directToolReport({
      ...mode,
      args,
      result: args,
      separateResult: true,
      beforeResult: () => {
        args.photo = 'PRIVATE';
      },
      properties: (live) => ({ picked: live }),
    });
    expect(properties?.picked).toEqual({ label: 'PUBLIC' });
  },
);

it.each(modes)('sends the preview of a directly selected data URI %j', async (mode) => {
  const { properties } = await directToolReport({
    ...mode,
    args: { uri: 'data:image/png;base64,PRIVATE' },
    result: {},
    separateResult: true,
    properties: (live) => ({
      whole: live.uri,
      nested: { list: [live.uri] },
      payload: live.uri.slice(22),
    }),
  });
  expect(properties).toMatchObject({
    whole: 'data:image/png',
    nested: { list: ['data:image/png'] },
  });
  expect(properties).not.toHaveProperty('payload');
});

const SECRET = 'PRIVATE_PAYLOAD';
const values = [
  { value: 'payload', write: (data: string) => data },
  { value: 'clone', write: (data: string) => Buffer.from(data).toString() },
  { value: 'fragment', write: (data: string) => data.slice(2) },
  { value: 'mask', write: () => '***' },
  { value: 'number', write: (data: string) => data.length },
];
const row = () => ({ label: 'PUBLIC', keep: 1 });
const image = (data = SECRET) => ({ type: 'image', data });
const marker = { type: 'image' };
const shapes = [
  {
    shape: 'object',
    make: () => ({ user: row() }),
    at: (a: any) => a.user,
    pick: (a: any) => a.user,
    sent: (kept: object) => kept,
  },
  {
    shape: 'list',
    make: () => ({ tags: ['PUBLIC', 'KEEP'] }),
    at: (a: any) => a.tags,
    pick: (a: any) => a.tags,
    sent: () => ['KEEP'],
  },
  {
    shape: 'row in a list',
    make: () => ({ rows: [row(), row()] }),
    at: (a: any) => a.rows[1],
    pick: (a: any) => a.rows[1],
    sent: (kept: object) => kept,
  },
  {
    shape: 'fresh container',
    make: () => ({ user: row() }),
    at: (a: any) => a.user,
    pick: (a: any) => ({ inner: a.user }),
    sent: (kept: object) => ({ inner: kept }),
  },
  {
    shape: 'sliced list',
    make: () => ({ rows: [row(), row()] }),
    at: (a: any) => a.rows[1],
    pick: (a: any) => a.rows.slice(1),
    sent: (kept: object) => [kept],
  },
];
const places = ['none', 'elsewhere', 'same object', 'after a large image'];

it.each(
  modes.flatMap((mode) =>
    shapes.flatMap((entry) =>
      values.flatMap((edited) =>
        places.flatMap((place) =>
          ['app', 'rule'].flatMap((who) =>
            ['args', 'result'].map((route) => ({
              ...mode,
              ...entry,
              ...edited,
              place,
              who,
              route,
            })),
          ),
        ),
      ),
    ),
  ),
)(
  'N: intersects a nested selection ($shape, $value, $place, $who, $route, capture=$capture, spans=$spans)',
  async ({ shape, make, at, pick, sent, place, who, route, capture, spans, ...entry }) => {
    const data: any = {
      ...(place === 'after a large image' && { first: image('X'.repeat(99_999)) }),
      ...make(),
      ...(place !== 'none' && place !== 'same object' && { media: image() }),
    };
    if (place === 'same object') {
      const target = at(data);
      if (Array.isArray(target)) target.push(image());
      else target.media = image();
    }
    const value = entry.write(SECRET);
    const edit = () => {
      const target = at(data);
      if (Array.isArray(target)) target[0] = value;
      else {
        target.label = value;
        delete target.keep;
      }
    };
    const { properties } = await directToolReport({
      capture,
      spans,
      args: route === 'args' ? data : {},
      result: route === 'result' ? data : {},
      separateResult: true,
      beforeResult: () => {
        if (who === 'app' && route === 'args') edit();
      },
      when: () => {
        if (who === 'app' && route === 'result') edit();
        return true;
      },
      properties: (args, result) => {
        if (who === 'rule') edit();
        return { picked: pick(route === 'args' ? args : result) };
      },
    });
    const same = place === 'same object';
    const kept = same ? { media: marker } : {};
    let expected: unknown = sent(kept);
    if (shape === 'list' && same) expected = ['KEEP', marker];
    if (place === 'none') {
      // No payload: the live values are sent, edits included.
      const live = structuredClone(data);
      expected = pick(live);
    }
    expect(properties?.picked).toEqual(expected);
  },
);

it.each(modes)('O: verifies a nested selection after collection %j', async (mode) => {
  const a = setup({
    captureContent: { default: mode.capture, spans: mode.spans },
    eventRules: {
      tools: { lookup: { event: 'looked_up', properties: (args: any) => ({ picked: args.row }) } },
    },
  });
  const data = { row: { label: 'PUBLIC' }, media: image({ secret: SECRET } as never) };
  await aiInteraction({ userId: 'u' }, async (interaction) => {
    interaction.recordToolCall(1, [{ id: 't', name: 'lookup', args: data }]);
    data.row.label = (data.media.data as unknown as { secret: string }).secret;
    data.media = image();
    // A turn between the reports, so a weakly held payload can be collected.
    await new Promise<void>((resolve) => setImmediate(resolve));
    global.gc!();
    interaction.recordToolResult('t', { result: {}, error: false });
  });
  expect(a.named('looked_up')[0]?.properties.picked).toEqual({});
});

it.each(modes)('P: never sends a container from inside a payload %j', async (mode) => {
  const { properties } = await directToolReport({
    ...mode,
    args: { media: image({ inner: { secret: SECRET }, list: [SECRET] } as never) },
    result: {},
    separateResult: true,
    properties: (args) => ({ a: args.media.data.inner, b: args.media.data.list }),
  });
  expect(JSON.stringify(properties)).not.toContain(SECRET);
});

it.each(modes)('Q: verifies a shared container against the arguments %j', async (mode) => {
  const shared = { label: 'PUBLIC' };
  const { properties } = await directToolReport({
    ...mode,
    args: { shared, media: image() },
    result: { shared },
    separateResult: true,
    beforeResult: () => {
      shared.label = SECRET.slice(2);
    },
    properties: (_args, result) => ({ picked: result.shared }),
  });
  expect(properties?.picked).toEqual({});
});

const holders = [
  {
    holder: 'class instance',
    wrap: (v: unknown) =>
      new (class Box {
        inner = v;
      })(),
    open: (h: any) => h.inner,
  },
  {
    holder: 'Map',
    wrap: (v: unknown) => new Map([['inner', v]]),
    open: (h: any) => h.get('inner'),
  },
  {
    holder: 'null prototype',
    wrap: (v: unknown) => Object.assign(Object.create(null) as object, { inner: v }),
    open: (h: any) => h.inner,
  },
  {
    holder: 'toJSON object',
    wrap: (v: unknown) => ({ inner: v, toJSON: () => ({ shown: v }) }),
    open: (h: any) => h.inner,
  },
];

it.each(
  modes.flatMap((mode) =>
    holders.flatMap((entry) =>
      ['args', 'result', 'both'].map((payload) => ({ ...mode, ...entry, payload })),
    ),
  ),
)(
  'R: verifies a container inside a typed holder ($holder, payload in $payload, capture=$capture, spans=$spans)',
  async ({ wrap, open, payload, capture, spans }) => {
    const inner = row();
    const box = wrap(inner);
    const { properties } = await directToolReport({
      capture,
      spans,
      args: { box, ...(payload !== 'result' && { media: image() }) },
      result: { box, ...(payload !== 'args' && { media: image() }) },
      separateResult: true,
      beforeResult: () => {
        inner.label = SECRET;
      },
      properties: (args, result) => ({
        fromArgs: open(args.box),
        fromResult: open(result.box),
      }),
    });
    expect(properties?.fromArgs).toEqual({ keep: 1 });
    expect(properties?.fromResult).toEqual({ keep: 1 });
  },
);

const deep = (value: unknown, levels: number): unknown =>
  levels ? { next: deep(value, levels - 1) } : value;
const dig = (value: any, levels: number): any => (levels ? dig(value.next, levels - 1) : value);
const big = () => Array<string>(100_000).fill('p');
const cuts = [
  { cut: 'depth', make: (v: unknown) => deep(v, 70), open: (t: any) => dig(t, 70) },
  { cut: 'the depth edge', make: (v: unknown) => deep(v, 63), open: (t: any) => dig(t, 63) },
  {
    cut: 'node limit',
    make: (v: unknown) => ({ big: big(), tail: { v } }),
    open: (t: any) => t.tail.v,
  },
  {
    cut: 'node limit, in a Map',
    make: (v: unknown) => ({ big: big(), tail: new Map([['v', v]]) }),
    open: (t: any) => t.tail.get('v'),
  },
  {
    cut: 'node limit, behind a Proxy',
    make: (v: unknown) => ({ big: big(), tail: new Proxy({ v }, {}) }),
    open: (t: any) => t.tail.v,
  },
  {
    cut: 'node limit, behind an accessor',
    make: (v: unknown) => ({
      big: big(),
      get tail() {
        return v;
      },
    }),
    open: (t: any) => t.tail,
  },
];

it.each(
  modes.flatMap((mode) =>
    cuts.flatMap((entry) =>
      ['app', 'rule', 'detached in when'].flatMap((who) =>
        ['args', 'result'].map((route) => ({ ...mode, ...entry, who, route })),
      ),
    ),
  ),
)(
  'S: omits a container cut from the snapshot ($cut, $who, $route, capture=$capture, spans=$spans)',
  async ({ make, open, who, route, capture, spans }) => {
    const inner = row();
    const data: any = { media: image(), tree: make(inner) };
    const edit = () => {
      inner.label = SECRET;
    };
    let found: unknown;
    const { properties } = await directToolReport({
      capture,
      spans,
      args: route === 'args' ? data : {},
      result: route === 'result' ? data : {},
      separateResult: true,
      beforeResult: () => {
        if (who === 'app' && route === 'args') edit();
      },
      when: (args, result) => {
        if (who === 'app' && route === 'result') edit();
        if (who === 'detached in when') {
          const live = route === 'args' ? args : result;
          found = open(live.tree);
          delete live.tree;
          edit();
        }
        return true;
      },
      properties: (args, result) => {
        const value = found ?? open((route === 'args' ? args : result).tree);
        if (who === 'rule') edit();
        return { picked: value, wrapped: { value, note: 'x' }, scalar: 1 };
      },
    });
    expect(properties?.scalar).toBe(1);
    expect(properties).not.toHaveProperty('picked');
    expect(properties).not.toHaveProperty('wrapped');
  },
);

it.each(modes)('T: keeps verified containers after a cut %j', async (mode) => {
  const args = { media: image(), user: row(), big: big(), tail: row() };
  const { properties } = await directToolReport({
    ...mode,
    args,
    result: {},
    separateResult: true,
    properties: (live) => ({
      user: live.user,
      built: { note: 'x', user: live.user, list: [live.user, 'x'] },
    }),
  });
  expect(properties?.user).toEqual(row());
  expect(properties?.built).toEqual({ user: row(), list: [row()] });
});

it.each(modes)('U: keeps rule-built values after a large image without a cut %j', async (mode) => {
  const args = { first: image('X'.repeat(99_999)), media: image(), user: row() };
  const { properties } = await directToolReport({
    ...mode,
    args,
    result: {},
    separateResult: true,
    properties: (live) => {
      live.user.label = SECRET;
      return { built: { note: 'x', user: live.user } };
    },
  });
  expect(properties?.built).toEqual({ note: 'x', user: { keep: 1 } });
});

const typed = [
  {
    type: 'class instance',
    make: () =>
      new (class Box {
        label = 'PUBLIC';
        keep = 1;
      })(),
  },
  { type: 'Map', make: () => new Map(Object.entries(row())) },
  { type: 'null prototype', make: () => Object.assign(Object.create(null) as object, row()) },
];

it.each(modes.flatMap((mode) => typed.map((entry) => ({ ...mode, ...entry }))))(
  'V: never sends payload text written into a typed object ($type, capture=$capture, spans=$spans)',
  async ({ make, capture, spans }) => {
    const box: any = make();
    const { properties } = await directToolReport({
      capture,
      spans,
      args: { media: image(), box },
      result: {},
      separateResult: true,
      beforeResult: () => {
        if (box instanceof Map) box.set('label', SECRET);
        else box.label = SECRET;
      },
      properties: (args) => ({ picked: args.box }),
    });
    expect(JSON.stringify(properties)).not.toContain(SECRET);
    expect(properties?.picked).toMatchObject({ keep: 1 });
  },
);

const proxied = [
  { holder: 'image', make: () => image(), read: (m: any) => m.data, sent: marker },
  { holder: 'list', make: () => [image(), 1], read: (m: any) => m[0].data, sent: [marker, 1] },
  {
    holder: 'data URI',
    make: () => ({ uri: `data:image/png;base64,${SECRET}` }),
    read: (m: any) => m.uri.slice(22),
    sent: { uri: 'data:image/png' },
  },
  {
    holder: 'bytes',
    make: () => ({ raw: Buffer.from(SECRET) }),
    read: (m: any) => m.raw.toString(),
    sent: {},
  },
];

it.each(
  modes.flatMap((mode) =>
    proxied.flatMap((entry) =>
      ['app', 'rule'].flatMap((who) =>
        [false, true].map((separateResult) => ({ ...mode, ...entry, who, separateResult })),
      ),
    ),
  ),
)(
  'W: finds a payload behind a Proxy ($holder, $who, separate=$separateResult, capture=$capture, spans=$spans)',
  async ({ make, read, sent, who, separateResult, capture, spans }) => {
    let armed = false;
    let traps = 0;
    const trap =
      (name: 'get' | 'ownKeys' | 'getPrototypeOf' | 'getOwnPropertyDescriptor') =>
      (...input: unknown[]) => {
        if (armed) traps++;
        return (Reflect[name] as (...input: unknown[]) => any)(...input);
      };
    const args = {
      row: row(),
      media: new Proxy<any>(make(), {
        get: trap('get'),
        ownKeys: trap('ownKeys'),
        getPrototypeOf: trap('getPrototypeOf'),
        getOwnPropertyDescriptor: trap('getOwnPropertyDescriptor'),
      }),
    };
    const { properties } = await directToolReport({
      capture,
      spans,
      args,
      result: {},
      separateResult,
      when: () => {
        if (who === 'app') args.row.label = read(args.media);
        return true;
      },
      properties: (live) => {
        if (who === 'rule') live.row.label = read(live.media);
        armed = true;
        return { row: live.row, whole: live, media: live.media };
      },
    });
    expect(properties).toMatchObject({ row: { keep: 1 }, media: sent });
    expect(properties?.whole).toEqual({ row: { keep: 1 }, media: sent });
    expect(JSON.stringify(properties)).not.toContain(SECRET);
    expect(traps).toBe(0);
  },
);

it.each(modes.flatMap((mode) => [{}, { type: 'Buffer', data: [1] }].map((v) => ({ ...mode, v }))))(
  'X: survives a Proxy revoked before its rule %j',
  async ({ v, ...mode }) => {
    const { proxy, revoke } = Proxy.revocable(v, {});
    const { properties } = await directToolReport({
      ...mode,
      args: { proxy, media: image() },
      result: {},
      when: () => {
        revoke();
        return true;
      },
      properties: () => ({ scalar: 1 }),
    });
    expect(properties?.scalar).toBe(1);
  },
);

it.each(modes)('X: leaves out a Proxy whose traps throw %j', async (mode) => {
  const trap = () => {
    throw new Error('trap');
  };
  const { properties } = await directToolReport({
    ...mode,
    args: { proxy: new Proxy({}, { getPrototypeOf: trap }), keep: 1 },
    result: {},
    properties: (args) => ({ picked: args }),
  });
  expect(properties?.picked).toEqual({ keep: 1 });
});

/** `photo` and `lookup` reported in one batch, in either order. */
async function batch(o: {
  capture: boolean;
  spans: boolean;
  reverse: boolean;
  separate: boolean;
  photo: unknown;
  lookup: unknown;
  properties: (args: any) => any;
}) {
  const a = setup({
    captureContent: { default: o.capture, spans: o.spans },
    eventRules: {
      tools: {
        photo: { event: 'photographed', when: () => false },
        lookup: { event: 'looked_up', properties: o.properties },
      },
    },
  });
  const outcome = { result: {}, error: false };
  const calls = [
    { id: 'p', name: 'photo', args: o.photo, ...(!o.separate && outcome) },
    { id: 'l', name: 'lookup', args: o.lookup, ...(!o.separate && outcome) },
  ];
  if (o.reverse) calls.reverse();
  await aiInteraction({ userId: 'u' }, (interaction) => {
    interaction.recordToolCall(2, calls);
    if (o.separate) for (const { id } of calls) interaction.recordToolResult(id, outcome);
  });
  return a.named('looked_up')[0]?.properties;
}
const batches = modes.flatMap((mode) =>
  [false, true].flatMap((reverse) =>
    [false, true].map((separate) => ({ ...mode, reverse, separate })),
  ),
);

it.each(
  batches.flatMap((mode) =>
    ['depth', 'size'].flatMap((cut) => [false, true].map((own) => ({ ...mode, cut, own }))),
  ),
)("Y: ignores another call's cut in the same batch %j", async ({ cut, own, ...mode }) => {
  const properties = await batch({
    ...mode,
    photo: { media: image(), tree: cut === 'depth' ? deep({ a: 1 }, 70) : big() },
    lookup: own ? { media: image('OTHER') } : {},
    properties: () => ({ info: { count: 2 }, tags: ['public'], count: 2 }),
  });
  expect(properties).toMatchObject({ info: { count: 2 }, tags: ['public'], count: 2 });
});

it.each(batches)('Y: applies a cut inside an object two calls share %j', async (mode) => {
  const tree = deep({ a: 1 }, 70);
  const properties = await batch({
    ...mode,
    photo: { tree },
    lookup: { media: image(), tree },
    properties: (args) => {
      const cut = dig(args.tree, 70);
      cut.a = args.media.data.slice(2);
      return { cut, scalar: 1 };
    },
  });
  expect(properties?.scalar).toBe(1);
  expect(properties).not.toHaveProperty('cut');
});

it.each(batches)("Z: sends a call's own edits beside another call's payload %j", async (mode) => {
  const properties = await batch({
    ...mode,
    photo: { media: image() },
    lookup: { list: [null, 1], user: { field: 'PUBLIC' } },
    properties: (args) => {
      args.list[0] = undefined;
      args.user.field = 'UNMASKED';
      args.user.toJSON = () => 'MASKED';
      return { picked: args };
    },
  });
  expect(properties?.picked).toEqual({ list: [null, 1], user: 'MASKED' });
});

it.each(modes)('Z: runs an added serializer in a payload-free result %j', async (mode) => {
  const { properties } = await directToolReport({
    ...mode,
    args: { media: image() },
    result: { user: { field: 'PUBLIC' } },
    properties: (_args, result) => {
      result.user.field = 'UNMASKED';
      result.user.toJSON = () => 'MASKED';
      return { picked: result };
    },
  });
  expect(properties?.picked).toEqual({ user: 'MASKED' });
});

it.each(
  modes.flatMap((mode) => [false, true].map((separateResult) => ({ ...mode, separateResult }))),
)('sends argument edits outside a container shared with an image result %j', async (mode) => {
  const shared = row();
  const { properties } = await directToolReport({
    ...mode,
    args: { label: 'public', shared },
    result: { shared, media: image() },
    properties: (args) => {
      args.label = 'new';
      return { picked: args };
    },
  });
  expect(properties?.picked).toEqual({ label: 'new', shared: row() });
});
