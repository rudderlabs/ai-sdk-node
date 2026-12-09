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
async function send(bag: Bag, { path, status }: (typeof flows)[number]): Promise<unknown[]> {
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
  setup({ analytics, captureContent: false });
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
  } else if (path === 'extras') {
    startInteraction(identity).end({ status, extraProperties: bag });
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
    .filter((event) => path !== 'extras' || event.event === 'ai_response_received')
    .map((event) =>
      path === 'details'
        ? event.properties?.action_details
        : path === 'extras' || path === 'exporter'
          ? event.properties
          : event.context,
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
