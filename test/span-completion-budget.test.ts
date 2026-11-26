import { context } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { BasicTracerProvider } from '@opentelemetry/sdk-trace-base';
import { afterAll, expect, it } from 'vitest';
import {
  beginIntegrationSpan,
  beginWrapperSpan,
  finishWrapperSpan,
  withWrapperSpan,
} from '../src/core/span.ts';
import { aiInteraction, currentInteraction } from '../src/index.ts';
import { wrapOpenAI } from '../src/openai/index.ts';
import type { OtlpTraceRequest } from '../src/tracing/otlp.ts';
import { createSpanProcessor } from '../src/tracing/setup.ts';
import { jsonByteLength } from '../src/tracing/truncate.ts';
import { setup } from './helpers.ts';
import { nestedSpanWork } from './tracing/span-helpers.ts';
context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
afterAll(() => context.disable());
const model = { 'gen_ai.operation.name': 'chat', 'gen_ai.provider.name': 'openai' };
it.each([false, true])('sheds an oversized streamed completion inner=%s', async (inner) => {
  const analytics = setup({ emitSpans: true, captureContent: true });
  const provider = new BasicTracerProvider({
    spanProcessors: [createSpanProcessor({ analytics, processor: 'simple' })],
  });
  const tracer = provider.getTracer('stream-completion');
  const client = wrapOpenAI({
    chat: {
      completions: {
        create: async (_: unknown) => {
          if (inner) tracer.startSpan('inner', { attributes: model }).end();
          return (async function* () {
            yield {
              id: 'r',
              model: 'response'.repeat(10_000),
              choices: [
                { index: 0, delta: { role: 'assistant', content: 'ok' }, finish_reason: null },
              ],
            };
            yield {
              id: 'r',
              model: 'response'.repeat(10_000),
              choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
              usage: { prompt_tokens: 2, completion_tokens: 1 },
            };
          })();
        },
      },
    },
  });
  try {
    await aiInteraction({ userId: 'u' }, async () => {
      const work = async () => {
        const stream = await client.chat.completions.create({
          model: 'm',
          messages: [],
          stream: true,
        });
        const chunks = [];
        for await (const chunk of stream) chunks.push(chunk);
        expect(chunks).toHaveLength(2);
      };
      if (inner) await work();
      else
        await tracer.startActiveSpan('outer', { attributes: model }, async (span) => {
          // Completion arrives after the replaced OTel span has ended.
          const pending = work();
          span.end();
          await pending;
        });
    });
    await provider.forceFlush();
    const message = analytics.one('ai_otel_span');
    expect(jsonByteLength(message)).toBeLessThanOrEqual(32_000);
    expect(message.properties).toMatchObject({ truncated: true, status_code: 'ok' });
    expect(message.properties.gen_ai).toMatchObject({ operation_name: 'chat', request_model: 'm' });
  } finally {
    await provider.shutdown();
  }
});
const cases = (['wrapper', 'integration'] as const).flatMap((kind) =>
  [false, true].flatMap((inner) => [30100, 30200, 30400].map((bytes) => ({ kind, inner, bytes }))),
);

const providers = [
  { provider: 'openai', integration: 'openai' },
  { provider: 'anthropic', integration: 'anthropic' },
  { provider: 'google.genai', integration: 'google-genai' },
  { provider: 'aws.bedrock', integration: 'bedrock' },
] as const;
it.each(
  providers.flatMap((call) =>
    [false, true].flatMap((inner) => [false, true].map((failed) => ({ call, inner, failed }))),
  ),
)(
  'sheds completion enrichment for $call.provider inner=$inner failed=$failed',
  async ({ call, inner, failed }) => {
    const analytics = setup({ emitSpans: true, captureContent: true });
    const provider = new BasicTracerProvider({
      spanProcessors: [createSpanProcessor({ analytics, processor: 'simple' })],
    });
    const tracer = provider.getTracer('completion-siblings');
    try {
      await aiInteraction({ userId: 'u' }, async (interaction) => {
        const work = () => {
          const span = beginWrapperSpan(interaction, Date.now(), { ...call, model: 'm' })!;
          withWrapperSpan(span, () => {
            if (inner) tracer.startSpan('inner', { attributes: model }).end();
          });
          span.finishedAt = span.startedAt + 5000;
          finishWrapperSpan(
            span,
            interaction,
            {
              ...call,
              requestedModel: 'request'.repeat(10_000),
              model: 'response'.repeat(10_000),
              responseId: 'id'.repeat(20_000),
              inputTokens: 2,
              outputTokens: 1,
              finishReason: 'reason'.repeat(10_000),
              ...(failed ? { errorType: 'cancelled' } : {}),
            },
            {
              outputText: 'ok',
              outputToolCalls: [{ name: 'tool', arguments: Array(1_000).fill('argument') }],
            },
          );
        };
        if (inner) work();
        else
          tracer.startActiveSpan('outer', { attributes: model }, (span) => {
            work();
            span.end();
          });
      });
      await provider.forceFlush();
      const message = analytics.one('ai_otel_span');
      expect(jsonByteLength(message)).toBeLessThanOrEqual(32_000);
      expect(message.properties).toMatchObject({
        truncated: true,
        status_code: failed ? 'error' : 'ok',
      });
      expect(new Date(message.timestamp!).toISOString()).toBe(message.properties.end_time);
      expect(message.properties.gen_ai).toMatchObject({
        operation_name: 'chat',
        provider_name: call.provider,
        request_model: 'm',
      });
    } finally {
      await provider.shutdown();
    }
  },
);

it.each([false, true])(
  'keeps ordinary oversized integration delivery with suppression=%s',
  async (suppress) => {
    const analytics = setup({ emitSpans: true, captureContent: true });
    const provider = new BasicTracerProvider({
      spanProcessors: [createSpanProcessor({ analytics, processor: 'simple' })],
    });
    const tracer = provider.getTracer('integration-enrichment');
    try {
      await aiInteraction({ userId: 'u' }, async (interaction) => {
        const span = beginIntegrationSpan(interaction, 'integration', 'chat', undefined, model)!;
        withWrapperSpan(span.ctx, () => {
          if (suppress) tracer.startSpan('inner', { attributes: model }).end();
        });
        span.setAttributes({
          'gen_ai.response.model': 'response'.repeat(10_000),
          'gen_ai.input.messages': Array(1_000).fill('input'),
          'custom.enrichment': Array(10_000).fill(123),
        });
        span.end(new Error('provider failed'));
      });
      await provider.forceFlush();
      expect(analytics.named('ai_otel_span')).toHaveLength(suppress ? 1 : 0);
      if (suppress) {
        const message = analytics.one('ai_otel_span');
        expect(jsonByteLength(message)).toBeLessThanOrEqual(32_000);
        expect(message.properties).toMatchObject({ truncated: true, status_code: 'error' });
        expect(message.properties.gen_ai).toMatchObject({
          operation_name: 'chat',
          provider_name: 'openai',
        });
      }
    } finally {
      await provider.shutdown();
    }
  },
);
it.each(cases)(
  'destination boundary $kind inner=$inner bytes=$bytes',
  async ({ kind, inner, bytes }) => {
    const a = setup({ emitSpans: true });
    const provider = new BasicTracerProvider({
      spanProcessors: [createSpanProcessor({ analytics: a, processor: 'simple' })],
    });
    const tracer = provider.getTracer('review');
    let called = 0;
    const work = nestedSpanWork(
      () => {
        called++;
      },
      inner,
      tracer,
      model,
    );
    await aiInteraction(
      { userId: 'u', context: { traits: { blob: 'a'.repeat(bytes) } } },
      async () => {
        const call = async () => {
          if (kind === 'integration') {
            const s = beginIntegrationSpan(currentInteraction()!, 'integration model', 'chat')!;
            withWrapperSpan(s.ctx, work);
            s.setAttributes({
              'gen_ai.provider.name': 'openai',
              'gen_ai.request.model': 'm',
              'gen_ai.response.model': 'm',
              'gen_ai.response.id': 'r',
              'gen_ai.usage.input_tokens': 2,
              'gen_ai.usage.output_tokens': 1,
            });
            s.end();
          } else {
            const c = wrapOpenAI({
              chat: {
                completions: {
                  create: async (_: unknown) => {
                    work();
                    return {
                      id: 'r',
                      model: 'm',
                      choices: [
                        {
                          index: 0,
                          finish_reason: 'stop',
                          message: { role: 'assistant', content: 'ok' },
                        },
                      ],
                      usage: { prompt_tokens: 2, completion_tokens: 1 },
                    };
                  },
                },
              },
            });
            const result = await c.chat.completions.create({ model: 'm', messages: [] });
            expect(result.choices[0]!.message.content).toBe('ok');
          }
        };
        if (inner) await call();
        else
          await tracer.startActiveSpan('outer', { attributes: model }, async (s) => {
            await call();
            s.end();
          });
      },
    );
    await provider.forceFlush();
    await provider.shutdown();
    const spans = a.named('ai_otel_span');
    expect(called).toBe(1);
    expect(spans).toHaveLength(1);
    const message = spans[0]!;
    expect(jsonByteLength(message)).toBeLessThanOrEqual(32_000);
    if (bytes === 30400) {
      expect(message.properties.span_name).toBe(inner ? 'inner' : 'outer');
    } else {
      expect(message.properties.span_name).toBe(
        kind === 'wrapper' ? 'chat m' : 'integration model',
      );
      expect(message.properties.truncated).toBe(true);
      expect(message.properties.gen_ai).toMatchObject({ operation_name: 'chat' });
      const otlp = (message.properties.otlp as OtlpTraceRequest).resourceSpans[0].scopeSpans[0]
        .spans[0];
      expect(otlp.traceId).toBe(message.properties.trace_id);
      expect(otlp.spanId).toBe(message.properties.span_id);
      expect(otlp.status.code).toBe(1);
      expect(message.properties.status_code).toBe('ok');
      expect(BigInt(otlp.endTimeUnixNano)).toBeGreaterThanOrEqual(BigInt(otlp.startTimeUnixNano));
      expect(message.properties).toMatchObject({
        interaction_id: expect.any(String),
        start_time: expect.any(String),
        end_time: expect.any(String),
        duration_ms: expect.any(Number),
      });
      if (kind === 'wrapper')
        expect(message.properties.gen_ai).toMatchObject({
          provider_name: 'openai',
          request_model: 'm',
        });
    }
  },
);

it.each([false, true])(
  'completion timestamp after mandatory enrichment inner=%s',
  async (inner) => {
    const a = setup({ emitSpans: true });
    const provider = new BasicTracerProvider({
      spanProcessors: [createSpanProcessor({ analytics: a, processor: 'simple' })],
    });
    const tracer = provider.getTracer('timestamp');
    try {
      await aiInteraction({ userId: 'u' }, async (i) => {
        const call = () => {
          const start = Date.now();
          const s = beginIntegrationSpan(
            i,
            'integration',
            'chat',
            undefined,
            { ...model, 'gen_ai.request.model': 'm' },
            start,
          )!;
          withWrapperSpan(s.ctx, () => {
            if (inner) tracer.startSpan('inner', { attributes: model }).end();
          });
          s.setAttributes({ 'gen_ai.request.model': 'm'.repeat(40000) });
          s.end(undefined, start + 5000);
        };
        if (inner) call();
        else
          tracer.startActiveSpan('outer', { attributes: model }, (s) => {
            call();
            s.end();
          });
      });
      await provider.forceFlush();
      const events = a.named('ai_otel_span');
      expect(events).toHaveLength(1);
      for (const e of events)
        expect(new Date(e.timestamp!).toISOString()).toBe(e.properties.end_time);
    } finally {
      await provider.shutdown();
    }
  },
);
