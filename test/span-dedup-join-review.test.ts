import { context } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { BasicTracerProvider } from '@opentelemetry/sdk-trace-base';
import { afterAll, expect, it } from 'vitest';
import { aiInteraction, currentInteraction, joinInteraction, span } from '../src/index.ts';
import { beginIntegrationSpan, withWrapperSpan } from '../src/core/span.ts';
import { wrapOpenAI } from '../src/openai/index.ts';
import { createSpanProcessor } from '../src/tracing/setup.ts';
import { setup } from './helpers.ts';
context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
afterAll(() => context.disable());
it.each(
  (['wrapper', 'integration'] as const).flatMap((kind) =>
    (['execute_tool', 'retrieval', 'invoke_agent'] as const).flatMap((operation) =>
      [false, true].map((adopt) => ({ kind, operation, adopt })),
    ),
  ),
)(
  'joined synthetic parent retains $kind coverage through $operation (adopt=$adopt)',
  async ({ kind, operation, adopt }) => {
    const a = setup({ emitSpans: true });
    const provider = new BasicTracerProvider({
      spanProcessors: [createSpanProcessor({ analytics: a, processor: 'simple' })],
    });
    const tracer = provider.getTracer('review');
    const attributes = { 'gen_ai.operation.name': 'chat', 'gen_ai.provider.name': 'openai' };
    const work = () =>
      span({ name: 'middleware', operation }, () =>
        tracer.startSpan('provider', { attributes }).end(),
      );
    const call = async () => {
      if (kind === 'wrapper') {
        const client = wrapOpenAI({
          chat: {
            completions: {
              create: async (_request: unknown) => {
                work();
                return {
                  id: 'r',
                  model: 'm',
                  choices: [],
                  usage: { prompt_tokens: 1, completion_tokens: 1 },
                };
              },
            },
          },
        });
        await client.chat.completions.create({ model: 'm', messages: [] });
      } else {
        const chat = beginIntegrationSpan(currentInteraction()!, 'integration model', 'chat')!;
        withWrapperSpan(chat.ctx, work);
        chat.end();
      }
    };
    await aiInteraction({ userId: 'u' }, (i) =>
      joinInteraction({ interactionId: i.id, parentSpanId: '1234567890abcdef' }, () =>
        adopt
          ? tracer.startActiveSpan('outer', { attributes }, async (outer) => {
              await call();
              outer.end();
            })
          : call(),
      ),
    );
    await provider.forceFlush();
    await provider.shutdown();
    expect(a.named('ai_otel_span').map((e) => e.properties.span_name)).toEqual([
      'middleware',
      kind === 'wrapper' ? 'chat m' : 'integration model',
    ]);
  },
);
