// SDK-7310: a value with no JSON form drops only the object key that holds it, as in Python, and the event is sent.
import { describe, expect, it } from 'vitest';
import {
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

it('a context getter that throws drops only its key', () => {
  const analytics = setup();
  const context = Object.defineProperty({ keep: 'x' }, 'boom', {
    enumerable: true,
    get() {
      throw new Error('getter');
    },
  });
  startInteraction({ ...identity, context }).end();
  expect(appContext(analytics.one('ai_response_received'))).toEqual({ keep: 'x' });
});
