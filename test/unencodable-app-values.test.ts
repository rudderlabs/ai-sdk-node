// SDK-7310: a value with no JSON form drops only the object key that holds it, as in Python, and the event is sent.
import { describe, expect, it } from 'vitest';
import {
  aiContext,
  span,
  startInteraction,
  trackAction,
  trackClassification,
  trackLimitReached,
  trackScore,
  type PausedInteraction,
} from '../src/index.ts';
import { RudderStackSpanExporter } from '../src/tracing/exporter.ts';
import { fixtureToSpan } from './tracing/helpers.ts';
import { setup, type Emitted } from './helpers.ts';

const identity = { userId: 'u', conversationId: 'c' };
const call = { provider: 'openai', model: 'm', inputTokens: 1, outputTokens: 1 };
const throwing = (): object => ({
  toJSON() {
    throw new Error('no JSON form');
  },
});
const bad: Array<[string, () => unknown]> = [
  ['a BigInt', () => 1n],
  ['a throwing toJSON', throwing],
  ['an array holding a BigInt', () => [1, 2n]],
];

const sent = (event: Emitted): Record<string, unknown> =>
  JSON.parse(JSON.stringify(event)) as Record<string, unknown>;
const appContext = (event: Emitted): Record<string, unknown> => {
  const { wrapperLibrary: _sdk, ...app } = sent(event).context as Record<string, unknown>;
  return app;
};

describe.each(bad)('%s', (_name, make) => {
  it('in an interaction context drops only its key from every event and the snapshot', () => {
    const analytics = setup({ emitLlmCalls: true, emitSpans: true });
    const interaction = startInteraction({
      ...identity,
      context: { keep: 'x', bad: make(), app: { version: '1', bad: make() } },
    });
    interaction.recordCall(call);
    interaction.run(() => span({ name: 'tool', operation: 'execute_tool' }, () => undefined));
    const snapshot = interaction.pause()!;
    expect(JSON.parse(JSON.stringify(snapshot)).context).toEqual({
      keep: 'x',
      app: { version: '1' },
    });
    startInteraction({ resume: JSON.parse(JSON.stringify(snapshot)) as PausedInteraction }).end();
    expect(analytics.named('ai_response_received')).toHaveLength(2);
    // SDK spans capture their context like content, which already renders these values.
    expect(appContext(analytics.one('ai_otel_span')).keep).toBe('x');
    for (const event of analytics.events.filter(({ event }) => event !== 'ai_otel_span'))
      expect(appContext(event)).toEqual({ keep: 'x', app: { version: '1' } });
  });

  it('in end and pause extra properties drops only its key and sends the answer', () => {
    const analytics = setup();
    const interaction = startInteraction(identity);
    interaction.pause({ extraProperties: { keep: 'x', bad: make() } });
    interaction.resume();
    interaction.end({ extraProperties: { keep: 'y', nested: { ok: 1, bad: make() } } });
    const [paused, ended] = analytics.named('ai_response_received').map(sent);
    expect(paused?.properties).toMatchObject({ keep: 'x' });
    expect(paused?.properties).not.toHaveProperty('bad');
    expect(ended?.properties).toMatchObject({ keep: 'y', nested: { ok: 1 } });
    expect((ended?.properties as { nested: object }).nested).not.toHaveProperty('bad');
  });

  it('in action details and manual event contexts drops only its key', () => {
    const analytics = setup();
    const context = { keep: 'x', bad: make() };
    const options = { ...identity, interactionId: 'i', context };
    trackAction({ ...options, actionType: 'shared', actionDetails: { keep: 'd', bad: make() } });
    trackScore({ ...options, evaluationName: 'q', evaluator: 'human', scoreValue: 1 });
    trackClassification({ ...options, intent: 'question', outcome: 'resolved' });
    trackLimitReached({ ...options, limitType: 'credits' });
    expect(analytics.names()).toEqual([
      'ai_user_action',
      'ai_interaction_scored',
      'ai_interaction_classified',
      'ai_limit_reached',
    ]);
    for (const event of analytics.events) expect(appContext(event)).toEqual({ keep: 'x' });
    expect(sent(analytics.one('ai_user_action')).properties).toMatchObject({
      action_details: { keep: 'd' },
    });
    expect(analytics.one('ai_user_action').properties.action_details).not.toHaveProperty('bad');
  });

  it('in tracing exporter extra properties drops only its key and sends the span', async () => {
    const analytics = setup();
    const exporter = new RudderStackSpanExporter({
      analytics,
      exportAllSpans: true,
      extraProperties: { keep: 'x', bad: make() },
    });
    const span = fixtureToSpan({
      traceId: '1'.repeat(32),
      spanId: '2'.repeat(16),
      name: 'op',
      kind: 'internal',
      startTimeUnixNano: '1000000000',
      endTimeUnixNano: '2000000000',
      attributes: {},
    });
    await new Promise((resolve) => exporter.export([span], resolve));
    const properties = sent(analytics.one('ai_otel_span')).properties as Record<string, unknown>;
    expect(properties.keep).toBe('x');
    expect(properties).not.toHaveProperty('bad');
  });
});

it('a context getter that throws drops only its key, in events and the pause snapshot', () => {
  const analytics = setup();
  const context = Object.defineProperty({ keep: 'x' }, 'boom', {
    enumerable: true,
    get() {
      throw new Error('getter');
    },
  });
  const snapshot = startInteraction({ ...identity, context }).pause()!;
  expect(JSON.parse(JSON.stringify(snapshot)).context).toEqual({ keep: 'x' });
  startInteraction({ resume: JSON.parse(JSON.stringify(snapshot)) as PausedInteraction }).end();
  for (const event of analytics.named('ai_response_received'))
    expect(appContext(event)).toEqual({ keep: 'x' });
});

// Getter values are never walked, so the fallback bounds them itself.
const getter = <T extends object>(target: T, key: string, get: () => unknown): T =>
  Object.defineProperty(target, key, { enumerable: true, get });

it('leaves out a cycle reached through getters, fast', () => {
  const analytics = setup();
  const node: Record<string, unknown> = { x: 1 };
  getter(node, 'a', () => node);
  getter(node, 'b', () => node);
  const started = performance.now();
  trackLimitReached({ ...identity, limitType: 'credits', context: { keep: 'x', node } });
  expect(performance.now() - started).toBeLessThan(5_000);
  expect(appContext(analytics.one('ai_limit_reached'))).toEqual({ keep: 'x', node: { x: 1 } });
});

it('bounds a shared graph behind a getter that holds a BigInt', () => {
  const analytics = setup();
  let level: Record<string, unknown> = { x: 1n, y: 1 };
  for (let n = 0; n < 30; n++) level = { a: level, b: level };
  const graph = level;
  const started = performance.now();
  trackLimitReached({
    ...identity,
    limitType: 'credits',
    context: getter({ keep: 'x' }, 'graph', () => graph),
  });
  expect(performance.now() - started).toBeLessThan(5_000);
  expect(analytics.named('ai_limit_reached')).toHaveLength(1);
});

it('keeps an own __proto__ key beside a value with no JSON form', () => {
  const analytics = setup();
  const context = JSON.parse('{"__proto__":{"plan":"pro"},"keep":"x"}') as Record<string, unknown>;
  context.bad = 1n;
  trackLimitReached({ ...identity, limitType: 'credits', context });
  expect(JSON.stringify(analytics.one('ai_limit_reached').context)).toContain(
    '"__proto__":{"plan":"pro"},"keep":"x"',
  );
});

it('drops only an extra property whose getter throws', () => {
  const analytics = setup();
  const extras = Object.defineProperty({ keep: 'x' }, 'boom', {
    enumerable: true,
    get() {
      throw new Error('getter');
    },
  });
  startInteraction(identity).end({ extraProperties: extras });
  trackAction({ ...identity, interactionId: 'i', actionType: 'shared', actionDetails: extras });
  expect(analytics.response()).toMatchObject({ keep: 'x' });
  expect(analytics.response()).not.toHaveProperty('boom');
  expect(analytics.one('ai_user_action').properties.action_details).toEqual({ keep: 'x' });
});

it('keeps a BigInt that has a JSON form beside one that has none', () => {
  const analytics = setup();
  const proto = BigInt.prototype as unknown as { toJSON?: () => string };
  proto.toJSON = function (this: bigint) {
    return this.toString();
  };
  try {
    const bad = {
      toJSON: () => {
        throw new Error('bad');
      },
    };
    trackLimitReached({ ...identity, limitType: 'credits', context: { n: 5n, bad, keep: 'x' } });
  } finally {
    delete proto.toJSON;
  }
  expect(appContext(analytics.one('ai_limit_reached'))).toEqual({ n: '5', keep: 'x' });
});

it('nests an inherited outer wrapperLibrary, as before', () => {
  const analytics = setup();
  const context = Object.create({ wrapperLibrary: { name: 'outer' } }) as Record<string, unknown>;
  context.keep = 'x';
  trackLimitReached({ ...identity, limitType: 'credits', context });
  expect(analytics.one('ai_limit_reached').context.wrapperLibrary).toMatchObject({
    wrapperLibrary: { name: 'outer' },
  });
});

it.skipIf(!('rawJSON' in JSON))('keeps a raw JSON value beside one that has none', () => {
  const analytics = setup();
  const raw = (JSON as typeof JSON & { rawJSON: (text: string) => unknown }).rawJSON('123');
  trackLimitReached({
    ...identity,
    limitType: 'credits',
    context: { raw, nested: { raw }, bad: 1n },
  });
  expect(appContext(analytics.one('ai_limit_reached'))).toEqual({ raw: 123, nested: { raw: 123 } });
});

it('keeps a level-64 action_details leaf beside a BigInt', () => {
  const analytics = setup();
  let details: Record<string, unknown> = { leaf: 'x' };
  for (let level = 1; level < 64; level++) details = { n: details };
  trackAction({
    ...identity,
    interactionId: 'i',
    actionType: 'shared',
    actionDetails: { ...details, bad: 1n },
  });
  let kept = analytics.one('ai_user_action').properties.action_details as Record<string, unknown>;
  for (let level = 1; level < 64; level++) kept = kept.n as Record<string, unknown>;
  expect(kept).toEqual({ leaf: 'x' });
});

it('drops only a throwing getter when the cookie session is merged into context', () => {
  const analytics = setup();
  const cookies = {
    rl_session:
      'RS_ENC_v3_eyJpZCI6MTc2MDM0MjQwMDEyMywiZXhwaXJlc0F0Ijo0MTAyNDQ0ODAwMDAwLCJ0aW1lb3V0IjoxODAwMDAwLCJhdXRvVHJhY2siOnRydWUsInNlc3Npb25TdGFydCI6dHJ1ZX0%3D',
  };
  const context = Object.defineProperty({ keep: 'x' }, 'boom', {
    enumerable: true,
    get() {
      throw new Error('getter');
    },
  });
  aiContext({ cookies }, () => trackLimitReached({ ...identity, limitType: 'credits', context }));
  expect(appContext(analytics.one('ai_limit_reached'))).toEqual({
    keep: 'x',
    sessionId: 1760342400123,
  });
});

it('a throwing live getter hides the snapshot value and session it overrides', () => {
  const analytics = setup();
  const cookies = {
    rl_session:
      'RS_ENC_v3_eyJpZCI6MTc2MDM0MjQwMDEyMywiZXhwaXJlc0F0Ijo0MTAyNDQ0ODAwMDAwLCJ0aW1lb3V0IjoxODAwMDAwLCJhdXRvVHJhY2siOnRydWUsInNlc3Npb25TdGFydCI6dHJ1ZX0%3D',
  };
  const paused = startInteraction({
    ...identity,
    cookies,
    context: { a: 'stale', keep: 's' },
  }).pause()!;
  analytics.events.length = 0;
  const live = { b: 'live' };
  for (const key of ['a', 'sessionId'])
    Object.defineProperty(live, key, {
      enumerable: true,
      get() {
        throw new Error('getter');
      },
    });
  startInteraction({ resume: paused, context: live }).end();
  expect(analytics.events.length).toBeGreaterThan(0);
  for (const event of analytics.events) expect(appContext(event)).toEqual({ keep: 's', b: 'live' });
});

it.each(['context', 'extras', 'action details', 'resumed context', 'cookie context'] as const)(
  'a throwing toJSON getter never lets raw fields out (%s)',
  (path) => {
    const analytics = setup();
    const guarded = () =>
      Object.defineProperty({ hidden: 'toJSON-guarded-canary' }, 'toJSON', {
        enumerable: true,
        get() {
          throw new Error('serializer');
        },
      });
    const cookies = {
      rl_session:
        'RS_ENC_v3_eyJpZCI6MTc2MDM0MjQwMDEyMywiZXhwaXJlc0F0Ijo0MTAyNDQ0ODAwMDAwLCJ0aW1lb3V0IjoxODAwMDAwLCJhdXRvVHJhY2siOnRydWUsInNlc3Npb25TdGFydCI6dHJ1ZX0%3D',
    };
    if (path === 'context')
      trackLimitReached({ ...identity, limitType: 'credits', context: guarded() });
    if (path === 'cookie context')
      aiContext({ cookies }, () =>
        trackLimitReached({ ...identity, limitType: 'credits', context: guarded() }),
      );
    if (path === 'extras') startInteraction(identity).end({ extraProperties: guarded() });
    if (path === 'action details')
      trackAction({
        ...identity,
        interactionId: 'i',
        actionType: 'shared',
        actionDetails: guarded(),
      });
    if (path === 'resumed context') {
      const paused = startInteraction({ ...identity, context: { keep: 's' } }).pause()!;
      startInteraction({ resume: paused, context: guarded() }).end();
    }
    expect(JSON.stringify(analytics.events)).not.toContain('toJSON-guarded-canary');
  },
);

it('recovery keeps the JSON form of arrays and boxed primitives with another prototype', () => {
  const values = {
    nullArray: Object.setPrototypeOf([1, 2], null),
    objectArray: Object.setPrototypeOf([1, 2], Object.prototype),
    number: Object.setPrototypeOf(new Number(3), Object.prototype),
    string: Object.setPrototypeOf(new String('s'), Object.prototype),
    boolean: Object.setPrototypeOf(new Boolean(true), Object.prototype),
    nullNumber: Object.setPrototypeOf(new Number(3), null),
  };
  // Each alone, as JSON writes it; one with no JSON form is left out.
  const expected = Object.fromEntries(
    Object.entries(values).flatMap(([key, value]) => {
      try {
        return [[key, JSON.parse(JSON.stringify(value)) as unknown]];
      } catch {
        return [];
      }
    }),
  );
  const analytics = setup();
  trackLimitReached({ ...identity, limitType: 'credits', context: { ...values, bad: 1n } });
  const { library: _library, wrapperLibrary: _wrapper, ...sent } = analytics.events[0]!.context;
  expect(sent).toEqual(expected);
});
