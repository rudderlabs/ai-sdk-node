import { fileURLToPath } from 'node:url';
import {
  assertSpanEventsConform,
  hasCollector,
  otlpErrors,
  postToCollector,
  runExample,
  startMockDataPlane,
  startMockLlmServer,
  type MockDataPlane,
  type MockLlmServer,
} from '@internal/testkit';
import { afterAll, beforeAll, expect, it } from 'vitest';

const cwd = fileURLToPath(new URL('..', import.meta.url));
let llm: MockLlmServer;
let dataPlane: MockDataPlane;

beforeAll(async () => {
  llm = await startMockLlmServer();
  dataPlane = await startMockDataPlane();
});
afterAll(async () => {
  await llm.close();
  await dataPlane.close();
});

it('sends the OpenAI instrumentation span as a schema-valid event with identity', async () => {
  const run = runExample('src/index.ts', {
    cwd,
    env: {
      OPENAI_API_KEY: 'test-key',
      OPENAI_BASE_URL: llm.openaiBaseUrl,
      RUDDERSTACK_WRITE_KEY: 'test-write-key',
      RUDDERSTACK_DATA_PLANE_URL: dataPlane.url,
    },
  });
  expect(await run.exited, run.output()).toBe(0);

  const events = await dataPlane.waitFor((e) => e.length >= 1);
  assertSpanEventsConform(events);
  // The request span has no gen_ai.* attributes, so only the OpenAI span is exported.
  expect(events).toHaveLength(1);
  const [event] = events;
  expect(event).toMatchObject({
    userId: 'user_123',
    anonymousId: 'session_456',
    context: { wrapperLibrary: { name: '@rudderstack/ai', integration: 'tracing' } },
    properties: {
      span_name: 'chat gpt-5-mini',
      span_kind: 'client',
      gen_ai: { provider_name: 'openai', operation_name: 'chat', request_model: 'gpt-5-mini' },
    },
  });
  expect(event!.properties?.parent_span_id).toMatch(/^[0-9a-f]{16}$/);
  expect(otlpErrors(event!.properties?.otlp)).toEqual([]);
  if (hasCollector) expect((await postToCollector(event!.properties?.otlp)).status).toBe(200);
});

it('TRACING_SETUP=both sends product events and still one span for the call', async () => {
  dataPlane.events.length = 0;
  const run = runExample('src/index.ts', {
    cwd,
    env: {
      TRACING_SETUP: 'both',
      OPENAI_API_KEY: 'test-key',
      OPENAI_BASE_URL: llm.openaiBaseUrl,
      RUDDERSTACK_WRITE_KEY: 'test-write-key',
      RUDDERSTACK_DATA_PLANE_URL: dataPlane.url,
    },
  });
  expect(await run.exited, run.output()).toBe(0);

  const events = await dataPlane.waitFor((e) =>
    e.some((event) => event.event === 'ai_response_received'),
  );
  const apmLine = run.output().match(/^APM spans: (.+)$/m);
  expect(apmLine, run.output()).not.toBeNull();
  const apmSpans = JSON.parse(apmLine![1]!) as Array<{
    name: string;
    traceId: string;
    spanId: string;
  }>;
  const instrumentationSpan = apmSpans.find((span) => span.name === 'chat gpt-5-mini');
  expect(instrumentationSpan).toBeDefined();
  const spans = events.filter((event) => event.event === 'ai_otel_span');
  assertSpanEventsConform(spans);
  // The wrapper's span owns the call: the instrumentation span inside it is not exported.
  expect(spans).toHaveLength(1);
  // Inner instrumentation is covered; the SDK keeps its own IDs.
  expect(spans[0]!.properties?.span_id).not.toBe(instrumentationSpan!.spanId);
  expect(spans[0]!.properties?.trace_id).toBe(instrumentationSpan!.traceId);
  expect(JSON.stringify(spans[0]!.properties?.otlp)).toContain('"rudderstack.span_source"');
  const answer = events.find((event) => event.event === 'ai_response_received')!;
  expect(answer.properties).toMatchObject({ llm_call_count: 1 });
  expect(spans[0]!.properties?.interaction_id).toBe(answer.properties?.interaction_id);
});
