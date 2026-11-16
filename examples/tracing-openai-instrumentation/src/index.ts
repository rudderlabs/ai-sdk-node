// Minimal OpenAI example: the official OpenTelemetry OpenAI instrumentation creates GenAI spans and
// @rudderstack/ai/tracing sends each one to RudderStack as an `ai_otel_span` event.
// TRACING_SETUP=both also wraps the client with emitSpans: product events plus still one span per call.
import { createRequire } from 'node:module';
import { trace } from '@opentelemetry/api';
import { registerInstrumentations } from '@opentelemetry/instrumentation';
import { OpenAIInstrumentation } from '@opentelemetry/instrumentation-openai';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { aiInteraction, configure } from '@rudderstack/ai';
import { wrapOpenAI } from '@rudderstack/ai/openai';
import { registerTracing } from '@rudderstack/ai/tracing';
import Analytics from '@rudderstack/rudder-sdk-node';
import type OpenAI from 'openai';

const { RUDDERSTACK_WRITE_KEY, RUDDERSTACK_DATA_PLANE_URL } = process.env;
if (!RUDDERSTACK_WRITE_KEY || !RUDDERSTACK_DATA_PLANE_URL) {
  throw new Error('Set RUDDERSTACK_WRITE_KEY and RUDDERSTACK_DATA_PLANE_URL (see .env.example)');
}

const analytics = new Analytics(RUDDERSTACK_WRITE_KEY, {
  dataPlaneUrl: RUDDERSTACK_DATA_PLANE_URL,
});
const both = process.env.TRACING_SETUP === 'both';
if (both) configure({ analytics, emitSpans: true });
// The app's APM receives the original instrumentation span beside RudderStack's processor.
const apm = new InMemorySpanExporter();
const tracing = registerTracing({
  analytics,
  resource: resourceFromAttributes({ 'service.name': 'openai-instrumentation-example' }),
  spanProcessors: both ? [new SimpleSpanProcessor(apm)] : [],
});
registerInstrumentations({ instrumentations: [new OpenAIInstrumentation()] });

// The instrumentation patches `require('openai')`, so load the client after registering it and
// through require: a static ESM `import` would run first and bypass the patch.
const require = createRequire(import.meta.url);
const { default: OpenAIClient } = require('openai') as { default: typeof OpenAI };
const instrumented = new OpenAIClient(
  process.env.OPENAI_BASE_URL ? { baseURL: process.env.OPENAI_BASE_URL } : {},
);
// The wrapper's span owns the call; the processor drops the instrumentation span inside it.
const client = both ? wrapOpenAI(instrumented) : instrumented;
const ask = () =>
  client.chat.completions.create({
    model: process.env.OPENAI_MODEL ?? 'gpt-5-mini',
    messages: [{ role: 'user', content: 'Say hello in five words.' }],
  });

const tracer = trace.getTracer('openai-instrumentation-example');
// `user.id` / `session.id` on the request span flow to the OpenAI span (the RudderStack span
// processor copies them from parent to child) and become the event's userId / anonymousId.
await tracer.startActiveSpan(
  'handle support request',
  { attributes: { 'user.id': 'user_123', 'session.id': 'session_456' } },
  async (span) => {
    const completion = both
      ? await aiInteraction({ userId: 'user_123', anonymousId: 'session_456' }, ask)
      : await ask();
    console.log(`answer: ${completion.choices[0]?.message.content ?? ''}`);
    span.end();
  },
);

// InMemorySpanExporter clears its buffer on shutdown, so retain the flushed spans first.
await tracing.forceFlush();
const apmSpans = apm.getFinishedSpans().map((span) => ({
  name: span.name,
  traceId: span.spanContext().traceId,
  spanId: span.spanContext().spanId,
}));
await tracing.shutdown();
if (both) console.log(`APM spans: ${JSON.stringify(apmSpans)}`);
console.log('tracing shut down');
