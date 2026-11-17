import { createRequire } from 'node:module';
import { startMockLlmServer, type MockLlmServer } from '@internal/testkit';
import { metrics } from '@opentelemetry/api';
import { OpenAIInstrumentation } from '@opentelemetry/instrumentation-openai';
import { BasicTracerProvider } from '@opentelemetry/sdk-trace-base';
import type * as OpenAIModule from 'openai';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { aiInteraction, registerPrice } from '../src/index.ts';
import { wrapOpenAI } from '../src/openai/index.ts';
import { createSpanProcessor } from '../src/tracing/index.ts';
import { setup, type FakeAnalytics } from './helpers.ts';

const openaiModule = createRequire(import.meta.url)('openai') as typeof OpenAIModule;
const instrumentation = new OpenAIInstrumentation();
let analytics: FakeAnalytics | undefined;
const provider = new BasicTracerProvider({
  spanProcessors: [
    createSpanProcessor({
      analytics: { track: (message) => analytics?.track(message) },
      processor: 'simple',
      productEvents: true,
    }),
  ],
});
instrumentation.setTracerProvider(provider);
instrumentation.setMeterProvider(metrics.getMeterProvider());
// The official instrumentation 0.21 targets OpenAI <7; apply its patch to our supported 7 peer.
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
  await provider.shutdown();
  await llm.close();
});

describe.each([false, true])('instrumented Responses terminal usage, emitSpans=%s', (emitSpans) => {
  it.each(['failed', 'cancelled', 'completed'] as const)(
    '%s keeps only eligible amounts',
    async (status) => {
      const a = setup({ emitSpans, emitLlmCalls: true, credits: () => 7 });
      analytics = a;
      registerPrice('gpt-4o', { inputPerMtok: 1_000_000, outputPerMtok: 0 });
      llm.script('openai.responses', {
        json: {
          id: `response-${status}-${emitSpans}`,
          model: 'gpt-4o',
          object: 'response',
          status,
          output: [],
          error: status === 'failed' ? { code: 'server_error', message: 'provider failure' } : null,
          usage: {
            input_tokens: 10,
            output_tokens: 2,
            input_tokens_details: { cached_tokens: 0 },
            output_tokens_details: { reasoning_tokens: 0 },
          },
        },
      });
      const result = await aiInteraction({ userId: 'u' }, () =>
        wrapOpenAI(
          new openaiModule.OpenAI({
            apiKey: 'test',
            baseURL: llm.openaiBaseUrl,
            maxRetries: 0,
          }),
        ).responses.create({ model: 'gpt-4o', input: 'hello' }),
      );
      expect(result.status).toBe(status);
      const response = a.response();
      const call = a.one('ai_llm_response_received').properties;
      expect(response.llm_call_count).toBe(1);
      expect(response.total_input_tokens).toBe(10);
      if (status === 'completed') {
        expect(response).toMatchObject({
          response_status: 'success',
          total_cost_usd: 10,
          total_credits: 7,
        });
        expect(call).toMatchObject({ cost_usd: 10, credits: 7 });
      } else {
        expect(response).toMatchObject({
          response_status: status === 'failed' ? 'error' : 'cancelled',
          error_type: status === 'failed' ? 'api_error' : 'cancelled',
        });
        expect(response).not.toHaveProperty('total_cost_usd');
        expect(response).not.toHaveProperty('total_credits');
        expect(call).not.toHaveProperty('cost_usd');
        expect(call).not.toHaveProperty('credits');
        for (const row of response.usage_breakdown as Array<Record<string, unknown>>) {
          expect(row).not.toHaveProperty('cost_usd');
          expect(row).not.toHaveProperty('credits');
        }
      }
    },
  );
});
