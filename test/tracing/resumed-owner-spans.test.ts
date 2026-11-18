import { ROOT_CONTEXT } from '@opentelemetry/api';
import { BasicTracerProvider } from '@opentelemetry/sdk-trace-base';
import { describe, expect, it } from 'vitest';
import { Interaction } from '../../src/index.ts';
import { openInteraction } from '../../src/core/interaction.ts';
import { checkedClient, setup } from '../helpers.ts';
import { createSpanProcessor } from '../../src/tracing/setup.ts';

const attributes = (kind: 'model' | 'tool', text: string, id: string) => ({
  'rudderstack.interaction_id': id,
  ...(kind === 'model'
    ? {
        'gen_ai.operation.name': 'chat',
        'gen_ai.provider.name': 'openai',
        'gen_ai.request.model': 'gpt-mock',
        'gen_ai.usage.input_tokens': 2,
        'gen_ai.usage.output_tokens': 3,
        'gen_ai.completion.0.content': text,
      }
    : {
        'gen_ai.operation.name': 'execute_tool',
        'gen_ai.tool.name': `lookup_${text}`,
        'gen_ai.tool.call.id': text,
        'gen_ai.tool.call.result': text,
      }),
});

describe.each(['simple', 'batch'] as const)('%s resume siblings', (processor) => {
  describe.each([false, true])('emitSpans=%s', (emitSpans) => {
    describe.each(['model', 'tool', 'manual'] as const)('resume by %s', (resumeBy) => {
      it.each(['model', 'tool'] as const)(
        'routes detached A %s follow-up after B ends',
        async (followup) => {
          setup({
            emitSpans,
            emitLlmCalls: true,
            captureContent: true,
            redact: false,
            toolBreakdown: true,
          });
          const clientA = checkedClient();
          const clientB = checkedClient();
          const a = new Interaction({
            interactionId: 'after-b-end',
            userId: 'tenant-a',
            analytics: clientA,
          });
          const provider = new BasicTracerProvider({
            spanProcessors: [createSpanProcessor({ processor, productEvents: true })],
          });
          const tracer = provider.getTracer('resumed-owner');
          const first =
            resumeBy === 'manual'
              ? undefined
              : tracer.startSpan(
                  'A original',
                  { attributes: attributes(resumeBy, 'A_ORIGINAL', a.id) },
                  ROOT_CONTEXT,
                );
          a.pause();
          const b = new Interaction({
            interactionId: a.id,
            userId: 'tenant-b',
            analytics: clientB,
          });
          try {
            if (first) first.end();
            else a.resume();
            b.end();
            expect(openInteraction(a.id)).toBe(a);
            // Repeating resume preserves the current owner.
            a.resume();
            tracer
              .startSpan(
                'A follow-up',
                {
                  attributes: attributes(followup, 'A_PRIVATE_FOLLOWUP', a.id),
                },
                ROOT_CONTEXT,
              )
              .end();
            a.end();
            await provider.forceFlush();
            const response = clientA.named('ai_response_received').at(-1)!.properties;
            if (followup === 'model') {
              expect(JSON.stringify(clientA.events)).toContain('A_PRIVATE_FOLLOWUP');
            } else {
              expect(response.tool_breakdown).toEqual(
                expect.arrayContaining([
                  expect.objectContaining({
                    tool_name: 'lookup_A_PRIVATE_FOLLOWUP',
                    call_count: 1,
                  }),
                ]),
              );
            }
            expect(JSON.stringify(clientB.events)).not.toContain('A_PRIVATE_FOLLOWUP');
          } finally {
            a.end();
            b.end();
            await provider.shutdown();
          }
        },
      );
    });

    it.each(['model', 'tool', 'manual'] as const)(
      'keeps B private detached follow-up after both owners pause, B resumes via %s',
      async (resumeBy) => {
        setup({ emitSpans, emitLlmCalls: true, captureContent: true, redact: false });
        const clientA = checkedClient();
        const clientB = checkedClient();
        const a = new Interaction({
          interactionId: 'both-paused',
          userId: 'tenant-a',
          analytics: clientA,
        });
        const b = new Interaction({ interactionId: a.id, userId: 'tenant-b', analytics: clientB });
        const provider = new BasicTracerProvider({
          spanProcessors: [createSpanProcessor({ processor, productEvents: true })],
        });
        const tracer = provider.getTracer('resumed-owner');
        b.pause();
        a.pause();
        try {
          if (resumeBy === 'manual') b.resume();
          else if (resumeBy === 'model')
            b.recordCall({
              provider: 'openai',
              model: 'gpt-mock',
              inputTokens: 2,
              outputTokens: 3,
            });
          else b.recordToolCall(1, [{ name: 'first', id: 'B_FIRST_TOOL', result: 'ok' }]);
          expect(openInteraction(b.id)).toBe(b);
          tracer
            .startSpan(
              'B private follow-up',
              {
                attributes: attributes('model', 'B_PRIVATE_BOTH_PAUSED', b.id),
              },
              ROOT_CONTEXT,
            )
            .end();
          a.end();
          b.end();
          await provider.forceFlush();
          expect(JSON.stringify(clientA.events)).not.toContain('B_PRIVATE_BOTH_PAUSED');
          expect(JSON.stringify(clientB.events)).not.toContain('B_PRIVATE_BOTH_PAUSED');
        } finally {
          a.end();
          b.end();
          await provider.shutdown();
        }
      },
    );
  });
});
