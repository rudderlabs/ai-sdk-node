import { describe, expect, it } from 'vitest';
import { ROOT_CONTEXT } from '@opentelemetry/api';
import { BasicTracerProvider } from '@opentelemetry/sdk-trace-base';
import { Interaction } from '../../src/index.ts';
import { keyedCopyInteraction as OlderInteraction } from './keyed-copy.ts';
import { createSpanProcessor } from '../../src/tracing/setup.ts';
import { setup, checkedClient } from '../helpers.ts';

describe.each(['simple', 'batch'] as const)('%s shared SDK versions', (processor) => {
  describe.each([false, true])('emitSpans=%s', (emitSpans) => {
    it.each([false, true])(
      'alternating registrations (older copy creates third=%s)',
      async (third) => {
        setup({
          emitSpans,
          emitLlmCalls: true,
          captureContent: true,
          redact: false,
          toolBreakdown: true,
        });
        const ca = checkedClient(),
          cb = checkedClient(),
          cc = checkedClient();
        const a = OlderInteraction({
          interactionId: 'alternating-copies',
          userId: 'a',
          analytics: ca,
        });
        const b = new Interaction({ interactionId: a.id, userId: 'b', analytics: cb });
        const c = third
          ? OlderInteraction({ interactionId: a.id, userId: 'c', analytics: cc })
          : undefined;
        const provider = new BasicTracerProvider({
          spanProcessors: [createSpanProcessor({ processor, productEvents: true })],
        });
        try {
          provider
            .getTracer('alternating-copies')
            .startSpan(
              'newest private',
              {
                attributes: {
                  'rudderstack.interaction_id': a.id,
                  'gen_ai.operation.name': 'chat',
                  'gen_ai.provider.name': 'openai',
                  'gen_ai.request.model': 'gpt-mock',
                  'gen_ai.usage.input_tokens': 2,
                  'gen_ai.usage.output_tokens': 3,
                  'gen_ai.completion.0.content': 'NEWEST_PRIVATE_ALTERNATING_COPIES',
                },
              },
              ROOT_CONTEXT,
            )
            .end();
          a.end();
          b.end();
          c?.end();
          await provider.forceFlush();
          expect(JSON.stringify(ca.events)).not.toContain('NEWEST_PRIVATE_ALTERNATING_COPIES');
          const expected = third ? cc : cb,
            other = third ? cb : cc;
          expect(JSON.stringify(other.events)).not.toContain('NEWEST_PRIVATE_ALTERNATING_COPIES');
          expect(expected.named('ai_llm_response_received')).toHaveLength(0);
        } finally {
          a.end();
          b.end();
          c?.end();
          await provider.shutdown();
        }
      },
    );
    describe.each(['open', 'paused'])('B is %s', (lifecycle) => {
      describe.each(['model', 'tool'])('follow-up %s', (kind) => {
        it.each(['detached', 'ambient'])(
          'routes newest owner registered by another loaded version (%s)',
          async (route) => {
            setup({
              emitSpans,
              emitLlmCalls: true,
              captureContent: true,
              redact: false,
              toolBreakdown: true,
            });
            const ca = checkedClient(),
              cb = checkedClient();
            const a = new Interaction({
              interactionId: 'shared-version-id',
              userId: 'tenant-a',
              analytics: ca,
            });
            const b = OlderInteraction({ interactionId: a.id, userId: 'tenant-b', analytics: cb });
            if (lifecycle === 'paused') b.pause();
            const provider = new BasicTracerProvider({
              spanProcessors: [createSpanProcessor({ processor, productEvents: true })],
            });
            try {
              const work = () =>
                provider
                  .getTracer('shared-version-review')
                  .startSpan(
                    'B private',
                    {
                      attributes: {
                        'rudderstack.interaction_id': b.id,
                        'gen_ai.operation.name': kind === 'model' ? 'chat' : 'execute_tool',
                        'gen_ai.provider.name': 'openai',
                        'gen_ai.request.model': 'gpt-mock',
                        'gen_ai.usage.input_tokens': 2,
                        'gen_ai.usage.output_tokens': 3,
                        'gen_ai.completion.0.content': 'B_PRIVATE_FROM_OTHER_SDK_COPY',
                        ...(kind === 'tool'
                          ? {
                              'gen_ai.tool.name': 'lookup_B_PRIVATE_FROM_OTHER_SDK_COPY',
                              'gen_ai.tool.call.id': 'b-tool',
                              'gen_ai.tool.call.result': 'B_PRIVATE_FROM_OTHER_SDK_COPY',
                            }
                          : {}),
                      },
                    },
                    ROOT_CONTEXT,
                  )
                  .end();
              if (route === 'ambient') b.run(work);
              else work();
              a.end();
              b.end();
              await provider.forceFlush();
              expect(JSON.stringify(ca.events)).not.toContain('B_PRIVATE_FROM_OTHER_SDK_COPY');
              const final = cb.named('ai_response_received').at(-1)!.properties;
              if (kind === 'model') {
                expect(cb.named('ai_llm_response_received')).toHaveLength(
                  route === 'ambient' ? 1 : 0,
                );
                expect(final).toMatchObject({
                  llm_call_count: route === 'ambient' ? 1 : 0,
                  total_input_tokens: route === 'ambient' ? 2 : 0,
                  total_output_tokens: route === 'ambient' ? 3 : 0,
                });
              } else {
                expect(final).toMatchObject({ tool_call_count: route === 'ambient' ? 1 : 0 });
                expect(JSON.stringify(cb.events).includes('B_PRIVATE_FROM_OTHER_SDK_COPY')).toBe(
                  route === 'ambient',
                );
              }
            } finally {
              a.end();
              b.end();
              await provider.shutdown();
            }
          },
        );
      });
    });
  });
});

describe.each(['simple', 'batch'] as const)('%s keyed copy lifecycle order', (processor) => {
  describe.each([false, true])('emitSpans=%s', (emitSpans) => {
    it.each(['none', 'foreign'] as const)(
      'older pause/end preserves current registrations (ambient=%s)',
      async (ambient) => {
        setup({ emitSpans, emitLlmCalls: true, captureContent: true, redact: false });
        const ca = checkedClient(),
          cb = checkedClient(),
          cc = checkedClient();
        const a = new Interaction({
          interactionId: 'legacy-lifecycle',
          userId: 'a',
          analytics: ca,
        });
        const foreign = new Interaction({ userId: 'foreign' });
        const provider = new BasicTracerProvider({
          spanProcessors: [createSpanProcessor({ processor, productEvents: true })],
        });
        const span = (text: string) => {
          const work = () =>
            provider.getTracer('keyed-lifecycle').startSpan(
              'private',
              {
                attributes: {
                  'rudderstack.interaction_id': a.id,
                  'gen_ai.operation.name': 'chat',
                  'gen_ai.provider.name': 'openai',
                  'gen_ai.request.model': 'gpt-mock',
                  'gen_ai.completion.0.content': text,
                },
              },
              ROOT_CONTEXT,
            );
          return ambient === 'foreign' ? foreign.run(work) : work();
        };
        const first = span('A_PINNED');
        a.pause();
        const b = OlderInteraction({ interactionId: a.id, userId: 'b', analytics: cb });
        let c: Interaction | undefined;
        try {
          first.end(); // An older copy's newer registration survives current A resuming.
          span('B_BEFORE_C').end();
          c = new Interaction({ interactionId: a.id, userId: 'c', analytics: cc });
          b.pause(); // Older B cannot reclaim C's order by moving to its paused map.
          c.pause();
          b.end(); // Older B cannot remove current C's paused entry.
          span('C_AFTER_B_END').end();
          c.end();
          span('A_AFTER_B_C_END').end();
          a.end();
          foreign.end();
          await provider.forceFlush();
          expect(ca.named('ai_llm_response_received').map((e) => e.properties.output_text)).toEqual(
            ['A_PINNED', 'A_AFTER_B_C_END'],
          );
          expect(cb.named('ai_llm_response_received').map((e) => e.properties.output_text)).toEqual(
            [],
          );
          expect(cc.named('ai_llm_response_received').map((e) => e.properties.output_text)).toEqual(
            [],
          );
          expect(JSON.stringify(ca.events)).not.toContain('B_BEFORE_C');
          expect(JSON.stringify(ca.events)).not.toContain('C_AFTER_B_END');
          expect(JSON.stringify(cb.events)).not.toContain('C_AFTER_B_END');
        } finally {
          a.end();
          b.end();
          c?.end();
          foreign.end();
          await provider.shutdown();
        }
      },
    );
  });
});
