import { context } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { BasicTracerProvider } from '@opentelemetry/sdk-trace-base';
import { afterAll, expect, it } from 'vitest';
import { aiInteraction } from '../src/index.ts';
import { wrapOpenAI } from '../src/openai/index.ts';
import { RudderStackAgentsTraceProcessor } from '../src/openai-agents/index.ts';
import { createSpanProcessor } from '../src/tracing/setup.ts';
import { setup } from './helpers.ts';

context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
afterAll(() => context.disable());
const model = { 'gen_ai.operation.name': 'chat', 'gen_ai.provider.name': 'openai' };

async function joinedCall(kind: 'wrapper' | 'integration'): Promise<void> {
  if (kind === 'wrapper') {
    const client = wrapOpenAI({
      chat: {
        completions: {
          create: async (_request: unknown) => ({
            id: 'r1',
            model: 'gpt-4o-mini',
            choices: [{ finish_reason: 'stop', message: { content: 'hi' } }],
            usage: { prompt_tokens: 2, completion_tokens: 1 },
          }),
        },
      },
    });
    await client.chat.completions.create({ model: 'gpt-4o-mini', messages: [] });
  } else {
    const processor = new RudderStackAgentsTraceProcessor();
    const span = {
      spanId: 'generation',
      traceId: 'agents-trace',
      parentId: null,
      startedAt: new Date().toISOString(),
      endedAt: new Date().toISOString(),
      spanData: {
        type: 'generation',
        model: 'gpt-4o-mini',
        usage: { input_tokens: 2, output_tokens: 1 },
      },
    } as unknown as Parameters<typeof processor.onSpanStart>[0];
    await processor.onSpanStart(span);
    await processor.onSpanEnd(span);
    await processor.onTraceEnd({ traceId: 'agents-trace' });
  }
}

for (const mode of ['simple', 'batch'] as const) {
  for (const kind of ['wrapper', 'integration'] as const) {
    it.each(['throw', 'reject', 'pending', 'blocking mapping'] as const)(
      `${mode} ${kind} sends the SDK span without tracing %s delivery`,
      async (behavior) => {
        const a = setup({ emitSpans: true });
        let exports = 0;
        const processor = createSpanProcessor({
          processor: mode,
          analytics: {
            track: () => {
              exports++;
              if (behavior === 'throw') throw new Error('delivery failed');
              if (behavior === 'reject') return Promise.reject(new Error('delivery failed'));
              return new Promise(() => {});
            },
          },
          extraProperties: () => {
            exports++;
            return {};
          },
          batchConfig: { exportTimeoutMillis: 25 },
        });
        const provider = new BasicTracerProvider({ spanProcessors: [processor] });
        await aiInteraction({ userId: 'u' }, () =>
          provider
            .getTracer('app')
            .startActiveSpan('chat owner', { attributes: model }, async (span) => {
              await joinedCall(kind);
              expect(a.named('ai_otel_span')).toHaveLength(1);
              expect(a.one('ai_otel_span').properties.span_id).toBe(span.spanContext().spanId);
              span.end();
            }),
        );
        await processor.forceFlush();
        await provider.shutdown();
        expect(exports).toBe(0);
        expect(a.named('ai_otel_span')).toHaveLength(1);
      },
    );
  }
}

it.each(['flush', 'shutdown'] as const)(
  '%s finishes an unread adopted stream without provider settlement',
  async (method) => {
    const { flush, shutdown } = await import('../src/index.ts');
    const a = setup({ emitSpans: true });
    const provider = new BasicTracerProvider({
      spanProcessors: [createSpanProcessor({ analytics: a })],
    });
    const client = wrapOpenAI({
      chat: {
        completions: {
          create: async (_request: unknown) =>
            (async function* () {
              yield { choices: [] };
            })(),
        },
      },
    });
    await aiInteraction({ userId: 'u' }, () =>
      provider
        .getTracer('app')
        .startActiveSpan('chat outer', { attributes: model }, async (span) => {
          await client.chat.completions.create({ model: 'm', messages: [], stream: true });
          span.end();
        }),
    );
    expect(await (method === 'flush' ? flush() : shutdown())).toBe(true);
    expect(a.named('ai_otel_span')).toHaveLength(1);
    await provider.shutdown();
    expect(a.named('ai_otel_span')).toHaveLength(1);
  },
);
