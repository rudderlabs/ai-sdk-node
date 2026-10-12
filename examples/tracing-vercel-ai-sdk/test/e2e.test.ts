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

it('sends one schema-valid ai_otel_span event per AI SDK span', async () => {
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
  expect(run.output()).toContain('shipped');

  const events = await dataPlane.waitFor((e) =>
    e.some((x) => String(x.properties?.span_name).startsWith('invoke_agent')),
  );
  assertSpanEventsConform(events);
  const names = events.map((e) => e.properties?.span_name);
  expect(names).toEqual(
    expect.arrayContaining([
      'invoke_agent gpt-5-mini',
      'chat gpt-5-mini',
      'execute_tool lookup_order',
    ]),
  );
  for (const event of events) {
    expect(event).toMatchObject({
      userId: 'user_123',
      anonymousId: 'session_456',
      context: { wrapperLibrary: { integration: 'tracing/vercel-ai-sdk' } },
    });
    expect(otlpErrors(event.properties?.otlp)).toEqual([]);
    if (hasCollector) expect((await postToCollector(event.properties?.otlp)).status).toBe(200);
  }
});
