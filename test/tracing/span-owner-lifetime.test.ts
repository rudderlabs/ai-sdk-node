import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ROOT_CONTEXT, trace, type Span } from '@opentelemetry/api';
import { BasicTracerProvider } from '@opentelemetry/sdk-trace-base';
import { expect, it } from 'vitest';
import { startInteraction, type PausedInteraction } from '../../src/index.ts';
import { beginIntegrationSpan, withWrapperSpan } from '../../src/core/span.ts';
import { wrapOpenAI } from '../../src/openai/index.ts';
import { createSpanProcessor } from '../../src/tracing/setup.ts';
import { checkedClient, setup } from '../helpers.ts';

const attributes = {
  'rudderstack.interaction_id': 'shared',
  'user.id': 'tenant-a',
  'gen_ai.conversation.id': 'conv-a',
  'gen_ai.operation.name': 'chat',
  'gen_ai.provider.name': 'openai',
  'gen_ai.request.model': 'private-model',
  'gen_ai.usage.input_tokens': 7,
  'gen_ai.output.messages': JSON.stringify([
    { role: 'assistant', parts: [{ type: 'text', content: 'tenant-a-secret' }] },
  ]),
};
function needsGcWorker(name: string): boolean {
  if (global.gc) return false;
  execFileSync(
    process.execPath,
    [
      fileURLToPath(new URL('./vitest.mjs', import.meta.resolve('vitest/package.json'))),
      'run',
      '--configLoader',
      'native',
      '--execArgv=--expose-gc',
      'test/tracing/span-owner-lifetime.test.ts',
      '-t',
      name,
    ],
    { env: process.env, stdio: 'pipe' },
  );
  return true;
}

it('keeps dropped paused owners until every in-flight span ends, then releases them (GC matrix)', async () => {
  if (needsGcWorker('dropped paused owners')) return;
  const gcMatrix = (['simple', 'batch'] as const).flatMap((processor) =>
    [false, true].flatMap((emitSpans) =>
      (['none', 'foreign', 'own'] as const).map((ambient) => ({ processor, emitSpans, ambient })),
    ),
  );
  const retained: string[] = [];
  for (const { processor, emitSpans, ambient } of gcMatrix) {
    setup({ emitSpans, emitLlmCalls: true, captureContent: true });
    const clientA = checkedClient();
    const clientB = checkedClient();
    const provider = new BasicTracerProvider({
      spanProcessors: [createSpanProcessor({ processor, productEvents: true })],
    });
    const foreign = ambient === 'foreign' ? startInteraction({ userId: 'tenant-c' }) : undefined;
    const saved = (() => {
      const a = startInteraction({
        interactionId: 'shared',
        userId: 'tenant-a',
        conversationId: 'conv-a',
        analytics: clientA,
      });
      const start = () => provider.getTracer('background').startSpan('private', { attributes });
      const routedStart = () =>
        ambient === 'own' ? a.run(start) : foreign ? foreign.run(start) : start();
      const spans = [routedStart(), routedStart()];
      return {
        ref: new WeakRef(a),
        snapshot: JSON.parse(JSON.stringify(a.pause())) as PausedInteraction,
        spans,
      };
    })();
    const b = startInteraction({ interactionId: 'shared', userId: 'tenant-b', analytics: clientB });
    try {
      for (let n = 0; n < 3; n++) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        global.gc!();
      }
      expect(saved.ref.deref()).toBeDefined();
      saved.spans[0]!.end();
      await provider.forceFlush();
      await new Promise<void>((resolve) => setImmediate(resolve));
      global.gc!();
      expect(saved.ref.deref()).toBeDefined();
      saved.spans[1]!.end();
      await provider.forceFlush();
      // Ending spans resumes their pinned owner. Pause it again to test weak pause retention.
      saved.ref.deref()!.pause();
      expect(clientA.named('ai_llm_response_received')).toHaveLength(2);
      expect(clientA.named('ai_response_received').at(-1)?.properties.llm_call_count).toBe(2);
      for (let n = 0; n < 20; n++) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        global.gc!();
        if (!saved.ref.deref()) break;
      }
      if (saved.ref.deref()) retained.push(`${processor}/${emitSpans}/${ambient}`);
      expect(saved.snapshot.interaction_id).toBe('shared');
      b.end();
      expect(clientB.named('ai_llm_response_received')).toHaveLength(0);
      expect(JSON.stringify(clientB.events)).not.toContain('tenant-a-secret');
      expect(saved.spans).toHaveLength(2);
    } finally {
      saved.ref.deref()?.end();
      b.end();
      foreign?.end();
      await provider.shutdown();
    }
  }
  expect(retained, 'ended spans must release each pinned owner').toEqual([]);
});

it('releases owners of covered model spans while retaining descendant routing (GC matrix)', async () => {
  if (needsGcWorker('covered model spans')) return;
  const retained: string[] = [];
  for (const processor of ['simple', 'batch'] as const) {
    for (const kind of ['wrapper', 'integration'] as const) {
      for (const productEvents of [false, true]) {
        const analytics = setup({ emitSpans: true, emitLlmCalls: true });
        const provider = new BasicTracerProvider({
          spanProcessors: [createSpanProcessor({ processor, productEvents })],
        });
        const tracer = provider.getTracer('app');
        const saved = await (async () => {
          const a = startInteraction({ userId: 'tenant-a' });
          let parent: Span | undefined;
          const work = () => {
            parent = tracer.startSpan('covered model', {
              attributes: {
                'gen_ai.operation.name': 'chat',
                'gen_ai.provider.name': 'openai',
                'gen_ai.request.model': 'm',
              },
            });
            parent.end();
          };
          await a.run(async () => {
            if (kind === 'wrapper') {
              await wrapOpenAI({
                chat: {
                  completions: {
                    create: async () => {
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
              }).chat.completions.create();
            } else {
              const sdk = beginIntegrationSpan(a, 'SDK model', 'chat')!;
              withWrapperSpan(sdk.ctx, work);
              sdk.end();
            }
          });
          return { ref: new WeakRef(a), snapshot: a.pause(), parent: parent! };
        })();
        // Detached descendants may finish after the covered model and SDK owner are gone.
        const child = tracer.startSpan(
          'detached child',
          {
            attributes: { 'gen_ai.operation.name': 'retrieval' },
          },
          trace.setSpan(ROOT_CONTEXT, saved.parent),
        );
        try {
          await provider.forceFlush();
          const sdk = analytics.one('ai_otel_span').properties;
          for (let n = 0; n < 20; n++) {
            await new Promise<void>((resolve) => setImmediate(resolve));
            global.gc!();
            if (!saved.ref.deref()) break;
          }
          if (saved.ref.deref()) retained.push(`${processor}/${kind}/${productEvents}`);
          child.end();
          await provider.forceFlush();
          expect(analytics.named('ai_otel_span')).toHaveLength(2);
          expect(analytics.named('ai_otel_span').at(-1)?.properties).toMatchObject({
            span_name: 'detached child',
            trace_id: sdk.trace_id,
            parent_span_id: sdk.span_id,
          });
          expect(saved.snapshot?.user_id).toBe('tenant-a');
          expect(saved.parent).toBeDefined();
        } finally {
          saved.ref.deref()?.end();
          child.end();
          await provider.shutdown();
        }
      }
    }
  }
  expect(retained, 'covered ended spans must release their SDK owners').toEqual([]);
});
