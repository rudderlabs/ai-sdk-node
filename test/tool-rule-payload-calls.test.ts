/* eslint-disable @typescript-eslint/no-explicit-any -- rules reshape live values */
import { expect, it, vi } from 'vitest';
import { withCallDetails } from '../src/core/interaction.ts';
import { aiInteraction, startInteraction } from '../src/index.ts';
import { setup } from './helpers.ts';
import { directToolReport } from './tool-rule-properties-driver.ts';

const modes = [false, true].flatMap((capture) =>
  [false, true].map((spans) => ({ capture, spans })),
);
const SECRET = 'PRIVATE_PAYLOAD';
const row = () => ({ label: 'PUBLIC', keep: 1 });
const image = (data: any = SECRET) => ({ type: 'image', data });
const marker = { type: 'image' };
const deep = (value: unknown, levels: number): unknown =>
  levels ? { next: deep(value, levels - 1) } : value;
const big = () => Array<string>(100_000).fill('p');

const payloads = [
  { payload: 'image', make: () => image(), sent: marker },
  { payload: 'object data', make: () => image({ inner: SECRET }), sent: marker },
  { payload: 'bytes', make: () => ({ raw: Buffer.from(SECRET) }), sent: {} },
  { payload: 'typed array', make: () => [new Uint8Array(2), 1], sent: [1] },
  { payload: 'JSON buffer', make: () => ({ b: { type: 'Buffer', data: [1, 2] } }), sent: {} },
  { payload: 'data URI', make: () => `data:image/png;base64,${SECRET}`, sent: 'data:image/png' },
  { payload: 'blob', make: () => new Blob([SECRET]), sent: {} },
  { payload: 'image in a Map', make: () => new Map([['m', image()]]), sent: { m: marker } },
  { payload: 'image in a Set', make: () => new Set([image()]), sent: [marker] },
  { payload: 'image from toJSON', make: () => ({ toJSON: () => image() }), sent: marker },
  { payload: 'no payload', make: () => 'plain', sent: 'plain' },
];
const edits: Record<string, (data: any) => void> = {
  mask: (data) => (data.user.label = '[REDACTED]'),
  delete: (data) => delete data.user.label,
  replace: (data) => (data.user = '[REDACTED]'),
  reorder: (data) => data.rows.reverse(),
  'drop an item': (data) => data.rows.shift(),
  add: (data) => (data.extra = 1),
  'add toJSON': (data) => (data.user.toJSON = () => 'MASKED'),
};

it.each(
  modes.flatMap((mode) =>
    payloads.flatMap((entry) =>
      Object.keys(edits).flatMap((edit) =>
        ['args', 'result'].flatMap((payloadIn) =>
          ['args', 'result'].flatMap((edited) =>
            [false, true].map((separateResult) => ({
              ...mode,
              ...entry,
              edit,
              payloadIn,
              edited,
              separateResult,
            })),
          ),
        ),
      ),
    ),
  ),
)(
  'sends saved copies when either field held a payload ($payload in $payloadIn, $edit in $edited, separate=$separateResult, capture=$capture, spans=$spans)',
  async ({ payload, make, sent, edit, payloadIn, edited, ...mode }) => {
    const fields = () => ({ user: row(), rows: [row(), { id: 2 }] });
    const data: any = { args: fields(), result: fields() };
    data[payloadIn].media = make();
    const { properties } = await directToolReport({
      ...mode,
      args: data.args,
      result: data.result,
      properties: (args, result) => {
        const live = edited === 'args' ? args : result;
        edits[edit]!(live);
        return { picked: live, user: live.user, built: { rows: live.rows } };
      },
    });
    const expected: any = { ...fields(), ...(payloadIn === edited && { media: sent }) };
    if (payload === 'no payload') {
      edits[edit]!(expected);
      if (edit === 'add toJSON') expected.user = 'MASKED';
    }
    expect(properties?.picked).toEqual(expected);
    // Replacing `user` leaves a string of the rule's own.
    expect(properties?.user).toEqual(edit === 'replace' ? '[REDACTED]' : expected.user);
    expect(properties?.built).toEqual({ rows: expected.rows });
    expect(JSON.stringify(properties)).not.toContain(SECRET);
  },
);

it.each(modes)('keeps a payload out of a media object cut by the size limit %j', async (mode) => {
  const media: any = { data: SECRET };
  for (let i = 0; i < 100_000; i++) media[`k${i}`] = 0;
  media.type = 'image';
  const { properties } = await directToolReport({
    ...mode,
    args: { user: row(), media },
    result: {},
    separateResult: true,
    properties: (args) => {
      args.user.label = '***';
      delete args.media.type;
      return { user: args.user, leaked: args.media.data === undefined };
    },
  });
  expect(properties).toMatchObject({ user: row(), leaked: false });
});

const latePhotos = [
  { shape: 'field', make: (photo: string): any => ({ photo, label: 'PUBLIC' }), key: 'photo' },
  { shape: 'list', make: (photo: string): any => [photo, 'PUBLIC'], key: 0 },
  {
    shape: 'nested list',
    make: (photo: string): any => ({ photo: [photo] }),
    key: 0,
    at: (value: any) => value.photo,
  },
];
it.each(
  modes.flatMap((mode) =>
    latePhotos.flatMap((entry) =>
      ['trim', 'none'].flatMap((act) =>
        ['args', 'result'].map((pick) => ({ ...mode, ...entry, act, pick })),
      ),
    ),
  ),
)(
  'sends the saved preview of a payload the result first shows ($shape, $act, $pick, capture=$capture, spans=$spans)',
  async ({ make, key, at = (value: any) => value, act, pick, ...mode }) => {
    const args = make(SECRET);
    const { properties } = await directToolReport({
      ...mode,
      args,
      result: args,
      separateResult: true,
      beforeResult: () => {
        at(args)[key] = `data:image/png;base64,${SECRET}`;
      },
      properties: (live, result) => {
        if (act === 'trim') at(live)[key] = at(live)[key].slice(22);
        return { picked: pick === 'args' ? live : result };
      },
    });
    expect(properties?.picked).toEqual(make('data:image/png'));
  },
);

it.each(modes)('masks beside a payload in new objects and own properties %j', async (mode) => {
  const { properties } = await directToolReport({
    ...mode,
    args: { media: image(), user: { email: 'a@b.test', name: 'Ada', ssn: '1' }, rows: [row()] },
    result: { ok: true },
    properties: ({ user, ...rest }) => ({
      user: { name: user.name, email: '***' },
      email: '***',
      rebuilt: { ...rest, user: { ...user, email: '***', ssn: undefined } },
    }),
  });
  expect(properties).toMatchObject({ user: { name: 'Ada', email: '***' }, email: '***' });
  expect(properties?.rebuilt).toEqual({
    media: marker,
    rows: [row()],
    user: { email: '***', name: 'Ada' },
  });
});

it.each(modes)('sends the preview of a directly selected data URI %j', async (mode) => {
  const { properties } = await directToolReport({
    ...mode,
    args: { uri: `data:image/png;base64,${SECRET}` },
    result: {},
    separateResult: true,
    properties: (live) => ({ whole: live.uri, nested: { list: [live.uri] } }),
  });
  expect(properties).toMatchObject({
    whole: 'data:image/png',
    nested: { list: ['data:image/png'] },
  });
});

it.each(modes)('runs no serializer a rule adds beside a payload %j', async (mode) => {
  const toJSON = vi.fn(() => 'MASKED');
  const { properties } = await directToolReport({
    ...mode,
    args: { media: image(), user: row() },
    result: {},
    properties: (args) => {
      args.user.toJSON = toJSON;
      return { user: args.user };
    },
  });
  expect(properties?.user).toEqual(row());
  expect(toJSON).not.toHaveBeenCalled();
});

it.each(modes)('strips a payload whose marker comes from a serializer %j', async (mode) => {
  const { properties } = await directToolReport({
    ...mode,
    args: { media: image(), fmt: { toJSON: () => 'image/png' } },
    result: {},
    separateResult: true,
    properties: (live) => ({ fresh: { mime_type: live.fmt, data: SECRET } }),
  });
  expect(properties?.fresh).toEqual({ mime_type: 'image/png' });
});

const limits: Record<string, () => unknown> = {
  depth: () => deep({ a: 1 }, 70),
  size: () => big(),
};
it.each(modes.flatMap((mode) => Object.keys(limits).map((cut) => ({ ...mode, cut }))))(
  'sends edits past a cut, and saved copies beside a payload %j',
  async ({ cut, ...mode }) => {
    for (const media of [undefined, image()]) {
      const { properties } = await directToolReport({
        ...mode,
        args: { ...(media && { media }), user: row(), tree: limits[cut]!() },
        result: {},
        properties: (live) => {
          live.user.label = '***';
          return { user: live.user, info: { count: 2 }, tags: ['public'] };
        },
      });
      expect(properties).toMatchObject({
        user: media ? row() : { label: '***', keep: 1 },
        info: { count: 2 },
        tags: ['public'],
      });
    }
  },
);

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
  'never sends payload text written into a typed object ($type, capture=$capture, spans=$spans)',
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
    expect(properties?.picked).toEqual(row());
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
  'finds a payload behind a Proxy ($holder, $who, separate=$separateResult, capture=$capture, spans=$spans)',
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
    expect(properties).toMatchObject({ row: row(), media: sent });
    expect(properties?.whole).toEqual({ row: row(), media: sent });
    expect(JSON.stringify(properties)).not.toContain(SECRET);
    // The byte check alone, as for any object.
    expect(traps).toBeLessThanOrEqual(2);
  },
);

it.each(modes.flatMap((mode) => [{}, { type: 'Buffer', data: [1] }].map((v) => ({ ...mode, v }))))(
  'survives a Proxy revoked before its rule %j',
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

it.each(modes)('leaves out a Proxy whose traps throw %j', async (mode) => {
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
  when?: (args: any) => boolean;
  photographed?: (args: any) => any;
  properties: (args: any) => any;
}) {
  const a = setup({
    captureContent: { default: o.capture, spans: o.spans },
    eventRules: {
      tools: {
        photo: {
          event: 'photographed',
          when: o.when ?? (() => !!o.photographed),
          properties: o.photographed,
        },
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
  return {
    photo: a.named('photographed')[0]?.properties,
    lookup: a.named('looked_up')[0]?.properties,
  };
}
const batches = modes.flatMap((mode) =>
  [false, true].flatMap((reverse) =>
    [false, true].map((separate) => ({ ...mode, reverse, separate })),
  ),
);

const mask = (args: any) => {
  args.user.label = '***';
  return { picked: args.user, info: { count: 2 }, tags: ['public'] };
};
it.each(
  batches.flatMap((mode) =>
    ['photo', 'lookup'].flatMap((media) =>
      ['none', ...Object.keys(limits)].flatMap((cut) =>
        ['photo', 'lookup'].flatMap((cutIn) =>
          [false, true].map((when) => ({ ...mode, media, cut, cutIn, when })),
        ),
      ),
    ),
  ),
)('ignores edits in a batch from its first payload on %j', async (o) => {
  const { media, cut, cutIn, when, ...mode } = o;
  const args = (name: string) => ({
    ...(media === name && { media: image() }),
    user: row(),
    ...(cut !== 'none' && cutIn === name && { tree: limits[cut]!() }),
  });
  const sent = await batch({
    ...mode,
    photo: args('photo'),
    lookup: args('lookup'),
    when: () => when,
    photographed: mask,
    properties: mask,
  });
  const expected = (name: string) => {
    // Results reported one by one come after the whole batch was captured.
    const first = mode.reverse ? 'lookup' : 'photo';
    const live = !mode.separate && name === first && media !== name;
    const picked = live ? { ...row(), label: '***' } : row();
    return { picked, info: { count: 2 }, tags: ['public'] };
  };
  expect(sent.lookup).toMatchObject(expected('lookup'));
  if (when) expect(sent.photo).toMatchObject(expected('photo'));
  else expect(sent.photo).toBeUndefined();
});

it.each(
  batches.flatMap((mode) => ['none', ...Object.keys(limits)].map((cut) => ({ ...mode, cut }))),
)('applies edits in a batch without a payload, cut or not %j', async ({ cut, ...mode }) => {
  const sent = await batch({
    ...mode,
    photo: { user: row(), ...(cut !== 'none' && { tree: limits[cut]!() }) },
    lookup: { user: row() },
    when: () => true,
    photographed: mask,
    properties: mask,
  });
  const edited = { picked: { label: '***', keep: 1 }, info: { count: 2 }, tags: ['public'] };
  expect(sent.photo).toMatchObject(edited);
  expect(sent.lookup).toMatchObject(edited);
});

const copies: Record<string, (args: any) => unknown> = {
  text: (args) => args.media.data,
  fragment: (args) => args.media.data.slice(3),
  bytes: (args) => args.bytes.toString().slice(3),
  object: (args) => ({ secret: args.media.data.slice(3) }),
};
it.each(
  batches.flatMap((mode) =>
    Object.keys(copies).flatMap((copy) =>
      ['when', 'rule'].flatMap((who) =>
        ['label', 'extra'].map((field) => ({ ...mode, copy, who, field })),
      ),
    ),
  ),
)(
  "never sends payload text another call's callback copied into a shared object %j",
  async ({ copy, who, field, ...mode }) => {
    const shared: any = row();
    const edit = (args: any) => {
      shared[field] = copies[copy]!(args);
    };
    const sent = await batch({
      ...mode,
      photo: { media: image(), bytes: Buffer.from(SECRET), shared },
      lookup: { shared },
      when: (args) => {
        if (who === 'when') edit(args);
        return who === 'rule';
      },
      photographed: (args) => {
        edit(args);
        return { shared };
      },
      properties: (args) => ({ picked: args, shared }),
    });
    expect(sent.lookup).toMatchObject({ picked: { shared: row() }, shared: row() });
    if (who === 'rule') expect(sent.photo?.shared).toEqual(row());
  },
);

const uncovered: Record<string, () => [any, (shared: any) => void]> = {
  marker: () => [{ type: 'image', data: SECRET, keep: 1 }, (shared) => delete shared.type],
  serializer: () => [
    { type: 'x', data: SECRET, toJSON: () => ({ masked: 1 }) },
    (shared) => delete shared.toJSON,
  ],
};
it.each(
  batches.flatMap((mode) =>
    Object.keys(uncovered).flatMap((name) =>
      ['when', 'rule'].map((who) => ({ ...mode, name, who })),
    ),
  ),
)("never sends a payload another call's callback uncovered %j", async ({ name, who, ...mode }) => {
  const [shared, uncover] = uncovered[name]!();
  const sent = await batch({
    ...mode,
    photo: { media: image(), shared },
    lookup: { shared },
    when: () => {
      if (who === 'when') uncover(shared);
      return who === 'rule';
    },
    photographed: () => {
      uncover(shared);
      return {};
    },
    properties: (args) => ({ picked: args, ...args }),
  });
  expect(JSON.stringify(sent)).not.toContain(SECRET.slice(3));
});

it.each(modes)('reads later calls of a batch only after the first rule ran %j', async (mode) => {
  const order: string[] = [];
  const serialized = (name: string) => ({
    toJSON: () => {
      order.push(name);
      return { name };
    },
  });
  const sent = await batch({
    ...mode,
    reverse: true,
    separate: false,
    photo: { value: serialized('photo') },
    lookup: { value: serialized('lookup') },
    when: () => !!order.push('when photo'),
    photographed: (args) => ({ picked: args }),
    properties: (args) => {
      order.push('rule lookup');
      return { picked: args };
    },
  });
  expect(order).toEqual(['lookup', 'rule lookup', 'photo', 'when photo']);
  expect(sent.lookup?.picked).toEqual({ value: { name: 'lookup' } });
  expect(sent.photo?.picked).toEqual({ value: { name: 'photo' } });
});

/** Two calls recorded together or apart; `settle` reports each call's result. */
function twoCalls(o: {
  capture: boolean;
  spans: boolean;
  together: boolean;
  first: unknown;
  second: unknown;
  firstRule: (args: any, result: any) => any;
  secondRule: (args: any, result: any) => any;
  settle: (report: (id: 'first' | 'second', result?: unknown) => void) => void;
}) {
  const a = setup({
    captureContent: { default: o.capture, spans: o.spans },
    eventRules: {
      tools: {
        first: { event: 'first_done', properties: o.firstRule },
        second: { event: 'second_done', properties: o.secondRule },
      },
    },
  });
  const interaction = startInteraction({ userId: 'u' });
  const calls = [
    { id: 'first', name: 'first', args: o.first },
    { id: 'second', name: 'second', args: o.second },
  ];
  if (o.together) interaction.recordToolCall(2, calls);
  else for (const call of calls) interaction.recordToolCall(1, [call]);
  o.settle((id, result = {}) => interaction.recordToolResult(id, { result, error: false }));
  interaction.end();
  return {
    first: a.named('first_done')[0]?.properties,
    second: a.named('second_done')[0]?.properties,
  };
}
const shapes = modes.flatMap((mode) =>
  [false, true].flatMap((together) =>
    [false, true].map((secondFirst) => ({ ...mode, together, secondFirst })),
  ),
);

it.each(shapes)(
  "strips an image added to a shared object and reported as another call's result %j",
  ({ secondFirst, ...mode }) => {
    const shared: any = row();
    const { second } = twoCalls({
      ...mode,
      first: { id: 1 },
      second: { shared },
      firstRule: (_args, result) => {
        delete result.image.type;
        return {};
      },
      secondRule: (args) => ({ picked: args.shared, whole: args }),
      settle: (report) => {
        shared.image = image();
        if (secondFirst) report('second');
        report('first', shared);
        if (!secondFirst) report('second');
      },
    });
    expect(second?.whole).toEqual({ shared: row() });
    // A batch shares its saved copies, so a later report of `shared` is the one sent.
    const recaptured = mode.together && !secondFirst;
    expect(second?.picked).toEqual(recaptured ? { ...row(), image: marker } : row());
  },
);

it.each(shapes)(
  "sends no image text another call's rule copied into a shared object %j",
  ({ secondFirst, ...mode }) => {
    const shared: any = row();
    const { second } = twoCalls({
      ...mode,
      first: { image: image(), shared },
      second: { shared },
      firstRule: (args) => {
        args.shared.copy = args.image.data;
        return {};
      },
      secondRule: (args) => ({ picked: args.shared, whole: args }),
      settle: (report) => {
        if (secondFirst) report('second');
        report('first');
        if (!secondFirst) report('second');
      },
    });
    expect(second?.picked).toEqual(row());
    expect(second?.whole).toEqual({ shared: row() });
  },
);

it.each(modes.flatMap((mode) => ['args', 'result'].map((holder) => ({ ...mode, holder }))))(
  'withholds an image added after the call was recorded %j',
  async ({ holder, ...mode }) => {
    const shared: any = row();
    const pick = (args: any, result: any) => (holder === 'args' ? args : result);
    const { properties } = await directToolReport({
      ...mode,
      args: holder === 'args' ? { shared } : {},
      result: holder === 'result' ? { shared } : 'done',
      separateResult: true,
      beforeResult: () => {
        if (holder === 'args') shared.photo = image();
      },
      when: () => {
        if (holder === 'result') shared.photo = image();
        return true;
      },
      properties: (args, result) => {
        delete shared.photo.type;
        return { picked: pick(args, result).shared, whole: pick(args, result) };
      },
    });
    expect(properties?.picked).toEqual(row());
    expect(properties?.whole).toEqual({ shared: row() });
  },
);

it.each(shapes)(
  'withholds an image added to an object two recorded calls share %j',
  ({ secondFirst, ...mode }) => {
    const shared: any = row();
    const rule = (args: any) => {
      delete args.shared.photo.type;
      return { picked: args.shared, whole: args };
    };
    const sent = twoCalls({
      ...mode,
      first: { shared },
      second: { shared },
      firstRule: rule,
      secondRule: rule,
      settle: (report) => {
        shared.photo = image();
        report(secondFirst ? 'second' : 'first');
        report(secondFirst ? 'first' : 'second');
      },
    });
    for (const properties of [sent.first, sent.second])
      expect(properties).toMatchObject({ picked: row(), whole: { shared: row() } });
    expect(JSON.stringify(sent)).not.toContain(SECRET);
  },
);

it.each(modes.flatMap((mode) => ['rejects', 'throws'].map((how) => ({ ...mode, how }))))(
  'withholds an image a rejected call held after it was recorded %j',
  ({ how, ...mode }) => {
    const a = setup({
      captureContent: { default: mode.capture, spans: mode.spans },
      eventRules: {
        tools: {
          photo: {
            event: 'photographed',
            when: () => {
              if (how === 'throws') throw new Error('rule failed');
              return false;
            },
          },
          lookup: { event: 'looked_up', properties: (args: any) => ({ picked: args.shared }) },
        },
      },
    });
    const shared: any = row();
    const interaction = startInteraction({ userId: 'u' });
    for (const [id, name] of [
      ['p', 'photo'],
      ['l', 'lookup'],
    ])
      interaction.recordToolCall(1, [{ id, name, args: { shared } }]);
    shared.photo = image();
    interaction.recordToolResult('p', { result: {}, error: false });
    delete shared.photo.type;
    interaction.recordToolResult('l', { result: {}, error: false });
    interaction.end();
    expect(a.named('photographed')).toHaveLength(0);
    expect(a.named('looked_up')[0]?.properties.picked).toEqual(row());
  },
);

it.each(modes)('looks for a late payload without running app code %j', async (mode) => {
  const ran = vi.fn();
  const run = (): any => {
    ran();
    return image();
  };
  const traps = Object.fromEntries(
    ['get', 'ownKeys', 'getPrototypeOf', 'getOwnPropertyDescriptor', 'has'].map((name) => [
      name,
      (...input: unknown[]) => {
        ran();
        return (Reflect as any)[name](...input);
      },
    ]),
  );
  const args: any = { user: row() };
  const { properties } = await directToolReport({
    ...mode,
    args,
    result: {},
    separateResult: true,
    beforeResult: () => {
      Object.defineProperty(args, 'getter', { get: run, enumerable: true });
      args.proxy = new Proxy(image(), traps);
      args.serializer = { toJSON: run };
      args.iterable = { [Symbol.iterator]: run };
      args.box = new (class Box {
        get photo() {
          return run();
        }
      })();
      args.pairs = new (class extends Map<string, string> {
        override forEach = run;
        override entries = run;
      })([['photo', 'none']]);
    },
    properties: (live) => {
      live.user.label = '***';
      return { picked: live.user };
    },
  });
  expect(ran).not.toHaveBeenCalled();
  // What it cannot look into does not count as a payload, so the edit is sent.
  expect(properties?.picked).toEqual({ ...row(), label: '***' });
});

it.each(modes.flatMap((mode) => ['when', 'properties'].map((who) => ({ ...mode, who }))))(
  'withholds an image defined late at a non-enumerable index %j',
  async ({ who, ...mode }) => {
    const photos: any[] = [];
    const ran = vi.fn();
    const drop = (from: string) => {
      if (from === who) delete photos[0].type;
      return true;
    };
    const { properties } = await directToolReport({
      ...mode,
      args: { photos },
      result: 'done',
      separateResult: true,
      beforeResult: () => {
        Object.defineProperty(photos, 0, { value: image() });
        Object.defineProperty(photos, 1, { get: ran, configurable: true });
      },
      when: () => {
        expect(ran).not.toHaveBeenCalled();
        photos.length = 1;
        return drop('when');
      },
      properties: () => {
        drop('properties');
        return { picked: photos };
      },
    });
    expect(ran).not.toHaveBeenCalled();
    expect(properties?.picked).toEqual([]);
  },
);

it.each(modes.flatMap((mode) => ['when', 'properties'].map((who) => ({ ...mode, who }))))(
  'withholds an image added late as a named list property %j',
  async ({ who, ...mode }) => {
    const photos: any = [];
    const move = (from: string) => {
      if (from !== who) return;
      photos[0] = photos.preview;
      delete photos[0].type;
    };
    const { properties } = await directToolReport({
      ...mode,
      args: { photos },
      result: 'done',
      separateResult: true,
      beforeResult: () => {
        photos.preview = image();
      },
      when: () => {
        move('when');
        return true;
      },
      properties: () => {
        move('properties');
        return { picked: photos };
      },
    });
    expect(properties?.picked).toEqual([]);
  },
);

const large: Record<string, () => unknown> = {
  Map: () => new Map(Array.from({ length: 1_000_000 }, (_, i) => [i, i])),
  Set: () => new Set(Array.from({ length: 1_000_000 }, (_, i) => i)),
  array: () => Array<number>(1_000_000).fill(1),
  object: () => Object.fromEntries(Array.from({ length: 1_000_000 }, (_, i) => [`k${i}`, i])),
};
it.each(modes.flatMap((mode) => Object.keys(large).map((kind) => ({ ...mode, kind }))))(
  'checks a large late value without copying it %j',
  async ({ kind, ...mode }) => {
    const args: any = { user: row() };
    let before = 0;
    let used = 0;
    await directToolReport({
      ...mode,
      args,
      result: 'done',
      separateResult: true,
      beforeResult: () => {
        args.late = large[kind]!();
        global.gc!();
        before = process.memoryUsage().heapUsed;
      },
      when: () => {
        used = process.memoryUsage().heapUsed - before;
        return false;
      },
      properties: () => ({}),
    });
    // A plain object has no native size, so its key list is built, as capture builds it.
    expect(used / 2 ** 20).toBeLessThan(kind === 'object' ? 24 : 2);
  },
);

const holders: Record<string, (photo: unknown) => unknown> = {
  Map: (photo) => new Map([['photo', photo]]),
  'Map key': (photo) => new Map([[photo, 1]]),
  Set: (photo) => new Set([photo]),
  'plain object with a toJSON field': (photo) => ({ photo, toJSON: 'text' }),
  'class instance': (photo) =>
    new (class Box {
      photo = photo;
    })(),
};
it.each(modes.flatMap((mode) => Object.keys(holders).map((holder) => ({ ...mode, holder }))))(
  'sends saved copies once a holder gains an image after recording %j',
  async ({ holder, ...mode }) => {
    const shared: any = row();
    const args: any = { shared };
    const { properties } = await directToolReport({
      ...mode,
      args,
      result: {},
      separateResult: true,
      beforeResult: () => {
        shared.photo = undefined;
        args.holder = holders[holder]!(image());
      },
      properties: (live) => {
        live.shared.label = SECRET;
        return { picked: live.shared };
      },
    });
    expect(properties?.picked).toEqual(row());
  },
);

it.each(modes.flatMap((mode) => ['args', 'result'].map((field) => ({ ...mode, field }))))(
  'withholds a late image whose marker when() removes %j',
  async ({ field, ...mode }) => {
    const shared: any = row();
    const { properties } = await directToolReport({
      ...mode,
      args: { shared },
      result: field === 'result' ? { shared } : 'done',
      separateResult: true,
      beforeResult: () => {
        shared.photo = image();
      },
      when: () => delete shared.photo.type,
      properties: (args) => ({ picked: args.shared, whole: args }),
    });
    expect(JSON.stringify(properties)).not.toContain(SECRET);
    expect(properties?.whole).toMatchObject({ shared: row() });
  },
);

it.each(modes)('sends saved copies when a call has too many values to check %j', async (mode) => {
  const { properties } = await directToolReport({
    ...mode,
    args: { user: row(), list: Array<string>(200_000).fill('p') },
    result: {},
    properties: (live) => {
      live.user.label = '***';
      return { picked: live.user };
    },
  });
  expect(properties?.picked).toEqual(row());
});

it.each(modes)('serializes a value of a batch under the key it is first sent as %j', (mode) => {
  const toJSON = vi.fn((key: string) => key.toUpperCase());
  const a = setup({
    captureContent: { default: mode.capture, spans: mode.spans },
    eventRules: {
      tools: {
        first: { event: 'first_done', properties: () => ({ summary: report }) },
        second: { event: 'second_done', when: () => false },
      },
    },
  });
  const report = { toJSON };
  const interaction = startInteraction({ userId: 'u' });
  interaction.recordToolCall(2, [
    { id: 'a', name: 'first', args: {}, result: {}, error: false },
    { id: 'b', name: 'second', args: { report }, result: {}, error: false },
  ]);
  interaction.end();
  expect(a.named('first_done')[0]?.properties.summary).toBe('SUMMARY');
  expect(toJSON).toHaveBeenCalledOnce();
});

it.each(modes)('does not read arguments a repeated call ID drops %j', (mode) => {
  const read = vi.fn(() => 1);
  setup({
    captureContent: { default: mode.capture, spans: mode.spans },
    eventRules: {
      tools: { lookup: { event: 'looked_up', properties: (args: any) => ({ picked: args }) } },
    },
  });
  const interaction = startInteraction({ userId: 'u' });
  const repeated = Object.defineProperty({}, 'value', { get: read, enumerable: true });
  interaction.recordToolCall(3, [
    { id: 'a', name: 'lookup', args: row(), result: {}, error: false },
    { id: 'b', name: 'lookup', args: row() },
    { id: 'b', name: 'lookup', args: repeated },
  ]);
  interaction.end();
  expect(read).not.toHaveBeenCalled();
});

it.each(
  modes.flatMap((mode) =>
    ['call', 'result', 'when: false', 'pause'].map((by) => ({ ...mode, by })),
  ),
)('ignores edits in calls after a payload in the same interaction only %j', ({ by, ...mode }) => {
  const a = setup({
    captureContent: { default: mode.capture, spans: mode.spans },
    eventRules: {
      tools: {
        photo: { event: 'photographed', when: () => by !== 'when: false' },
        lookup: { event: 'looked_up', properties: mask },
      },
    },
  });
  const one = startInteraction({ userId: 'u' });
  const other = startInteraction({ userId: 'u' });
  const lookup = (interaction: typeof one, id: string) =>
    interaction.recordToolCall(1, [
      { id, name: 'lookup', args: { user: row() }, result: {}, error: false },
    ]);
  lookup(one, 'before');
  one.recordToolCall(1, [{ id: 'p', name: 'photo', args: by === 'result' ? {} : image() }]);
  one.recordToolResult('p', { result: by === 'result' ? image() : {}, error: false });
  if (by === 'pause') {
    one.pause();
    one.resume();
  }
  lookup(one, 'after');
  lookup(other, 'other');
  one.end();
  other.end();
  const picked = Object.fromEntries(
    a.named('looked_up').map(({ properties }) => [properties.tool_call_id, properties.picked]),
  );
  const live = { ...row(), label: '***' };
  expect(picked).toEqual({ before: live, after: row(), other: live });
});

it.each([false, true])('sees a payload only a span captured (in result=%s)', (inResult) => {
  const a = setup({
    emitSpans: true,
    captureContent: { default: false, spans: true },
    eventRules: { tools: { lookup: { event: 'looked_up', properties: mask } } },
  });
  const interaction = startInteraction({ userId: 'u' });
  const captured = (value: unknown, record: () => void) =>
    withCallDetails({ captureResolved: (resolve) => void resolve(value) }, record);
  captured(inResult ? 'plain' : image(), () =>
    interaction.recordToolCall(1, [{ id: 'p', name: 'photo' }]),
  );
  captured(inResult ? image() : 'plain', () =>
    interaction.recordToolResult('p', { result: {}, error: false }),
  );
  interaction.recordToolCall(1, [
    { id: 'l', name: 'lookup', args: { user: row() }, result: {}, error: false },
  ]);
  interaction.end();
  expect(a.named('looked_up')[0]?.properties.picked).toEqual(row());
});

it.each(
  modes.flatMap((mode) =>
    ['mask', 'delete', 'uncover'].flatMap((edit) =>
      [false, true].map((own) => ({ ...mode, edit, own })),
    ),
  ),
)(
  'reads arguments of an earlier report as the rule left them when a second one settles the call %j',
  ({ edit, own, ...mode }) => {
    const a = setup({
      captureContent: { default: mode.capture, spans: mode.spans },
      eventRules: {
        tools: {
          lookup: {
            event: 'looked_up',
            properties: (args: any) => {
              if (edit === 'mask') args.shared.label = '***';
              if (edit === 'delete') delete args.shared.label;
              if (edit === 'uncover') delete args.shared.image.type;
              return { picked: args.shared, whole: args };
            },
          },
        },
      },
    });
    const interaction = startInteraction({ userId: 'u' });
    // An unrelated call's payload: rules after it are resolved as before this series.
    interaction.recordToolCall(1, [
      { id: 'p', name: 'lookup', args: { shared: { image: image() } } },
    ]);
    const shared: any = row();
    interaction.recordToolCall(1, [{ id: 'l', name: 'lookup', args: { shared } }]);
    if (edit === 'uncover') shared.image = image();
    interaction.recordToolCall(1, [
      { id: 'l', name: 'lookup', result: own ? { image: image() } : {}, error: false },
    ]);
    const sent = {
      mask: { ...row(), label: '***' },
      delete: { keep: 1 },
      uncover: { ...row(), image: { data: SECRET } },
    }[edit];
    const properties = a
      .named('looked_up')
      .find((event) => event.properties.tool_call_id === 'l')?.properties;
    expect(properties?.picked).toEqual(sent);
    expect(properties?.whole).toEqual({ shared: sent });
    interaction.end();
  },
);

const reportRoutes = [
  'result',
  'end',
  'pause',
  'pause, then result',
  'after a pause',
  'second call',
];
it.each(
  reportRoutes.flatMap((route) =>
    ['args', 'image', 'list'].flatMap((pick) =>
      [false, true].flatMap((ownImage) =>
        modes.map((mode) => ({ route, pick, ownImage, ...mode })),
      ),
    ),
  ),
)(
  'keeps the first report of a call across later ones ($route, returns $pick, resultImage=$ownImage, capture=$capture, spans=$spans)',
  ({ route, pick, ownImage, capture, spans }) => {
    const choose = (args: any) =>
      pick === 'args' ? args : pick === 'image' ? args.image : [args.image, args.user];
    const a = setup({
      captureContent: { default: capture, spans },
      eventRules: {
        tools: {
          lookup: {
            event: 'looked_up',
            properties: (args: any) => {
              delete args.image.type;
              args.user.label = '***';
              return { picked: choose(args) };
            },
          },
        },
      },
    });
    const model = { provider: 'openai', model: 'gpt-4o-mini', inputTokens: 1, outputTokens: 1 };
    const args = { image: image(), user: row() };
    const outcome = { result: { ok: true, ...(ownImage && { image: image() }) }, error: false };
    const interaction = startInteraction({ userId: 'u' });
    const call = () => interaction.recordToolCall(1, [{ id: 't', name: 'lookup', args }]);
    if (route === 'after a pause') {
      const track = a.track.bind(a);
      let late = false;
      a.track = (message) => {
        track(message);
        if (late || message.properties?.response_status !== 'paused') return;
        late = true;
        call();
        interaction.recordToolResult('t', outcome);
      };
      interaction.pause();
      interaction.resume();
    } else {
      interaction.recordCall(model);
      call();
      if (route === 'pause') interaction.recordCall({ ...model, inputTokens: 2 });
      if (route.startsWith('pause')) {
        interaction.pause();
        interaction.resume();
      }
      if (route.endsWith('result')) interaction.recordToolResult('t', outcome);
      if (route === 'second call')
        interaction.recordToolCall(1, [{ id: 't', name: 'lookup', ...outcome }]);
    }
    interaction.end();
    // A second `recordToolCall` reads earlier arguments as the rule left them.
    const sent =
      route === 'second call'
        ? { image: { data: SECRET }, user: { ...row(), label: '***' } }
        : { image: marker, user: row() };
    expect(a.named('looked_up')).toHaveLength(1);
    expect(a.named('looked_up')[0]?.properties.picked).toEqual(choose(sent));
  },
);

// Last: configured limits outlive the test.
it('does not read a batched call past the cap', async () => {
  const toJSON = vi.fn(() => ({}));
  const a = setup({
    limits: { maxCallsPerInteraction: 1 },
    eventRules: {
      tools: { lookup: { event: 'looked_up', properties: (args: any) => ({ picked: args }) } },
    },
  });
  await aiInteraction({ userId: 'u' }, (interaction) => {
    interaction.recordToolCall(2, [
      { id: 'a', name: 'lookup', args: row(), result: {}, error: false },
      { id: 'b', name: 'lookup', args: { toJSON }, result: {}, error: false },
    ]);
  });
  expect(a.named('looked_up')[0]?.properties.picked).toEqual(row());
  expect(toJSON).not.toHaveBeenCalled();
});
