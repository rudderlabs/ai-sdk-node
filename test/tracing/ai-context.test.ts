// Shared configuration and the join between AI events and span events.
import { trace } from '@opentelemetry/api';
import { afterEach, describe, expect, it } from 'vitest';
import { aiContext, aiInteraction, configure, startInteraction, VERSION } from '../../src/index.ts';
import { registerTracing, type TracingHandle } from '../../src/tracing/index.ts';
import { setup } from '../helpers.ts';

let handle: TracingHandle | undefined;
afterEach(async () => {
  await handle?.shutdown();
  handle = undefined;
  trace.disable();
});

const chat = (name = 'chat gpt-5') =>
  trace
    .getTracer('app')
    .startSpan(name, { attributes: { 'gen_ai.operation.name': 'chat' } })
    .end();

describe('shared configuration', () => {
  it('throws at registration without analytics or configure()', () => {
    configure({ analytics: null });
    expect(() => registerTracing()).toThrow(/configure\(\{ analytics \}\)/);
  });

  it('falls back to the configure() client, which needs no flush()', async () => {
    const analytics = setup();
    handle = registerTracing({ processor: 'simple' });
    chat();
    await handle.forceFlush();
    const [span] = analytics.named('ai_otel_span');
    expect(span!.context.wrapperLibrary).toEqual({
      name: '@rudderstack/ai',
      version: VERSION,
      integration: 'tracing',
    });
  });

  it.each([
    [true, undefined, true],
    [false, undefined, false],
    [true, false, false],
    [false, true, true],
  ])(
    'captureContent: configure(%s) and tracing option %s keep content: %s',
    async (configured, option, kept) => {
      const analytics = setup({ captureContent: configured });
      handle = registerTracing({
        processor: 'simple',
        ...(option === undefined ? {} : { captureContent: option }),
      });
      trace
        .getTracer('app')
        .startSpan('chat', { attributes: { 'gen_ai.input.messages': '[]' } })
        .end();
      await handle.forceFlush();
      const otlp = JSON.stringify(analytics.one('ai_otel_span').properties.otlp);
      expect(otlp.includes('gen_ai.input.messages')).toBe(kept);
    },
  );
});

describe('identity from the AI context', () => {
  it('tags spans with aiContext identity without overwriting span attributes', async () => {
    const analytics = setup();
    handle = registerTracing({ processor: 'simple' });
    aiContext({ userId: 'u-ctx', anonymousId: 'a-ctx', conversationId: 'c-ctx' }, () => {
      chat('plain');
      trace
        .getTracer('app')
        .startSpan('own', {
          attributes: {
            'gen_ai.operation.name': 'chat',
            'user.id': 'u-span',
            'gen_ai.conversation.id': 'c-span',
          },
        })
        .end();
    });
    chat('outside');
    aiContext({ userId: 'u-ctx', conversationId: 'c-ctx' }, () =>
      trace.getTracer('app').startSpan('GET /orders').end(),
    );
    await handle.forceFlush();
    const byName = Object.fromEntries(
      analytics.named('ai_otel_span').map((e) => [e.properties.span_name, e]),
    );
    expect(byName.plain).toMatchObject({
      userId: 'u-ctx',
      anonymousId: 'a-ctx',
      properties: { conversation_id: 'c-ctx' },
    });
    expect(byName.plain!.properties).not.toHaveProperty('interaction_id');
    expect(byName.own).toMatchObject({
      userId: 'u-span',
      anonymousId: 'a-ctx',
      properties: { conversation_id: 'c-span' },
    });
    // Non-AI spans get no gen_ai.* attribute, so the default filter still drops them.
    expect(byName['GET /orders']).toBeUndefined();
    expect(byName.outside!.userId).toBeUndefined();
    expect(byName.outside!.anonymousId).toBe(byName.outside!.properties.trace_id);
  });
});

it('keeps non-AI spans free of gen_ai attributes when every span is exported', async () => {
  const analytics = setup();
  handle = registerTracing({ processor: 'simple', exportAllSpans: true });
  aiContext({ userId: 'u-ctx', conversationId: 'c-ctx' }, () =>
    trace.getTracer('app').startSpan('GET /orders').end(),
  );
  await handle.forceFlush();
  const span = analytics.one('ai_otel_span');
  expect(span.userId).toBe('u-ctx');
  expect(span.properties).not.toHaveProperty('conversation_id');
});

describe('interaction join', () => {
  it('links ai_response_received.trace_id and span interaction_id', async () => {
    const analytics = setup();
    handle = registerTracing({ processor: 'simple' });
    await aiInteraction({ userId: 'u-1', conversationId: 'c-1' }, () => {
      chat('first');
      // A second trace inside the same interaction keeps the first trace id.
      chat('second');
    });
    await handle.forceFlush();
    const response = analytics.response();
    const spans = analytics.named('ai_otel_span');
    expect(spans).toHaveLength(2);
    expect(response.trace_id).toBe(spans[0]!.properties.trace_id);
    for (const span of spans) {
      expect(span).toMatchObject({
        userId: 'u-1',
        properties: { interaction_id: response.interaction_id, conversation_id: 'c-1' },
      });
    }
  });

  it('never overwrites a trace id the caller set', async () => {
    const analytics = setup();
    handle = registerTracing({ processor: 'simple' });
    const interaction = startInteraction({ userId: 'u-1', traceId: 'langfuse-trace' });
    interaction.run(() => chat());
    interaction.end();
    await handle.forceFlush();
    expect(analytics.response().trace_id).toBe('langfuse-trace');
    expect(analytics.one('ai_otel_span').properties.interaction_id).toBe(interaction.id);
  });
});
