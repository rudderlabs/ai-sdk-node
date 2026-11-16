import { createRequire } from 'node:module';
import { context } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import { registerInstrumentations } from '@opentelemetry/instrumentation';
import { OpenAIInstrumentation } from '@opentelemetry/instrumentation-openai';
import type OpenAI from 'openai';
import { afterAll, expect, it } from 'vitest';
import { aiInteraction, configure } from '../src/index.ts';
import { wrapOpenAI } from '../src/openai/index.ts';
import { createSpanProcessor } from '../src/tracing/setup.ts';
import { setup } from './helpers.ts';

context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
afterAll(() => context.disable());
it('real example OpenAI instrumentation reaches APM in traces-only and both modes', async () => {
  const analytics = setup();
  const apm = new InMemorySpanExporter();
  const provider = new BasicTracerProvider({
    spanProcessors: [
      createSpanProcessor({ analytics, processor: 'simple' }),
      new SimpleSpanProcessor(apm),
    ],
  });
  const cleanup = registerInstrumentations({
    tracerProvider: provider,
    instrumentations: [new OpenAIInstrumentation()],
  });
  try {
    // Use the example's exact, supported dependency rather than the root's OpenAI 7.x.
    const require = createRequire(
      new URL('../examples/tracing-openai-instrumentation/src/index.ts', import.meta.url),
    );
    const { default: OpenAIClient } = require('openai') as {
      default: typeof OpenAI;
    };
    const raw = new OpenAIClient({
      apiKey: 'test',
      maxRetries: 0,
      fetch: async () =>
        new Response(
          JSON.stringify({
            id: 'r',
            object: 'chat.completion',
            model: 'm',
            choices: [
              { index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } },
            ],
            usage: { prompt_tokens: 2, completion_tokens: 1 },
          }),
          { headers: { 'content-type': 'application/json' } },
        ),
    });
    for (const both of [false, true]) {
      configure({ emitSpans: both });
      analytics.events.length = 0;
      apm.reset();
      const client = both ? wrapOpenAI(raw) : raw;
      const ask = () => client.chat.completions.create({ model: 'm', messages: [] });
      const result = await provider
        .getTracer('example-request')
        .startActiveSpan('request', async (span) => {
          try {
            return both ? await aiInteraction({ userId: 'u' }, ask) : await ask();
          } finally {
            span.end();
          }
        });
      await provider.forceFlush();
      expect(result.choices[0]!.message.content).toBe('ok');
      const spans = apm.getFinishedSpans();
      expect(spans).toHaveLength(2);
      const instrumentation = spans.find((span) => span.name === 'chat m');
      expect(instrumentation).toBeDefined();
      const event = analytics.one('ai_otel_span');
      expect(event.properties.trace_id).toBe(instrumentation!.spanContext().traceId);
      if (both) {
        expect(event.properties.span_id).not.toBe(instrumentation!.spanContext().spanId);
        expect(JSON.stringify(event.properties.otlp)).toContain('rudderstack.span_source');
      } else {
        expect(event.properties.span_id).toBe(instrumentation!.spanContext().spanId);
      }
    }
  } finally {
    cleanup();
    await provider.shutdown();
  }
});
