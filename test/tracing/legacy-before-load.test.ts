import { describe, expect, it, vi } from 'vitest';
import { ROOT_CONTEXT } from '@opentelemetry/api';
import { BasicTracerProvider } from '@opentelemetry/sdk-trace-base';

describe.each(['simple', 'batch'] as const)(
  'older interactions exist before loading current %s',
  (processor) => {
    describe.each(['ordered', 'tied', 'missing'] as const)('legacy creation times=%s', (order) => {
      it.each([false, true])(
        'B detached output never reaches A emitSpans=%s',
        async (emitSpans) => {
          vi.resetModules();
          const sharedGlobal = globalThis as typeof globalThis & Record<symbol, unknown>;
          const key = Symbol.for('@rudderstack/ai.state');
          const previousState = sharedGlobal[key];
          const exitListeners = new Set(process.listeners('beforeExit'));
          Reflect.deleteProperty(sharedGlobal, key);
          const old = await import('../fixtures/legacy-sdk/index.mjs');
          const ca = {
            events: [] as { event: string }[],
            track(e: { event: string }) {
              this.events.push(e);
            },
          };
          const cb = {
            events: [] as { event: string }[],
            track(e: { event: string }) {
              this.events.push(e);
            },
          };
          old.configure({
            analytics: cb,
            emitSpans,
            emitLlmCalls: true,
            captureContent: true,
            redact: false,
            classifier: null,
            flushOnExit: false,
          });
          const a = new old.Interaction({
            interactionId: 'preload-shared',
            userId: 'a',
            analytics: ca,
            startedAt: Date.now() - 1000,
          });
          a.pause();
          const b = new old.Interaction({
            interactionId: a.id,
            userId: 'b',
            analytics: cb,
            startedAt: order === 'ordered' ? Date.now() : a.startedAt,
          });
          if (order === 'missing') {
            Object.defineProperty(a, 'startedAt', { value: undefined });
            Object.defineProperty(b, 'startedAt', { value: undefined });
          }
          const { createSpanProcessor } = await import('../../src/tracing/setup.ts');
          const provider = new BasicTracerProvider({
            spanProcessors: [createSpanProcessor({ processor, productEvents: true })],
          });
          try {
            provider
              .getTracer('preload')
              .startSpan(
                'B private',
                {
                  attributes: {
                    'rudderstack.interaction_id': b.id,
                    'gen_ai.operation.name': 'chat',
                    'gen_ai.provider.name': 'openai',
                    'gen_ai.request.model': 'mock',
                    'gen_ai.completion.0.content': 'B_PRIVATE_AFTER_LOADING_CURRENT',
                  },
                },
                ROOT_CONTEXT,
              )
              .end();
            a.end();
            b.end();
            await provider.forceFlush();
            expect(
              JSON.stringify(ca.events),
              'B output leaked into earlier paused A',
            ).not.toContain('B_PRIVATE_AFTER_LOADING_CURRENT');
            expect(cb.events.filter((e) => e.event === 'ai_llm_response_received')).toHaveLength(
              order === 'ordered' ? 1 : 0,
            );
          } finally {
            a.end();
            b.end();
            await provider.shutdown();
            for (const listener of process.listeners('beforeExit')) {
              if (!exitListeners.has(listener)) process.removeListener('beforeExit', listener);
            }
            sharedGlobal[key] = previousState;
            vi.resetModules();
          }
        },
      );
    });
  },
);
