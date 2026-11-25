import { assertSpanEventsConform, startMockDataPlane } from '@internal/testkit';
import { trace } from '@opentelemetry/api';
import { resourceFromAttributes } from '@opentelemetry/resources';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import { NodeTracerProvider } from '@opentelemetry/sdk-trace-node';
import Analytics from '@rudderstack/rudder-sdk-node';
import { afterEach, describe, expect, it } from 'vitest';
import { aiInteraction } from '../../src/index.ts';
import { createSpanProcessor, registerTracing } from '../../src/tracing/setup.ts';
import { registerVercelAISDKTracing } from '../../src/tracing/vercel-ai-sdk/index.ts';
import { setup, unhandledRejectionListener } from '../helpers.ts';
import { createCapture } from './helpers.ts';

afterEach(() => {
  trace.disable();
});

describe('createSpanProcessor', () => {
  it.each(['batch', 'simple'] as const)(
    '%s processor exports on forceFlush and flushes the client',
    async (processor) => {
      const capture = createCapture();
      const spanProcessor = createSpanProcessor({
        analytics: capture.client,
        processor,
      });
      const provider = new BasicTracerProvider({ spanProcessors: [spanProcessor] });
      provider
        .getTracer('t')
        .startSpan('llm', { attributes: { 'gen_ai.operation.name': 'chat' } })
        .end();
      await spanProcessor.forceFlush();
      expect(capture.messages).toHaveLength(1);
      expect(capture.flushes()).toBeGreaterThanOrEqual(1);
      await provider.shutdown();
    },
  );
});

describe('waiting for classifications', () => {
  it.each(['forceFlush', 'shutdown'] as const)(
    '%s waits for a pending classification',
    async (method) => {
      const analytics = setup({
        classifier: {
          intents: ['refund'],
          classify: () =>
            new Promise((resolve) =>
              setTimeout(() => resolve({ intent: 'refund', outcome: 'resolved' }), 50),
            ),
        },
      });
      const spanProcessor = createSpanProcessor({ analytics: { track() {} } });
      await aiInteraction({ userId: 'u-1', promptText: 'refund please' }, () => 'answer');
      await spanProcessor[method]();
      expect(analytics.names()).toContain('ai_interaction_classified');
    },
  );
});

describe('identity propagation', () => {
  it.each([true, false])(
    'copies user.id and session.id to child spans (propagateIdentity=%s)',
    async (propagateIdentity) => {
      const capture = createCapture();
      const handle = registerTracing({
        analytics: capture.client,
        processor: 'simple',
        exportAllSpans: true,
        propagateIdentity,
      });
      const tracer = trace.getTracer('app');
      const ai = { 'gen_ai.operation.name': 'chat' };
      // The app tags its HTTP span; identity reaches AI descendants, also through a non-AI span,
      // but is never added to a non-AI span (other exporters see those).
      tracer.startActiveSpan(
        'root',
        { attributes: { 'user.id': 'u-1', 'session.id': 's-1' } },
        (root) => {
          tracer.startActiveSpan('child', { attributes: ai }, (child) => {
            tracer.startSpan('grandchild', { attributes: { ...ai, 'user.id': 'own' } }).end();
            child.end();
          });
          tracer.startActiveSpan('db', (db) => {
            tracer.startSpan('under-db', { attributes: ai }).end();
            db.end();
          });
          root.end();
        },
      );
      await handle.forceFlush();
      const ids = Object.fromEntries(
        capture.messages.map((m) => [m.properties.span_name, [m.userId, m.anonymousId]]),
      );
      expect(ids.root).toEqual(['u-1', 's-1']);
      expect(ids.db![0]).toBeUndefined();
      if (propagateIdentity) {
        expect(ids.child).toEqual(['u-1', 's-1']);
        expect(ids.grandchild).toEqual(['own', 's-1']);
        expect(ids['under-db']).toEqual(['u-1', 's-1']);
      } else {
        expect(ids.child![0]).toBeUndefined();
        expect(ids['under-db']![0]).toBeUndefined();
      }
      await handle.shutdown();
    },
  );
});

describe('registerTracing', () => {
  it('registers a global provider with extra processors and a resource', async () => {
    const capture = createCapture();
    const memory = new InMemorySpanExporter();
    const handle = registerTracing({
      analytics: capture.client,
      resource: resourceFromAttributes({ 'service.name': 'chat-api' }),
      spanProcessors: [new SimpleSpanProcessor(memory)],
    });
    const tracer = trace.getTracer('app');
    await tracer.startActiveSpan('root', async (root) => {
      tracer.startSpan('llm', { attributes: { 'gen_ai.request.model': 'gpt-5' } }).end();
      root.end();
    });
    await handle.forceFlush();
    expect(capture.messages.map((m) => m.properties.span_name)).toEqual(['llm']);
    expect(capture.messages[0]!.properties.parent_span_id).toBe(
      memory.getFinishedSpans()[1]!.spanContext().spanId,
    );
    expect(memory.getFinishedSpans()).toHaveLength(2);
    await handle.shutdown();
  });

  it('refuses to silently lose spans when another global tracer provider exists', async () => {
    const memory = new InMemorySpanExporter();
    const other = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(memory)] });
    other.register();
    const capture = createCapture();
    expect(() => registerTracing({ analytics: capture.client, processor: 'simple' })).toThrow(
      /createSpanProcessor/,
    );
    expect(() => registerVercelAISDKTracing({ analytics: capture.client })).toThrow(
      /createSpanProcessor/,
    );
    // The other vendor's provider still gets every span exactly once.
    trace
      .getTracer('app')
      .startSpan('llm', { attributes: { 'gen_ai.operation.name': 'chat' } })
      .end();
    expect(memory.getFinishedSpans().map((s) => s.name)).toEqual(['llm']);
    expect(capture.messages).toEqual([]);
    await other.shutdown();
  });

  it('leaves no unhandled rejection when the refused provider fails to shut down', async () => {
    const unhandled: unknown[] = [];
    const listener = unhandledRejectionListener(unhandled);
    process.on('unhandledRejection', listener);
    try {
      const capture = createCapture();
      const handle = registerTracing({ analytics: capture.client, processor: 'simple' });
      const failing = {
        onStart: () => undefined,
        onEnd: () => undefined,
        forceFlush: () => Promise.resolve(),
        shutdown: () => Promise.reject(new Error('exporter down')),
      };
      expect(() =>
        registerTracing({
          analytics: capture.client,
          processor: 'simple',
          spanProcessors: [failing],
        }),
      ).toThrow(/already/);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).toEqual([]);
      await handle.shutdown();
    } finally {
      process.off('unhandledRejection', listener);
    }
  });

  it('refuses a second registration instead of exporting nothing', async () => {
    const capture = createCapture();
    const handle = registerTracing({ analytics: capture.client, processor: 'simple' });
    expect(() => registerTracing({ analytics: capture.client, processor: 'simple' })).toThrow(
      /already/,
    );
    trace
      .getTracer('app')
      .startSpan('llm', { attributes: { 'gen_ai.operation.name': 'chat' } })
      .end();
    await handle.forceFlush();
    expect(capture.messages).toHaveLength(1);
    await handle.shutdown();
  });

  it('shares one provider with another vendor through createSpanProcessor', async () => {
    const memory = new InMemorySpanExporter();
    const capture = createCapture();
    const provider = new NodeTracerProvider({
      spanProcessors: [
        new SimpleSpanProcessor(memory),
        createSpanProcessor({ analytics: capture.client, processor: 'simple' }),
      ],
    });
    provider.register();
    trace
      .getTracer('app')
      .startSpan('llm', { attributes: { 'gen_ai.operation.name': 'chat' } })
      .end();
    await provider.forceFlush();
    expect(memory.getFinishedSpans()).toHaveLength(1);
    expect(capture.messages).toHaveLength(1);
    await provider.shutdown();
  });

  it('leaves the global provider alone with setGlobal: false', async () => {
    const capture = createCapture();
    const handle = registerTracing({ analytics: capture.client, setGlobal: false });
    trace
      .getTracer('app')
      .startSpan('llm', { attributes: { 'gen_ai.operation.name': 'chat' } })
      .end();
    handle.tracerProvider
      .getTracer('own')
      .startSpan('llm2', { attributes: { 'gen_ai.operation.name': 'chat' } })
      .end();
    await handle.forceFlush();
    expect(capture.messages.map((m) => m.properties.span_name)).toEqual(['llm2']);
    await handle.shutdown();
  });

  it('sends schema-valid events through the real RudderStack client to a data plane', async () => {
    const dataPlane = await startMockDataPlane();
    try {
      const analytics = new Analytics('test-write-key', {
        dataPlaneUrl: dataPlane.url,
        flushAt: 100,
        flushInterval: 60_000,
        logLevel: 'error',
      });
      const handle = registerTracing({ analytics, processor: 'simple' });
      const tracer = trace.getTracer('app');
      tracer
        .startSpan('chat gpt-5', {
          attributes: {
            'gen_ai.operation.name': 'chat',
            'gen_ai.provider.name': 'openai',
            'gen_ai.usage.input_tokens': 3,
            'user.id': 'user-1',
          },
        })
        .end();
      await handle.shutdown();
      const events = await dataPlane.waitFor((e) => e.length >= 1);
      expect(dataPlane.writeKeys.has('test-write-key')).toBe(true);
      expect(events[0]).toMatchObject({
        type: 'track',
        event: 'ai_otel_span',
        userId: 'user-1',
        context: {
          library: { name: 'analytics-node' },
          wrapperLibrary: { name: '@rudderstack/ai', integration: 'tracing' },
        },
        properties: { gen_ai: { provider_name: 'openai', input_tokens: 3 } },
      });
      assertSpanEventsConform(events);
    } finally {
      await dataPlane.close();
    }
  });
});
