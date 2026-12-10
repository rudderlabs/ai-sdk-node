import Analytics from 'rudder-sdk-node-3-1-1';
import { expect, it } from 'vitest';
import {
  aiContext,
  startInteraction,
  trackAction,
  trackLimitReached,
  type TrackMessage,
} from '../src/index.ts';
import { RudderStackSpanExporter } from '../src/tracing/exporter.ts';
import { fixtureToSpan } from './tracing/helpers.ts';
import { setup } from './helpers.ts';

const secret = 'app-private-canary';
const identity = { userId: 'u', conversationId: 'c', interactionId: 'i' };
const cookies = {
  rl_session:
    'RS_ENC_v3_eyJpZCI6MTc2MDM0MjQwMDEyMywiZXhwaXJlc0F0Ijo0MTAyNDQ0ODAwMDAwLCJ0aW1lb3V0IjoxODAwMDAwLCJhdXRvVHJhY2siOnRydWUsInNlc3Npb25TdGFydCI6dHJ1ZX0%3D',
};
const paths = [
  'context',
  'cookies',
  'resume',
  'extras',
  'pause-extras',
  'details',
  'snapshot',
  'exporter',
] as const;
const statuses = ['success', 'cancelled', 'error', 'timeout', 'incomplete'] as const;
// Exercise empty responses too: no provider call or response text is recorded.
const flows = paths.flatMap((path) =>
  (['context', 'cookies', 'resume', 'extras'].includes(path)
    ? statuses
    : (['success'] as const)
  ).map((status) => ({ path, status })),
);

type Bag = Record<string, unknown>;
async function send(
  bag: Bag,
  { path, status }: (typeof flows)[number],
  sampled = false,
): Promise<unknown[]> {
  const wire: TrackMessage[] = [];
  const analytics = new Analytics('WRITE_KEY', {
    dataPlaneUrl: 'http://127.0.0.1:1',
    flushAt: 1000,
    flushInterval: 3_600_000,
    beforeEnqueue(message) {
      wire.push(JSON.parse(JSON.stringify(message)) as TrackMessage);
      return null;
    },
  });
  setup({
    analytics,
    captureContent: false,
    sampleRates: sampled ? { ai_response_received: 0.9 } : {},
  });
  let snapshot: unknown;
  if (path === 'context' || path === 'cookies') {
    const run = () => {
      trackLimitReached({ ...identity, limitType: 'credits', context: bag });
      startInteraction({ ...identity, context: bag }).end({ status });
    };
    if (path === 'cookies') aiContext({ cookies }, run);
    else run();
  } else if (path === 'resume') {
    const paused = startInteraction({ ...identity, context: { keep: 'snapshot' } }).pause()!;
    delete paused.pause_token;
    wire.length = 0;
    startInteraction({ resume: paused, context: bag }).end({ status });
  } else if (path === 'extras' || path === 'pause-extras') {
    const interaction = startInteraction(identity);
    if (path === 'extras') interaction.end({ status, extraProperties: bag });
    else interaction.pause({ extraProperties: bag });
  } else if (path === 'details') {
    trackAction({ ...identity, actionType: 'shared', actionDetails: bag });
  } else if (path === 'snapshot') {
    const interaction = startInteraction({ ...identity, context: bag });
    snapshot = interaction.pause()!.context;
    interaction.end();
  } else {
    const exporter = new RudderStackSpanExporter({
      analytics,
      exportAllSpans: true,
      captureContent: false,
      extraProperties: bag,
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
    await new Promise<void>((resolve) => exporter.export([span], () => resolve()));
  }
  const bags = wire
    .filter(
      (event) =>
        !['extras', 'pause-extras'].includes(path) || event.event === 'ai_response_received',
    )
    .map((event) =>
      path === 'details'
        ? event.properties?.action_details
        : ['extras', 'pause-extras', 'exporter'].includes(path)
          ? event.properties
          : event.context,
    );
  for (const event of wire)
    expect(event.context).toHaveProperty('wrapperLibrary.name', '@rudderstack/ai');
  if (sampled)
    expect(wire.find((event) => event.event === 'ai_response_received')?.properties).toHaveProperty(
      'sample_rate',
      0.9,
    );
  if (path === 'snapshot') bags.push(snapshot);
  // A rejected app bag must never disable subsequent valid events.
  const count = wire.length;
  trackLimitReached({ ...identity, limitType: 'credits' });
  expect(wire).toHaveLength(count + 1);
  return bags;
}

const serializerCases = ['method', 'accessor', 'inherited', 'proxy'].flatMap((serializer) =>
  flows.map((flow) => ({ ...flow, serializer })),
);
const copiedSerializerCases = ['class', 'non-enumerable', 'accessor', 'inherited'].flatMap(
  (serializer) =>
    flows.flatMap((flow) =>
      (['extras', 'pause-extras'].includes(flow.path) ? [false, true] : [false]).map((sampled) => ({
        ...flow,
        serializer,
        sampled,
      })),
    ),
);
it.each(copiedSerializerCases)(
  'masks fields of a copied $serializer serializer bag during recovery through $path ($status, sampled $sampled)',
  async (flow) => {
    class MaskedBag {
      [key: string]: unknown;
      hidden = secret;
      wrapperLibrary = secret;
      bad = 1n;
      sample_rate = 'app-value';
      toJSON(): Bag {
        return { safe: 'redacted' };
      }
    }
    let bag: Bag = new MaskedBag();
    if (flow.serializer !== 'class') {
      bag = { hidden: secret, wrapperLibrary: secret, bad: 1n, sample_rate: 'app-value' };
      const toJSON = () => ({ safe: 'redacted' });
      if (flow.serializer === 'inherited') {
        delete bag.wrapperLibrary;
        Object.setPrototypeOf(bag, { toJSON, wrapperLibrary: secret });
      } else
        Object.defineProperty(
          bag,
          'toJSON',
          flow.serializer === 'accessor' ? { get: () => toJSON } : { value: toJSON },
        );
    }
    const cycle: Bag = {};
    cycle.self = cycle;
    bag.ordinary = cycle;
    expect(JSON.stringify(bag)).toBe('{"safe":"redacted"}');
    const bags = await send(bag, flow, flow.sampled);
    expect(bags.length).toBeGreaterThan(flow.path === 'snapshot' ? 1 : 0);
    expect(JSON.stringify(bags)).not.toContain(secret);
    expect(bag.hidden).toBe(secret);
    expect(bag.bad).toBe(1n);
    expect(bag.sample_rate).toBe('app-value');
    expect(cycle.self).toBe(cycle);
    if (flow.path === 'resume')
      for (const context of bags) expect(context).toHaveProperty('keep', 'snapshot');
  },
);
it.each(serializerCases)(
  'keeps $serializer serializer dependency failures masked through $path ($status)',
  async (flow) => {
    let bag: Bag = {
      hidden: secret,
      get guard(): boolean {
        throw new Error('masking guard unavailable');
      },
    };
    function toJSON(this: Bag): Bag {
      return this.guard ? { hidden: '[REDACTED]' } : { hidden: this.hidden };
    }
    if (flow.serializer === 'method') bag.toJSON = toJSON;
    else if (flow.serializer === 'accessor')
      Object.defineProperty(bag, 'toJSON', { enumerable: true, get: () => toJSON });
    else if (flow.serializer === 'inherited') Object.setPrototypeOf(bag, { toJSON });
    else
      bag = new Proxy(bag, {
        get: (target, key, receiver) =>
          key === 'toJSON' ? toJSON : (Reflect.get(target, key, receiver) as unknown),
      });
    expect(() => JSON.stringify(bag)).toThrow('masking guard unavailable');
    const bags = await send(bag, flow);
    expect(JSON.stringify(bags)).not.toContain(secret);
    expect(bag.hidden).toBe(secret);
    expect(() => bag.guard).toThrow('masking guard unavailable');
  },
);

const kinds = [
  { kind: 'number', make: () => new Number(3) },
  { kind: 'boolean', make: () => new Boolean(true) },
  { kind: 'string', make: () => new String('s') },
];
const prototypes = [
  { prototype: 'Object.prototype', proto: Object.prototype },
  { prototype: 'Array.prototype', proto: Array.prototype },
];
const boxedCases = kinds.flatMap((kind) =>
  prototypes.flatMap((proto) => flows.map((flow) => ({ ...kind, ...proto, ...flow }))),
);
it.each(boxedCases)(
  'masks JSON-ignored boxed $kind fields with $prototype through $path ($status)',
  async (test) => {
    const value = Object.setPrototypeOf(test.make(), test.proto) as Bag;
    value.hidden = secret;
    value.self = value;
    // Native JSON decides how to coerce a box with a replaced prototype.
    const expected: unknown = (JSON.parse(JSON.stringify({ value })) as Bag).value;
    const bags = await send({ value }, test);
    expect(bags.length).toBeGreaterThan(0);
    for (const bag of bags) {
      expect(bag).toHaveProperty('value');
      // The client transforms property values; contexts and snapshots retain native JSON.
      if (['context', 'cookies', 'resume', 'snapshot'].includes(test.path))
        expect(bag).toHaveProperty('value', expected);
    }
    expect(JSON.stringify(bags)).not.toContain(secret);
    expect(value.self).toBe(value);
    expect(value.hidden).toBe(secret);
    expect(Object.getPrototypeOf(value)).toBe(test.proto);
  },
);
