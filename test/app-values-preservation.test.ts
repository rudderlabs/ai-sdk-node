import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
import Analytics from '@rudderstack/rudder-sdk-node';
import { describe, expect, it } from 'vitest';
import {
  aiContext,
  configure,
  startInteraction,
  trackAction,
  trackLimitReached,
} from '../src/index.ts';
import { withSessionId } from '../src/core/cookies.ts';
import { appValues, MAX_DEPTH } from '../src/core/normalize.ts';
import { RudderStackSpanExporter } from '../src/tracing/exporter.ts';
import { fixtureToSpan } from './tracing/helpers.ts';
import { setup } from './helpers.ts';

const require = createRequire(import.meta.url);
const clientVersion = (require('@rudderstack/rudder-sdk-node/package.json') as { version: string })
  .version;
const [clientMajor, clientMinor] = clientVersion.split('.').map(Number);
const hasBeforeEnqueue = clientMajor! > 3 || (clientMajor === 3 && clientMinor! >= 1);

const identity = { userId: 'u', conversationId: 'c', interactionId: 'i' };
const testSpan = () =>
  fixtureToSpan({
    traceId: '1'.repeat(32),
    spanId: '2'.repeat(16),
    name: 'op',
    kind: 'internal',
    startTimeUnixNano: '1000000000',
    endTimeUnixNano: '2000000000',
    attributes: {},
  });

const exportExtras = async (extraProperties: Record<string, unknown>) => {
  const analytics = setup();
  const exporter = new RudderStackSpanExporter({
    analytics,
    exportAllSpans: true,
    extraProperties,
  });
  await new Promise<void>((resolve) =>
    exporter.export([testSpan()], (result) => {
      expect(result.code).toBe(0);
      resolve();
    }),
  );
  return analytics;
};

describe('app value container preservation', () => {
  it('returns original legal objects and arrays, including sparse arrays and NaN', () => {
    const shared = { value: NaN };
    const sparse: unknown[] = [shared];
    sparse.length = 3;
    sparse[2] = undefined;
    const input = { first: shared, second: shared, sparse };
    expect(appValues(input)).toBe(input);
    expect(appValues(sparse)).toBe(sparse);
    expect(1 in sparse).toBe(false);
  });

  it('copies only ancestors of cut edges and retains legal siblings', () => {
    const legal = { items: [1, 2] };
    const cyclic: Record<string, unknown> = { legal };
    cyclic.self = cyclic;
    const items = [legal, cyclic, legal];
    const input = { legal, items };
    const output = appValues(input);
    expect(output === input).toBe(false);
    expect(output.legal).toBe(legal);
    expect(output.items).not.toBe(items);
    expect(output.items[0]).toBe(legal);
    expect(output.items[2]).toBe(legal);
    expect(output.items[1]).toEqual({ legal });
    expect((output.items[1] as Record<string, unknown>).legal).toBe(legal);
    expect(cyclic.self).toBe(cyclic);
    expect(items[1]).toBe(cyclic);
  });

  it('checks depth again when the same subtree appears deeper', () => {
    const shared = { child: { leaf: true } };
    let deep: unknown = shared;
    for (let n = 0; n < MAX_DEPTH - 2; n++) deep = { child: deep };
    const input = { shallow: shared, deep };
    const output = appValues(input);
    expect(output.shallow).toBe(shared);
    expect(output.deep).not.toBe(deep);
    let cursor = output.deep as { child: unknown };
    for (let n = 0; n < MAX_DEPTH - 2; n++) cursor = cursor.child as { child: unknown };
    expect(cursor).toEqual({});
    expect(shared).toEqual({ child: { leaf: true } });
  });

  it.each(['end', 'pause', 'action'] as const)(
    'keeps shared references and live mutations in %s properties',
    (method) => {
      const analytics = setup();
      const shared = { value: 1 };
      const values = Object.freeze({ first: shared, second: shared });
      if (method === 'action') {
        trackAction({ ...identity, actionType: 'feedback_given', actionDetails: values });
      } else {
        const interaction = startInteraction(identity);
        interaction[method]({ extraProperties: values });
        if (method === 'pause') {
          interaction.resume();
          interaction.end();
        }
      }
      const raw =
        method === 'action'
          ? (analytics.one('ai_user_action').properties.action_details as Record<string, unknown>)
          : analytics.named('ai_response_received')[0]!.properties;
      expect(raw.first).toBe(shared);
      expect(raw.second).toBe(shared);
      shared.value = 2;
      expect(JSON.parse(JSON.stringify(raw))).toMatchObject({
        first: { value: 2 },
        second: { value: 2 },
      });
      expect(values).toEqual({ first: shared, second: shared });
    },
  );

  it.each(['end', 'pause', 'action'] as const)(
    'leaves legal shared getter reads to serialization for %s',
    (method) => {
      const analytics = setup();
      let reads = 0;
      const shared = {
        get value() {
          return ++reads;
        },
      };
      const values = { first: shared, second: shared };
      if (method === 'action') {
        trackAction({ ...identity, actionType: 'feedback_given', actionDetails: values });
      } else {
        const interaction = startInteraction(identity);
        interaction[method]({ extraProperties: values });
        if (method === 'pause') {
          interaction.resume();
          interaction.end();
        }
      }
      const raw =
        method === 'action'
          ? (analytics.one('ai_user_action').properties.action_details as Record<string, unknown>)
          : analytics.named('ai_response_received')[0]!.properties;
      expect(raw.first).toBe(shared);
      expect(raw.second).toBe(shared);
      expect(reads).toBe(method === 'action' ? 2 : 6);
    },
  );

  it('preserves base getter values at the real RudderStack client beforeEnqueue hook', (ctx) => {
    if (!hasBeforeEnqueue)
      ctx.skip(
        `beforeEnqueue requires @rudderstack/rudder-sdk-node 3.1.0 or later (installed ${clientVersion})`,
      );
    setup();
    let reads = 0;
    const shared = {
      get value() {
        return ++reads;
      },
    };
    let wire: unknown;
    const analytics = new Analytics('WRITE_KEY', {
      dataPlaneUrl: 'http://127.0.0.1:1',
      flushAt: 1000,
      flushInterval: 3_600_000,
      beforeEnqueue(message) {
        if (message.event === 'ai_response_received') {
          const properties = message.properties as Record<string, unknown>;
          wire = JSON.parse(JSON.stringify({ first: properties.first, second: properties.second }));
        }
        return null;
      },
    });
    configure({ analytics });
    startInteraction(identity).end({ extraProperties: { first: shared, second: shared } });
    expect(wire).toEqual({ first: { value: 7 }, second: { value: 7 } });
    expect(reads).toBe(7);
  });

  it('retains accessor descriptors when another edge in their container is cut', () => {
    let reads = 0;
    const input: Record<string, unknown> = {
      get value() {
        return ++reads;
      },
    };
    input.self = input;
    const output = appValues(input);
    expect(output === input).toBe(false);
    expect(reads).toBe(0);
    expect(Object.getOwnPropertyDescriptor(output, 'value')?.get).toBeDefined();
    expect(JSON.stringify(output)).toBe('{"value":1}');
    const items: unknown[] = [];
    items.push(items);
    Object.defineProperty(items, 1, { get: () => ++reads, enumerable: true });
    const kept = appValues(items);
    expect(kept === items).toBe(false);
    expect(reads).toBe(1);
    expect(kept).toHaveLength(1);
    expect(Object.getOwnPropertyDescriptor(kept, 0)?.get).toBeDefined();
    expect(JSON.stringify(kept)).toBe('[2]');
  });

  it('keeps exporter extra references without adding SDK properties to the app map', async () => {
    const value = { items: [1] };
    const extra = Object.freeze({ value });
    const analytics = await exportExtras(extra);
    expect(analytics.one('ai_otel_span').properties.value).toBe(value);
    value.items.push(2);
    expect(JSON.parse(JSON.stringify(analytics.one('ai_otel_span').properties)).value).toEqual({
      items: [1, 2],
    });
    expect(Object.keys(extra)).toEqual(['value']);
  });

  it('protects app maps when filtering, merging and inserting SDK context fields', () => {
    const analytics = setup({ captureContent: false });
    const value = Object.freeze({ keep: true });
    const inherited = Object.freeze({ inherited: value, sessionId: 42 });
    const own = Object.freeze({ value, wrapperLibrary: Object.freeze({ name: 'app' }) });
    const extras = Object.freeze({ value, responseStatus: 'custom', prompt_text: 'private' });
    const details = Object.freeze({ value, feedback_text: 'private' });
    aiContext({ context: inherited }, () => {
      startInteraction({ ...identity, context: own }).end({ extraProperties: extras });
      trackAction({ ...identity, actionType: 'feedback_given', actionDetails: details });
    });
    const response = analytics.response();
    expect(response.value).toBe(value);
    expect(response).not.toHaveProperty('responseStatus');
    expect(response).not.toHaveProperty('prompt_text');
    expect(analytics.one('ai_user_action').properties.action_details).toEqual({ value });
    expect(analytics.one('ai_response_received').context).toMatchObject({
      value: { keep: true },
      wrapperLibrary: { wrapperLibrary: { name: 'app' } },
    });
    expect(analytics.one('ai_user_action').context).toMatchObject({
      sessionId: 42,
      inherited: { keep: true },
    });
    expect(withSessionId(own, 43)).toMatchObject({ sessionId: 43, value });
    expect(Object.keys(own)).toEqual(['value', 'wrapperLibrary']);
    expect(extras.responseStatus).toBe('custom');
    expect(details.feedback_text).toBe('private');
  });
});

describe('foreign realm app values', () => {
  it.each([
    ['new Number(42)', 42],
    ['new String("ok")', 'ok'],
    ['new Boolean(true)', true],
    ['Object(Symbol("value"))', {}],
    ['new Date(0)', '1970-01-01T00:00:00.000Z'],
    ['new Map([["key", 1]])', {}],
    ['new Set([1])', {}],
    ['new ArrayBuffer(2)', {}],
    ['new SharedArrayBuffer(2)', {}],
    ['new Uint8Array([1, 2])', { 0: 1, 1: 2 }],
    ['new DataView(new ArrayBuffer(2))', {}],
  ])(
    'preserves %s in cut maps, context, extras and exporter output',
    async (expression, expected) => {
      const value: unknown = runInNewContext(expression);
      const input: Record<string, unknown> = { keep: 'x', value };
      input.self = input;
      const output = appValues(input);
      expect(output.value).toBe(value);
      expect(JSON.parse(JSON.stringify(output))).toEqual({ keep: 'x', value: expected });
      const analytics = setup();
      trackLimitReached({ ...identity, limitType: 'credits', context: input });
      startInteraction(identity).end({ extraProperties: input });
      expect(analytics.one('ai_limit_reached').context).toMatchObject({
        keep: 'x',
        value: expected,
      });
      expect(JSON.parse(JSON.stringify(analytics.response()))).toMatchObject({
        keep: 'x',
        value: expected,
      });
      const exported = await exportExtras(input);
      expect(JSON.parse(JSON.stringify(exported.one('ai_otel_span').properties))).toMatchObject({
        keep: 'x',
        value: expected,
      });
    },
  );

  it('leaves out only a foreign boxed BigInt that has no JSON form', async () => {
    const value: unknown = runInNewContext('Object(42n)');
    const input: Record<string, unknown> = { keep: 'x', value };
    input.self = input;
    expect(appValues(input).value).toBe(value);
    expect(() => JSON.stringify(appValues(input))).toThrow(TypeError);
    const analytics = setup();
    trackLimitReached({ ...identity, limitType: 'credits', context: input });
    startInteraction(identity).end({ extraProperties: input });
    expect(Object.keys(analytics.one('ai_limit_reached').context)).toEqual([
      'keep',
      'wrapperLibrary',
    ]);
    expect(analytics.response()).toMatchObject({ keep: 'x' });
    expect(analytics.response()).not.toHaveProperty('value');
    const exported = await exportExtras(input);
    const properties = exported.one('ai_otel_span').properties;
    expect(properties.keep).toBe('x');
    expect(properties).not.toHaveProperty('value');
  });

  describe('accessors on a copied container', () => {
    const overDeep = (): unknown => {
      let value: unknown = { leaf: true };
      for (let n = 0; n < 70; n++) value = { inner: value };
      return value;
    };
    const depthOf = (value: unknown): number => {
      let n = 0;
      for (let v = value as { inner?: unknown }; v && 'inner' in v; v = v.inner as typeof v) n++;
      return n;
    };
    const objectInput = () => {
      const input: Record<string, unknown> = {
        n: 2,
        get double() {
          return (this as { n: number }).n * 2;
        },
        get hasSelf() {
          return 'self' in this;
        },
        deep: overDeep(),
      };
      input.self = input;
      return input;
    };

    it('runs an object getter on the original object in context and extras', () => {
      const analytics = setup();
      const input = objectInput();
      const interaction = startInteraction({ ...identity, context: input });
      interaction.end({ extraProperties: input });
      const event = analytics.one('ai_response_received');
      for (const out of [event.context, event.properties]) {
        expect(out.double).toBe(4);
        // The receiver is the app object, which still has the cut key.
        expect(out.hasSelf).toBe(true);
        expect(out).not.toHaveProperty('self');
        expect(depthOf(out.deep)).toBeLessThan(MAX_DEPTH);
      }
    });

    it('returns an array whose only accessors are unchanged as is', () => {
      const items: unknown[] = ['a'];
      Object.defineProperty(items, 1, { get: () => 'g', enumerable: true, configurable: true });
      expect(appValues({ items }).items).toBe(items);
    });

    it('keeps an accessor before the first changed element at its index', () => {
      const items: unknown[] = [];
      Object.defineProperty(items, 0, { get: () => 'g', enumerable: true, configurable: true });
      items.push(overDeep(), 'z');
      const copied = appValues({ items }).items;
      expect(copied).not.toBe(items);
      expect(copied[0]).toBe('g');
      expect(depthOf(copied[1])).toBeLessThan(MAX_DEPTH);
      expect(copied[2]).toBe('z');
    });

    it('runs an array index accessor on the original array', () => {
      const analytics = setup();
      const items: unknown[] = ['a', overDeep()];
      const second = items[1];
      Object.defineProperty(items, 2, {
        get() {
          return (this as unknown[])[1] === second;
        },
        enumerable: true,
        configurable: true,
      });
      const input = { items };
      const interaction = startInteraction({ ...identity, context: input });
      interaction.end({ extraProperties: input });
      const event = analytics.one('ai_response_received');
      for (const out of [event.context, event.properties]) {
        const copied = out.items as unknown[];
        expect(copied[0]).toBe('a');
        expect(copied[2]).toBe(true);
        expect(depthOf(copied[1])).toBeLessThan(MAX_DEPTH);
      }
    });
  });
});
