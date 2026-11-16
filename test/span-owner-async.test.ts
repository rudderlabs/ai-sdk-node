import { context } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { BasicTracerProvider } from '@opentelemetry/sdk-trace-base';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { aiInteraction } from '../src/index.ts';
import { wrapOpenAI } from '../src/openai/index.ts';
import { RudderStackAgentsTraceProcessor } from '../src/openai-agents/index.ts';
import { CLIENT_FLUSH_TIMEOUT_MS } from '../src/core/task.ts';
import { createSpanProcessor } from '../src/tracing/setup.ts';
import { setup } from './helpers.ts';

context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
afterAll(() => context.disable());
const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));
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
    describe(`${mode} ${kind} owner exports`, () => {
      it.each(['blocking track', 'blocking mapping', 'throw', 'reject'] as const)(
        'runs %s after end returns and settles on delivery',
        async (behavior) => {
          const a = setup({ emitSpans: true, limits: { maxMapEntries: 10000 } });
          let ended = false;
          let ran = false;
          const observations: boolean[] = [];
          const block = () => {
            observations.push(ended);
            const until = performance.now() + 25;
            while (performance.now() < until) {
              /* simulate synchronous user work */
            }
          };
          const processor = createSpanProcessor({
            processor: mode,
            analytics: {
              track: (message: Parameters<typeof a.track>[0]) => {
                ran = true;
                observations.push(ended);
                if (behavior === 'blocking track') block();
                if (behavior === 'throw') throw new Error('delivery failed');
                if (behavior === 'reject') return Promise.reject(new Error('delivery failed'));
                a.track(message);
              },
            },
            extraProperties: () => {
              if (behavior === 'blocking mapping') block();
              return {};
            },
          });
          const provider = new BasicTracerProvider({ spanProcessors: [processor] });
          try {
            await aiInteraction({ userId: 'u' }, () =>
              provider
                .getTracer('app')
                .startActiveSpan('chat owner', { attributes: model }, async (span) => {
                  await joinedCall(kind);
                  span.end();
                  ended = true;
                  expect(ran).toBe(false);
                }),
            );
            // Even a microtask must not start the export.
            expect(ran).toBe(false);
            await processor.forceFlush();
            expect(ran).toBe(true);
            expect(observations.every(Boolean)).toBe(true);
            const spans = a.named('ai_otel_span');
            expect(spans).toHaveLength(1);
            expect(spans[0]!.properties.span_name === 'chat owner').toBe(
              !['throw', 'reject'].includes(behavior),
            );
          } finally {
            await provider.shutdown();
          }
        },
      );

      it.each(['forceFlush', 'shutdown'] as const)(
        '%s waits for scheduled and in-flight delivery before client flush',
        async (method) => {
          for (const succeeds of [true, false]) {
            const a = setup({ emitSpans: true });
            let release!: () => void;
            const gate = new Promise<void>((resolve) => {
              release = resolve;
            });
            let ran = false;
            let flushed = false;
            let finished = false;
            const processor = createSpanProcessor({
              processor: mode,
              analytics: {
                track: (message: Parameters<typeof a.track>[0]) => {
                  ran = true;
                  return gate.then(() => {
                    if (!succeeds) throw new Error('delivery failed');
                    a.track(message);
                  });
                },
                flush: () => {
                  flushed = true;
                },
              },
            });
            const provider = new BasicTracerProvider({ spanProcessors: [processor] });
            let waiting!: Promise<void>;
            try {
              await aiInteraction({ userId: 'u' }, () =>
                provider
                  .getTracer('app')
                  .startActiveSpan('chat owner', { attributes: model }, async (span) => {
                    await joinedCall(kind);
                    span.end();
                    waiting = processor[method]().then(() => {
                      finished = true;
                    });
                    expect(ran).toBe(false);
                  }),
              );
              await nextTurn();
              expect(ran).toBe(true);
              expect(flushed).toBe(false);
              expect(finished).toBe(false);
              expect(a.named('ai_otel_span')).toHaveLength(0);
              release();
              await waiting;
              expect(flushed).toBe(true);
              const spans = a.named('ai_otel_span');
              expect(spans).toHaveLength(1);
              expect(spans[0]!.properties.span_name === 'chat owner').toBe(succeeds);
            } finally {
              release();
              await provider.shutdown();
            }
          }
        },
      );
    });
  }

  it.each(['forceFlush', 'shutdown'] as const)(
    `${mode} %s bounds a hung owner wait without settling its fallback`,
    async (method) => {
      const errors: string[] = [];
      const a = setup({ emitSpans: true, onError: (_error, info) => errors.push(info.kind) });
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let flushed = false;
      const processor = createSpanProcessor({
        processor: mode,
        batchConfig: { exportTimeoutMillis: 25 },
        analytics: {
          track: (message: Parameters<typeof a.track>[0]) => gate.then(() => a.track(message)),
          flush: () => {
            flushed = true;
          },
        },
      });
      const provider = new BasicTracerProvider({ spanProcessors: [processor] });
      try {
        await aiInteraction({ userId: 'u' }, () =>
          provider
            .getTracer('app')
            .startActiveSpan('chat owner', { attributes: model }, async (span) => {
              await joinedCall('wrapper');
              span.end();
            }),
        );
        await nextTurn();
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        const waiting = processor[method]();
        await vi.advanceTimersByTimeAsync(mode === 'batch' ? 25 : CLIENT_FLUSH_TIMEOUT_MS);
        expect(await Promise.race([waiting.then(() => true), nextTurn().then(() => false)])).toBe(
          true,
        );
        expect(flushed).toBe(true);
        expect(errors).toContain('flush_timeout');
        expect(a.named('ai_otel_span')).toHaveLength(0);
        release();
        await nextTurn();
        expect(a.named('ai_otel_span').map((e) => e.properties.span_name)).toEqual(['chat owner']);
      } finally {
        vi.useRealTimers();
        release();
        await provider.shutdown();
      }
    },
  );
}
