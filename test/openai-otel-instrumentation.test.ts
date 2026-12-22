// @opentelemetry/instrumentation-openai awaits the APIPromise it returns, so the wrapper must reuse
// that parse instead of reading the response body a second time.
import { createRequire } from 'node:module';
import { startMockLlmServer, type MockLlmServer } from '@internal/testkit';
import { metrics } from '@opentelemetry/api';
import { OpenAIInstrumentation } from '@opentelemetry/instrumentation-openai';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import type * as OpenAIModule from 'openai';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { aiInteraction } from '../src/index.ts';
import { wrapOpenAI } from '../src/openai/index.ts';
import { setup } from './helpers.ts';

// 0.21 registers for openai <7 only, so its patch is applied by hand to the openai 7 we support.
const openaiModule = createRequire(import.meta.url)('openai') as typeof OpenAIModule;
const exporter = new InMemorySpanExporter();
const instrumentation = new OpenAIInstrumentation();
instrumentation.setTracerProvider(
  new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] }),
);
// As registerInstrumentations does: the instrumentation creates its histograms here.
instrumentation.setMeterProvider(metrics.getMeterProvider());
const [definition] = (
  instrumentation as unknown as {
    init(): Array<{ patch(m: unknown): unknown; unpatch(m: unknown): unknown }>;
  }
).init();

let llm: MockLlmServer;
beforeAll(async () => {
  llm = await startMockLlmServer();
  definition!.patch(openaiModule);
});
afterAll(async () => {
  definition!.unpatch(openaiModule);
  instrumentation.disable();
  await llm.close();
});

const instrumented = () =>
  new openaiModule.OpenAI({ apiKey: 'test', baseURL: llm.openaiBaseUrl, maxRetries: 0 });
const messages = [{ role: 'user' as const, content: 'hello' }];
// Each test asks for its own model: an earlier test's span can end after the next one starts.
const instrumentationUsage = (model: string) =>
  exporter
    .getFinishedSpans()
    .filter((s) => s.attributes['gen_ai.request.model'] === model)
    .map((s) => s.attributes['gen_ai.usage.output_tokens']);

describe.each([false, true])('wrapOpenAI on an instrumented client, emitSpans %s', (emitSpans) => {
  it('chat.completions.create returns the parsed result, recorded by both', async () => {
    const analytics = setup({ emitSpans });
    const model = `gpt-4o-mini-chat-${emitSpans}`;
    const result = await aiInteraction({ userId: 'u1' }, () =>
      wrapOpenAI(instrumented()).chat.completions.create({ model, messages }),
    );
    expect(result.choices[0]!.message.content).toEqual(expect.any(String));
    expect(analytics.response()).toMatchObject({ llm_call_count: 1, response_status: 'success' });
    expect(instrumentationUsage(model)).toEqual([expect.any(Number)]);
  });

  it('withResponse() returns the parsed data and the raw response', async () => {
    const analytics = setup({ emitSpans });
    const model = `gpt-4o-mini-with-response-${emitSpans}`;
    const { data, response } = await aiInteraction({ userId: 'u1' }, () =>
      wrapOpenAI(instrumented()).chat.completions.create({ model, messages }).withResponse(),
    );
    expect(data.choices).toHaveLength(1);
    expect(instrumentationUsage(model)).toEqual([expect.any(Number)]);
    expect(response.status).toBe(200);
    expect(analytics.response()).toMatchObject({ llm_call_count: 1 });
  });

  it('a stream reaches the app, and the instrumentation as it would unwrapped', async () => {
    const analytics = setup({ emitSpans });
    const model = `gpt-4o-mini-stream-${emitSpans}`;
    const chunks = await aiInteraction({ userId: 'u1' }, async () => {
      const stream = await wrapOpenAI(instrumented()).chat.completions.create({
        model,
        messages,
        stream: true,
      });
      const seen = [];
      for await (const chunk of stream) seen.push(chunk);
      return seen;
    });
    expect(chunks.length).toBeGreaterThan(0);
    expect(analytics.response()).toMatchObject({ llm_call_count: 1, response_status: 'success' });
    // The instrumentation ends its span when the stream it saw is read: the app's stream. From
    // openai 7.80 a chat stream skips the `iterator` it wraps, so it records no span even without
    // wrapOpenAI, and then the wrapper has nothing to keep.
    const unwrapped = `${model}-unwrapped`;
    const stream = await instrumented().chat.completions.create({
      model: unwrapped,
      messages,
      stream: true,
    });
    for await (const _ of stream);
    const sees = instrumentationUsage(unwrapped).length > 0;
    expect(instrumentationUsage(model)).toEqual(sees ? [expect.any(Number)] : []);
  });

  it('responses.create returns the parsed result', async () => {
    const analytics = setup({ emitSpans });
    const model = `gpt-4o-mini-responses-${emitSpans}`;
    const result = await aiInteraction({ userId: 'u1' }, () =>
      wrapOpenAI(instrumented()).responses.create({ model, input: 'hello' }),
    );
    expect(result.output_text).toEqual(expect.any(String));
    expect(analytics.response()).toMatchObject({ llm_call_count: 1, response_status: 'success' });
    expect(instrumentationUsage(model)).toEqual([expect.any(Number)]);
  });
});
