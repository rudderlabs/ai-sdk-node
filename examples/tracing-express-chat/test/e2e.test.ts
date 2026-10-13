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

it('traces a chat request end to end and flushes on SIGTERM', async () => {
  const run = runExample('src/server.ts', {
    cwd,
    env: {
      PORT: '0',
      OPENAI_API_KEY: 'test-key',
      OPENAI_BASE_URL: llm.openaiBaseUrl,
      RUDDERSTACK_WRITE_KEY: 'test-write-key',
      RUDDERSTACK_DATA_PLANE_URL: dataPlane.url,
    },
  });
  try {
    const [, port] = await run.waitForOutput(/listening on (\d+)/);
    const res = await fetch(`http://127.0.0.1:${port}/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-user-id': 'user_42' },
      body: JSON.stringify({ message: 'Where is my order 98765?', sessionId: 'chat_7' }),
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('shipped');

    const bad = await fetch(`http://127.0.0.1:${port}/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(bad.status).toBe(400);
  } finally {
    expect(await run.stop(), run.output()).toBe(0);
  }

  const events = await dataPlane.waitFor((e) =>
    e.some((x) => String(x.properties?.span_name).startsWith('invoke_agent')),
  );
  assertSpanEventsConform(events);
  expect(events.map((e) => e.properties?.span_name)).toEqual(
    expect.arrayContaining([
      'invoke_agent gpt-5-mini',
      'chat gpt-5-mini',
      'execute_tool lookup_order',
    ]),
  );
  for (const event of events) {
    expect(event).toMatchObject({
      userId: 'user_42',
      anonymousId: 'chat_7',
      context: { wrapperLibrary: { integration: 'tracing/vercel-ai-sdk' } },
    });
    expect(otlpErrors(event.properties?.otlp)).toEqual([]);
    if (hasCollector) expect((await postToCollector(event.properties?.otlp)).status).toBe(200);
  }
});
