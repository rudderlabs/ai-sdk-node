import { createRequire } from 'node:module';
import { createServer, type AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import {
  assertEventsConform,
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
const nextBin = createRequire(import.meta.url).resolve('next/dist/bin/next');
let llm: MockLlmServer;
let dataPlane: MockDataPlane;

const freePort = () =>
  new Promise<number>((resolve) => {
    const server = createServer().listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => resolve(port));
    });
  });

beforeAll(async () => {
  llm = await startMockLlmServer();
  dataPlane = await startMockDataPlane();
});
afterAll(async () => {
  await llm.close();
  await dataPlane.close();
});

it('joins the route handler spans to its ai_response_received', async () => {
  const port = await freePort();
  const run = runExample(nextBin, {
    cwd,
    args: ['dev', '--hostname', '127.0.0.1', '--port', String(port)],
    env: {
      OPENAI_API_KEY: 'test-key',
      OPENAI_BASE_URL: llm.openaiBaseUrl,
      RUDDERSTACK_WRITE_KEY: 'test-write-key',
      RUDDERSTACK_DATA_PLANE_URL: dataPlane.url,
      NEXT_TELEMETRY_DISABLED: '1',
    },
  });
  try {
    await run.waitForOutput(/Ready in/, 60_000);
    const res = await fetch(`http://127.0.0.1:${port}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-user-id': 'user_42' },
      body: JSON.stringify({ message: 'Where is my order 98765?', conversationId: 'conv_7' }),
    });
    expect(res.status, run.output()).toBe(200);
    expect(((await res.json()) as { text: string }).text).toContain('shipped');

    // The batch span processor and the RudderStack client both flush on a timer.
    const events = await dataPlane.waitFor(
      (e) =>
        e.some((x) => x.event === 'ai_response_received') &&
        e.some((x) => x.properties?.span_name === 'ai.generateText'),
      40_000,
    );
    const spans = events.filter((e) => e.event === 'ai_otel_span');
    const aiEvents = events.filter((e) => e.event !== 'ai_otel_span');
    assertSpanEventsConform(spans);
    assertEventsConform(aiEvents);

    const response = aiEvents.find((e) => e.event === 'ai_response_received')!;
    expect(response).toMatchObject({
      userId: 'user_42',
      properties: { conversation_id: 'conv_7' },
    });
    // LegacyOpenTelemetry only: no duplicate invoke_agent tree from a second integration.
    const names = spans.map((e) => e.properties?.span_name);
    expect(names).toEqual(
      expect.arrayContaining(['ai.generateText', 'ai.generateText.doGenerate', 'ai.toolCall']),
    );
    expect(names.filter((n) => n === 'ai.generateText')).toHaveLength(1);
    expect(names.some((n) => String(n).startsWith('invoke_agent'))).toBe(false);
    for (const span of spans) {
      expect(span).toMatchObject({
        userId: 'user_42',
        context: { wrapperLibrary: { integration: 'tracing/vercel-ai-sdk' } },
        properties: {
          trace_id: response.properties?.trace_id,
          interaction_id: response.properties?.interaction_id,
          conversation_id: 'conv_7',
        },
      });
      expect(otlpErrors(span.properties?.otlp)).toEqual([]);
      if (hasCollector) expect((await postToCollector(span.properties?.otlp)).status).toBe(200);
    }
  } finally {
    await run.stop();
  }
});
