import { createRequire } from 'node:module';
import Analytics from '@rudderstack/rudder-sdk-node';
import { expect, it } from 'vitest';
import { configure, startInteraction, trackAction, trackLimitReached } from '../src/index.ts';
import { setup } from './helpers.ts';
import { RudderStackSpanExporter } from '../src/tracing/exporter.ts';
import { fixtureToSpan } from './tracing/helpers.ts';

const require = createRequire(import.meta.url);
const [clientMajor, clientMinor] = (
  require('@rudderstack/rudder-sdk-node/package.json') as { version: string }
).version
  .split('.')
  .map(Number);
// beforeEnqueue arrived in @rudderstack/rudder-sdk-node 3.1.0.
const hasBeforeEnqueue = clientMajor! > 3 || (clientMajor === 3 && clientMinor! >= 1);

const identity = { userId: 'u', conversationId: 'c', interactionId: 'i' };
const hidden = 'hidden-response-canary';
const serializer = () => ({
  response_text: hidden,
  toJSON(key: string) {
    return key === '__proto__' ? {} : { response_text: hidden };
  },
});
const invalidMap = (nested: boolean) =>
  Object.fromEntries([
    ['__proto__', nested ? { keep: 'x', bad: 1n } : serializer()],
    ['bad', 1n],
  ]);

it.each([false, true])(
  'keeps __proto__ as an own key during JSON recovery (nested %s)',
  (nested) => {
    const analytics = setup({ captureContent: false });
    const input = invalidMap(nested);
    trackLimitReached({ ...identity, limitType: 'credits', context: input });
    trackAction({ ...identity, actionType: 'shared', actionDetails: input });
    startInteraction(identity).end({ extraProperties: input });
    const expected = nested ? { keep: 'x' } : {};
    const context = analytics.one('ai_limit_reached').context;
    expect(Object.hasOwn(context, '__proto__')).toBe(true);
    expect(context.__proto__).toEqual(expected);
    expect(context.wrapperLibrary).toMatchObject({ name: '@rudderstack/ai' });
    for (const properties of [
      analytics.one('ai_user_action').properties.action_details,
      analytics.response(),
    ]) {
      const wire = JSON.parse(JSON.stringify(properties));
      expect(Object.hasOwn(wire, '__proto__')).toBe(true);
      expect(wire.__proto__).toEqual(expected);
    }
    expect(JSON.stringify(analytics.events)).not.toContain(hidden);
    expect(Object.hasOwn(input, '__proto__')).toBe(true);
    expect(input.bad).toBe(1n);
  },
);

it.skipIf(!hasBeforeEnqueue).each(['bigint', 'getter'] as const)(
  'preserves privacy and wrapperLibrary through the real client after %s recovery',
  (failure) => {
    setup({ captureContent: false });
    const wire: unknown[] = [];
    const analytics = new Analytics('WRITE_KEY', {
      dataPlaneUrl: 'http://127.0.0.1:1',
      flushAt: 1000,
      flushInterval: 3_600_000,
      beforeEnqueue(message) {
        wire.push(JSON.parse(JSON.stringify(message)));
        return null;
      },
    });
    configure({ analytics });
    const context = invalidMap(false);
    if (failure === 'getter')
      Object.defineProperty(context, 'bad', {
        enumerable: true,
        get() {
          throw new Error('getter');
        },
      });
    trackLimitReached({ ...identity, limitType: 'credits', context });
    for (const status of ['success', 'cancelled', 'error', 'timeout', 'incomplete'] as const)
      startInteraction({ ...identity, context }).end({ status });
    const interaction = startInteraction({ ...identity, context });
    interaction.pause();
    interaction.end();
    expect(wire.length).toBeGreaterThanOrEqual(7);
    for (const event of wire) {
      expect(event).toHaveProperty('context.wrapperLibrary.name', '@rudderstack/ai');
      expect(JSON.stringify(event)).not.toContain(hidden);
    }
  },
);

it.each([false, true])(
  'keeps __proto__ as an own key in exporter recovery (nested %s)',
  async (nested) => {
    const analytics = setup();
    const exporter = new RudderStackSpanExporter({
      analytics,
      exportAllSpans: true,
      extraProperties: { value: invalidMap(nested) },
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
    const event = JSON.parse(JSON.stringify(analytics.one('ai_otel_span')));
    expect(Object.hasOwn(event.properties.value, '__proto__')).toBe(true);
    expect(event.properties.value.__proto__).toEqual(nested ? { keep: 'x' } : {});
    expect(event.context.wrapperLibrary.name).toBe('@rudderstack/ai');
    expect(JSON.stringify(event)).not.toContain(hidden);
  },
);
