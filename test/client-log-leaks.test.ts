// Shared with the Python and Go SDKs: the RudderStack client's own log never shows an app value.
import { createRequire } from 'node:module';
import Analytics from '@rudderstack/rudder-sdk-node';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { configure, startInteraction, trackAction } from '../src/index.ts';
import { spanToTrackMessage } from '../src/tracing/mapper.ts';
import { setup } from './helpers.ts';
import { fixtureToSpan } from './tracing/helpers.ts';

const require = createRequire(import.meta.url);
const clientVersion = (require('@rudderstack/rudder-sdk-node/package.json') as { version: string })
  .version;
const [clientMajor, clientMinor] = clientVersion.split('.').map(Number);
const hasBeforeEnqueue = clientMajor! > 3 || (clientMajor === 3 && clientMinor! >= 1);

const SECRET = 'my order 8812 never arrived';
const methods = ['debug', 'warn', 'error', 'log', 'info', 'trace'] as const;
let sent: unknown[];

const oversized: Record<string, () => unknown> = {
  action_details: () => {
    trackAction({
      actionType: 'feedback_given',
      interactionId: 'i',
      conversationId: 'c',
      actionDetails: { notes: SECRET.repeat(1500) },
    });
  },
  context: () =>
    startInteraction({ userId: 'u', context: { traits: { bio: SECRET.repeat(1500) } } }).end(),
  'user ID': () => {
    trackAction({
      actionType: 'copied_response',
      interactionId: 'i',
      conversationId: 'c',
      userId: SECRET.repeat(1300),
    });
  },
  'context just under 32 KiB': () => {
    trackAction({
      actionType: 'shared',
      interactionId: 'i',
      conversationId: 'c',
      context: { traits: { bio: SECRET.repeat(1200) } },
    });
  },
  'prompt text and context': () =>
    startInteraction({
      userId: 'u',
      promptText: SECRET.repeat(1100),
      context: { traits: { plan: SECRET.repeat(120) } },
    }).end(),
};

// Trimmed and sent, or dropped: what each case's event comes to.
const outcomes: Record<string, [string, 'sent' | 'dropped']> = {
  action_details: ['ai_user_action', 'dropped'], // nothing in it the SDK may trim
  context: ['ai_response_received', 'sent'], // without the app's context
  'user ID': ['ai_user_action', 'dropped'],
  'context just under 32 KiB': ['ai_user_action', 'sent'], // without the app's context
  'prompt text and context': ['ai_user_prompt_created', 'sent'], // without prompt_text
};

function useClient(hook: boolean): void {
  const analytics = new Analytics('WRITE_KEY', {
    dataPlaneUrl: 'http://127.0.0.1:1',
    flushAt: 1000,
    flushInterval: 3_600_000,
    // A pass-through hook makes the client size-check its own, slightly larger, copy.
    ...(hook ? { beforeEnqueue: <T>(message: T): T => message } : {}),
  });
  const track = analytics.track.bind(analytics);
  analytics.track = (message: Parameters<typeof track>[0]) => {
    try {
      sent.push(JSON.parse(JSON.stringify(message)));
    } catch {
      sent.push({ event: (message as { event: string }).event, unserializable: true });
    }
    return track(message);
  };
  configure({ analytics, captureContent: true });
}

function logged(): string {
  return methods
    .flatMap((method) => vi.mocked(console[method]).mock.calls)
    .flat()
    .map((arg) => (typeof arg === 'string' ? arg : String(JSON.stringify(arg))))
    .join('\n');
}

beforeEach(() => {
  setup();
  sent = [];
  vi.stubEnv('RUDDERSTACK_AI_DEBUG', '1');
  for (const method of methods) vi.spyOn(console, method).mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe.each([false, true])('beforeEnqueue hook: %s', (hook) => {
  it.each(Object.entries(oversized))(
    'an oversized event never reaches the client log: %s',
    (name, run) => {
      useClient(hook);
      run();
      const text = logged();
      expect(text).not.toContain('8812');
      for (const message of sent)
        expect(Buffer.byteLength(JSON.stringify(message))).toBeLessThan(32 * 1024);
      const [event, outcome] = outcomes[name]!;
      if (outcome === 'sent')
        expect(sent.map((m) => (m as { event: string }).event)).toContain(event);
      else expect(text).toContain(`${event} was over 32 KiB after trimming; dropped it`);
    },
  );

  it('unserializable action details never reach the client log', () => {
    useClient(hook);
    const details: Record<string, unknown> = {};
    details[SECRET] = details;
    trackAction({
      actionType: 'shared',
      interactionId: 'i',
      conversationId: 'c',
      actionDetails: details,
    });
    expect(logged()).not.toContain('8812');
  });

  it('an unserializable context never reaches the client log', () => {
    useClient(hook);
    const traits: Record<string, unknown> = {};
    traits[SECRET] = traits;
    trackAction({
      actionType: 'shared',
      interactionId: 'i',
      conversationId: 'c',
      context: { traits },
    });
    expect(logged()).not.toContain('8812');
    expect(sent).toEqual([
      expect.objectContaining({
        event: 'ai_user_action',
        context: expect.not.objectContaining({ traits }),
      }),
    ]);
  });

  it('a Buffer in the context is sized as the client serializes it', () => {
    useClient(hook);
    trackAction({
      actionType: 'shared',
      interactionId: 'i',
      conversationId: 'c',
      context: { traits: { avatar: Buffer.alloc(16_500, 255) }, note: SECRET },
    });
    expect(logged()).not.toContain('8812');
    expect(sent).toEqual([
      expect.objectContaining({
        event: 'ai_user_action',
        context: expect.not.objectContaining({ note: SECRET }),
      }),
    ]);
  });

  it('a context getter is read once, and what was sized is sent', () => {
    useClient(hook);
    let reads = 0;
    const traits = {
      get bio(): string {
        reads++;
        return reads === 1 ? 'short' : SECRET.repeat(1500);
      },
    };
    trackAction({
      actionType: 'shared',
      interactionId: 'i',
      conversationId: 'c',
      context: { traits },
    });
    expect(logged()).not.toContain('8812');
    expect(reads).toBe(1);
    expect(sent).toEqual([
      expect.objectContaining({ context: expect.objectContaining({ traits: { bio: 'short' } }) }),
    ]);
  });

  // Past an early large value, or 64 levels down, the bound stops before it sees the getter.
  type Context = Record<string, unknown>;
  it.each([
    ['after a large value', (traits: object): Context => ({ a: 'x'.repeat(6000), traits }), 1],
    [
      'deeper than 64 levels',
      (traits: object): Context => {
        let nested: Context = { traits };
        for (let i = 0; i < 70; i++) nested = { a: nested };
        return nested;
      },
      0,
    ],
  ])('a context getter %s is read at most once', (_where, place, expectedReads) => {
    useClient(hook);
    let reads = 0;
    const traits = {
      get bio(): string {
        return reads++ ? SECRET.repeat(1500) : 'short';
      },
    };
    trackAction({
      actionType: 'shared',
      interactionId: 'i',
      conversationId: 'c',
      context: place(traits),
    });
    expect(logged()).not.toContain('8812');
    expect(reads).toBe(expectedReads);
    expect(sent).toHaveLength(1);
    if (expectedReads === 0) {
      expect(JSON.stringify(sent)).not.toContain('traits');
      expect(JSON.stringify(sent)).not.toContain('short');
    }
  });
});

it('keeps an outer wrapperLibrary when only the app context is too large', () => {
  useClient(false);
  trackAction({
    actionType: 'shared',
    interactionId: 'i',
    conversationId: 'c',
    context: { traits: { bio: SECRET.repeat(1500) }, wrapperLibrary: { name: 'outer' } },
  });
  expect(sent).toEqual([
    expect.objectContaining({
      context: {
        wrapperLibrary: expect.objectContaining({ wrapperLibrary: { name: 'outer' } }),
      },
    }),
  ]);
});

it('says what an event was trimmed to fit, not the room left for it', () => {
  useClient(false);
  trackAction({
    actionType: 'shared',
    interactionId: 'i',
    conversationId: 'c',
    actionDetails: { notes: 'x'.repeat(20_000) },
    context: { traits: { bio: 'y'.repeat(20_000) } },
  });
  expect(logged()).toContain('ai_user_action was over 32 KiB; trimmed it');
  expect(logged()).not.toMatch(/was over (?!30000 )-?\d+ bytes/);
});

it('caps the span budget below the client limit', () => {
  const span = fixtureToSpan({
    traceId: '1'.repeat(32),
    spanId: '2'.repeat(16),
    name: 'chat',
    kind: 'client',
    startTimeUnixNano: '1000000000',
    endTimeUnixNano: '2000000000',
    attributes: { 'gen_ai.operation.name': 'chat', 'app.note': SECRET.repeat(2500) },
  });
  const message = spanToTrackMessage(span, { maxEventBytes: 100_000, captureContent: true });
  expect(Buffer.byteLength(JSON.stringify(message))).toBeLessThanOrEqual(32_000);
});

it('sends tricky context values byte for byte as the client would', () => {
  const tricky = '<&>"\\\n\u0001 界🙂\ud800'.repeat(50);
  const values = [
    { [tricky]: [tricky, 1.2345678901234567e-308, -0, true, null, { n: tricky }] },
    Array.from({ length: 50 }, () => new Number(1.2345678901234567e-308)),
    Array.from({ length: 50 }, () => new Boolean(false)),
    Buffer.alloc(100, 255),
    Object.assign(new Date(0), { toJSON: () => tricky }),
    Object.assign(new Number(1), { toJSON: () => tricky }),
    Object.assign(new String('s'), { toString: () => tricky }),
    Object.assign(Object.create(Number.prototype) as object, { a: tricky }),
  ];
  for (const value of values) {
    sent = [];
    useClient(false);
    const expected = JSON.stringify({ value });
    trackAction({
      actionType: 'shared',
      interactionId: 'i',
      conversationId: 'c',
      context: { value },
    });
    const context = (sent[0] as { context: Record<string, unknown> }).context;
    expect(JSON.stringify({ value: context.value })).toBe(expected);
  }
});

it('runs a context serializer once and sends its result', () => {
  useClient(false);
  let calls = 0;
  const value = {
    toJSON: () => {
      calls++;
      return 'x';
    },
  };
  trackAction({
    actionType: 'shared',
    interactionId: 'i',
    conversationId: 'c',
    context: { traits: { value, avatar: Buffer.from([1, 2]) } },
  });
  expect(calls).toBe(1);
  expect(sent).toEqual([
    expect.objectContaining({
      context: expect.objectContaining({
        traits: { value: 'x', avatar: { type: 'Buffer', data: [1, 2] } },
      }),
    }),
  ]);
});

class IdLike {
  constructor(readonly hex: string) {}
  toJSON(): string {
    return this.hex;
  }
}

it('sends an ordinary context byte for byte as the client would', () => {
  useClient(false);
  const traits = {
    id: new IdLike('65f0c0ffee'),
    site: new URL('https://example.test/a?b=1'),
    at: new Date(0),
    tags: new Map([['k', 'v']]),
    avatar: Buffer.from([1, 2, 3]),
    image: 'data:image/png;base64,AAAA',
    media: { type: 'image', data: 'kept' },
  };
  const expected = JSON.stringify(traits); // what the client serializes from the app's own object
  trackAction({
    actionType: 'shared',
    interactionId: 'i',
    conversationId: 'c',
    context: { traits },
  });
  expect(JSON.stringify((sent[0] as { context: { traits: unknown } }).context.traits)).toBe(
    expected,
  );
});

it.each([false, true])('sizes an array hole by what it inherits (hook: %s)', (hook) => {
  useClient(hook);
  class Holey extends Array<unknown> {}
  Object.defineProperty(Holey.prototype, 0, { value: SECRET.repeat(1500), configurable: true });
  trackAction({
    actionType: 'shared',
    interactionId: 'i',
    conversationId: 'c',
    context: { traits: { list: new Holey(1) } },
  });
  expect(logged()).not.toContain('8812');
});

it.each([false, true])(
  'sizes a Buffer by its bytes, not its length property (hook: %s)',
  (hook) => {
    useClient(hook);
    const avatar = Buffer.alloc(16_500, 255);
    Object.defineProperty(avatar, 'length', { value: 1 });
    trackAction({
      actionType: 'shared',
      interactionId: 'i',
      conversationId: 'c',
      context: { traits: { avatar }, note: SECRET },
    });
    expect(logged()).not.toContain('8812');
  },
);

it('sends a small Buffer whose length property throws, as the client would', () => {
  useClient(false);
  const avatar = Buffer.from([1, 2]);
  Object.defineProperty(avatar, 'length', {
    get: () => {
      throw new Error('length');
    },
  });
  trackAction({
    actionType: 'shared',
    interactionId: 'i',
    conversationId: 'c',
    context: { traits: { avatar } },
  });
  expect(sent).toEqual([
    expect.objectContaining({
      context: expect.objectContaining({
        traits: { avatar: { type: 'Buffer', data: [1, 2] } },
      }),
    }),
  ]);
});

it.each([false, true])('sizes a function by its toJSON (hook: %s)', (hook) => {
  useClient(hook);
  const fn = Object.assign(() => 0, { toJSON: () => SECRET.repeat(1500) });
  trackAction({
    actionType: 'shared',
    interactionId: 'i',
    conversationId: 'c',
    context: { traits: { fn } },
  });
  expect(logged()).not.toContain('8812');
});

it('passes a context toJSON the key the client would', () => {
  useClient(false);
  const context = {
    traits: { plan: 'pro' },
    toJSON(key: string) {
      return { traits: { plan: 'pro', key } };
    },
  };
  trackAction({ actionType: 'shared', interactionId: 'i', conversationId: 'c', context });
  expect((sent[0] as { context: { traits: { key: string } } }).context.traits.key).toBe('context');
});

it('sends what a reused context holds at each event', () => {
  useClient(false);
  const shared = { traits: { id: new IdLike('A') } as Record<string, unknown> };
  for (const id of ['A', 'B']) {
    shared.traits.id = new IdLike(id);
    trackAction({ actionType: 'shared', interactionId: 'i', conversationId: 'c', context: shared });
  }
  expect(sent.map((m) => (m as { context: { traits: { id: string } } }).context.traits.id)).toEqual(
    ['A', 'B'],
  );
});

it('keeps the event when only an outer wrapperLibrary is too large', () => {
  useClient(false);
  trackAction({
    actionType: 'shared',
    interactionId: 'i',
    conversationId: 'c',
    context: { wrapperLibrary: { name: 'outer', note: SECRET.repeat(1500) } },
  });
  expect(logged()).not.toContain('8812');
  expect(sent).toEqual([
    expect.objectContaining({
      context: {
        wrapperLibrary: expect.not.objectContaining({ wrapperLibrary: expect.anything() }),
      },
    }),
  ]);
});

it.each([false, true])('reads a context proxy once and sends what it read (hook: %s)', (hook) => {
  useClient(hook);
  let reads = 0;
  const traits = new Proxy(
    { bio: '' },
    {
      get: (target, key, receiver): unknown =>
        key === 'bio'
          ? reads++
            ? SECRET.repeat(1500)
            : 'short'
          : Reflect.get(target, key, receiver),
    },
  );
  trackAction({
    actionType: 'shared',
    interactionId: 'i',
    conversationId: 'c',
    context: { traits },
  });
  expect(logged()).not.toContain('8812');
  expect(reads).toBe(1);
});

it.each([
  [
    'a top-level getter',
    {
      get traits(): never {
        throw new Error('g');
      },
    },
  ],
  [
    'a proxy',
    new Proxy(
      {},
      {
        ownKeys: (): never => {
          throw new Error('k');
        },
      },
    ),
  ],
])('leaves out a context that throws when read (%s) and keeps the event', (_what, context) => {
  useClient(false);
  trackAction({ actionType: 'shared', interactionId: 'i', conversationId: 'c', context });
  expect(sent).toEqual([
    expect.objectContaining({ context: { wrapperLibrary: expect.any(Object) } }),
  ]);
});

it('keeps the hook margin: no size of context near the limit is logged with a hook', () => {
  useClient(true);
  for (let n = 31_800; n <= 32_700; n += 25)
    trackAction({
      actionType: 'shared',
      interactionId: 'i',
      conversationId: 'c',
      context: { traits: { t: 'x'.repeat(n) } },
    });
  expect(logged()).not.toContain('must be < 32kb');
});

it('gives a beforeEnqueue hook the context JSON, not the app objects', (ctx) => {
  if (!hasBeforeEnqueue)
    ctx.skip(
      `beforeEnqueue requires @rudderstack/rudder-sdk-node 3.1.0 or later (installed ${clientVersion})`,
    );
  const seen: unknown[] = [];
  const analytics = new Analytics('WRITE_KEY', {
    dataPlaneUrl: 'http://127.0.0.1:1',
    flushAt: 1000,
    flushInterval: 3_600_000,
    beforeEnqueue: <T>(message: T): T => {
      seen.push((message as { context: { traits: unknown } }).context.traits);
      return message;
    },
  });
  configure({ analytics });
  trackAction({
    actionType: 'shared',
    interactionId: 'i',
    conversationId: 'c',
    context: { traits: { at: new Date(0), id: new IdLike('abc') } },
  });
  expect(seen).toEqual([{ at: '1970-01-01T00:00:00.000Z', id: 'abc' }]);
});

it('leaves out a context value with no JSON form and keeps the event', () => {
  useClient(false);
  trackAction({
    actionType: 'shared',
    interactionId: 'i',
    conversationId: 'c',
    context: { traits: { n: BigInt(1) } },
  });
  expect(sent).toEqual([
    expect.objectContaining({ context: { traits: {}, wrapperLibrary: expect.any(Object) } }),
  ]);
});

it('says an event that cannot be serialized was dropped for that, not its size', () => {
  useClient(false);
  Object.defineProperty(Object.prototype, 'toJSON', {
    configurable: true,
    value: () => {
      throw Error('inherited');
    },
  });
  try {
    trackAction({ actionType: 'shared', interactionId: 'i', conversationId: 'c' });
  } finally {
    delete (Object.prototype as Record<string, unknown>).toJSON;
  }
  expect(sent).toEqual([]);
  expect(logged()).toContain('ai_user_action could not be serialized; dropped it');
  expect(logged()).not.toContain('over 32 KiB');
});

it.each([false, true])('sizes properties with a toJSON under their key (hook: %s)', (hook) => {
  useClient(hook);
  startInteraction({ userId: 'u' }).end({
    extraProperties: {
      toJSON: (key: string) => (key === 'properties' ? { big: SECRET.repeat(1500) } : {}),
    },
  });
  expect(logged()).not.toContain('8812');
});

it('keeps text that fits once the app context is left out', () => {
  useClient(false);
  startInteraction({ userId: 'u', context: { traits: { bio: SECRET.repeat(1200) } } }).end({
    responseText: 'a'.repeat(8000),
  });
  const response = sent.find((m) => (m as { event: string }).event === 'ai_response_received') as {
    properties: Record<string, unknown>;
  };
  expect(response.properties.response_text).toBe('a'.repeat(8000));
});
