import { trace } from '@opentelemetry/api';
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { NodeTracerProvider } from '@opentelemetry/sdk-trace-node';
import { afterAll, expect, it } from 'vitest';
import { aiInteraction, flush } from '../src/index.ts';
import { setup } from './helpers.ts';

// Another vendor's processor on the global provider (an APM, Langfuse): it must not see the
// classifier's own model call either.
const apm = new InMemorySpanExporter();
const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(apm)] });
provider.register();
afterAll(() => provider.shutdown());

it('runs the classifier with OpenTelemetry tracing suppressed', async () => {
  const tracer = trace.getTracer('test');
  const span = (name: string) => tracer.startActiveSpan(name, (s) => s.end());
  const analytics = setup({
    classifier: {
      classify: async () => {
        await Promise.resolve();
        span('classifier-call');
        return { intent: 'x', outcome: 'resolved' };
      },
    },
  });
  await aiInteraction({ userId: 'u', promptText: 'hi' }, (i) => {
    span('app-call');
    i.end({ responseText: 'ok' });
  });
  await flush();
  expect(analytics.named('ai_interaction_classified')).toHaveLength(1);
  expect(apm.getFinishedSpans().map((s) => s.name)).toEqual(['app-call']);
});
