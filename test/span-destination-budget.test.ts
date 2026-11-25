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
import { createSpanProcessor } from '../src/tracing/setup.ts';
import { setup } from './helpers.ts';
import { nestedSpanWork } from './tracing/span-helpers.ts';

context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
afterAll(() => context.disable());
const model = { 'gen_ai.operation.name': 'chat', 'gen_ai.provider.name': 'openai' };
const cases = (['wrapper', 'integration'] as const).flatMap((kind) =>
  [false, true].flatMap((inner) =>
    [28_000, 31_000, 31_500].map((bytes) => ({ kind, inner, bytes })),
  ),
);

it.each(cases)(
  'destination boundary $kind inner=$inner bytes=$bytes',
  async ({ kind, inner, bytes }) => {
    const analytics = setup({ emitSpans: true });
    const provider = new BasicTracerProvider({
      spanProcessors: [createSpanProcessor({ analytics, processor: 'simple' })],
    });

    const tracer = provider.getTracer('destination-budget');
    let called = 0;
    const work = nestedSpanWork(
      () => {
        called++;
      },
      inner,
      tracer,
      model,
    );
    try {
      await aiInteraction(
        { userId: 'u', context: { traits: { blob: 'a'.repeat(bytes) } } },
        async () => {
          const call = async () => {
            if (kind === 'integration') {
              const span = beginIntegrationSpan(
                currentInteraction()!,
                'integration model',
                'chat',
              )!;
              withWrapperSpan(span.ctx, work);
              span.end();
            } else {
              const client = wrapOpenAI({
                chat: {
                  completions: {
                    create: async (_: unknown) => {
                      work();
                      return {
                        id: 'r',
                        model: 'm',
                        choices: [],
                        usage: { prompt_tokens: 2, completion_tokens: 1 },
                      };
                    },
                  },
                },
              });
              await client.chat.completions.create({ model: 'm', messages: [] });
            }
          };
          if (inner) await call();
          else
            await tracer.startActiveSpan('outer', { attributes: model }, async (span) => {
              await call();
              span.end();
            });
        },
      );
      await provider.forceFlush();
      expect(called).toBe(1);
      const spans = analytics.named('ai_otel_span');
      expect(spans).toHaveLength(1);
      expect(spans[0]!.properties.span_name).toBe(
        bytes === 28_000
          ? kind === 'wrapper'
            ? 'chat m'
            : 'integration model'
          : inner
            ? 'inner'
            : 'outer',
      );
    } finally {
      await provider.shutdown();
    }
  },
);

const wrapperLibraries = [
  { provider: 'openai', integration: 'openai' },
  { provider: 'anthropic', integration: 'anthropic' },
  { provider: 'google.genai', integration: 'google-genai' },
  { provider: 'aws.bedrock', integration: 'bedrock' },
] as const;
it.each(wrapperLibraries.flatMap((call) => [false, true].map((inner) => ({ call, inner }))))(
  'shared wrapper budget for $call.integration inner=$inner',
  async ({ call, inner }) => {
    const analytics = setup({ emitSpans: true });
    const provider = new BasicTracerProvider({
      spanProcessors: [createSpanProcessor({ analytics, processor: 'simple' })],
    });
    const tracer = provider.getTracer('wrapper-budget');
    try {
      await aiInteraction(
        { userId: 'u', context: { traits: { blob: 'a'.repeat(31_000) } } },
        async (interaction) => {
          const work = () => {
            const span = beginWrapperSpan(interaction, Date.now(), { ...call, model: 'm' });
            withWrapperSpan(span, () => {
              if (inner) tracer.startSpan('inner', { attributes: model }).end();
            });
            finishWrapperSpan(span, interaction, {
              ...call,
              model: 'm',
              inputTokens: 2,
              outputTokens: 1,
            });
          };
          if (inner) work();
          else
            tracer.startActiveSpan('outer', { attributes: model }, (span) => {
              work();
              span.end();
            });
        },
      );
      await provider.forceFlush();
      expect(analytics.named('ai_otel_span')).toHaveLength(1);
      expect(analytics.one('ai_otel_span').properties.span_name).toBe(inner ? 'inner' : 'outer');
    } finally {
      await provider.shutdown();
    }
  },
);
