import { ROOT_CONTEXT } from '@opentelemetry/api';
import { BasicTracerProvider } from '@opentelemetry/sdk-trace-base';
import { describe, expect, it } from 'vitest';
import { Interaction } from '../../src/index.ts';
import { createSpanProcessor } from '../../src/tracing/setup.ts';
import { checkedClient, setup } from '../helpers.ts';

const model = {
  'gen_ai.operation.name': 'chat',
  'gen_ai.provider.name': 'openai',
  'gen_ai.request.model': 'gpt-mock',
  'gen_ai.completion.0.content': 'PAUSED_A_PRIVATE',
};

describe.each(['simple', 'batch'] as const)('%s paused owner lookup', (processor) => {
  describe.each([false, true])('emitSpans=%s', (emitSpans) => {
    describe.each(['none', 'foreign'] as const)('ambient=%s', (ambient) => {
      it.each(
        ['open', 'paused'].flatMap((lifecycle) =>
          [false, true].map((late) => ({ lifecycle, late })),
        ),
      )('pins paused A after B ends ($lifecycle, late=$late)', async ({ lifecycle, late }) => {
        setup({ emitSpans, emitLlmCalls: true, captureContent: true, redact: false });
        const clientA = checkedClient(),
          clientC = checkedClient();
        const a = new Interaction({
          interactionId: 'paused-start',
          userId: 'a',
          analytics: clientA,
        });
        a.pause();
        const b = new Interaction({ interactionId: a.id, userId: 'b' });
        if (lifecycle === 'paused') b.pause();
        b.end();
        const foreign = new Interaction({ userId: 'foreign' });
        const provider = new BasicTracerProvider({
          spanProcessors: [createSpanProcessor({ processor, productEvents: true })],
        });
        const start = () =>
          provider
            .getTracer('paused-owner')
            .startSpan(
              'A detached',
              { attributes: { 'rudderstack.interaction_id': a.id, ...(late ? {} : model) } },
              ROOT_CONTEXT,
            );
        const span = ambient === 'foreign' ? foreign.run(start) : start();
        const c = new Interaction({ interactionId: a.id, userId: 'c', analytics: clientC });
        try {
          span.setAttributes(model);
          span.end();
          await provider.forceFlush();
          expect(a.paused).toBe(false);
        } finally {
          a.end();
          c.end();
          foreign.end();
          await provider.shutdown();
        }
        expect(clientA.named('ai_llm_response_received')).toHaveLength(1);
        expect(JSON.stringify(clientC.events)).not.toContain('PAUSED_A_PRIVATE');
      });
    });

    it.each(['model', 'tool'] as const)(
      'discards a pinned %s span whose final ID changes',
      async (kind) => {
        setup({
          emitSpans,
          emitLlmCalls: true,
          captureContent: true,
          redact: false,
          toolBreakdown: true,
        });
        const clientA = checkedClient(),
          clientB = checkedClient();
        const a = new Interaction({ interactionId: 'changed-a', userId: 'a', analytics: clientA });
        const b = new Interaction({ interactionId: 'changed-b', userId: 'b', analytics: clientB });
        const provider = new BasicTracerProvider({
          spanProcessors: [createSpanProcessor({ processor, productEvents: true })],
        });
        try {
          const span = provider.getTracer('changed-id').startSpan(
            'changed',
            {
              attributes: {
                ...model,
                'gen_ai.operation.name': kind === 'model' ? 'chat' : 'execute_tool',
                ...(kind === 'tool'
                  ? { 'gen_ai.tool.name': 'private_lookup', 'gen_ai.tool.call.id': 'tool' }
                  : {}),
                'rudderstack.interaction_id': a.id,
              },
            },
            ROOT_CONTEXT,
          );
          span.setAttribute('rudderstack.interaction_id', b.id);
          span.end();
          await provider.forceFlush();
        } finally {
          a.end();
          b.end();
          await provider.shutdown();
        }
        for (const client of [clientA, clientB]) {
          expect(client.named('ai_llm_response_received')).toHaveLength(0);
          expect(client.response()).toMatchObject({ llm_call_count: 0, tool_call_count: 0 });
        }
      },
    );
  });

  it.skipIf(!globalThis.gc)(
    'retains a paused owner until both initially plain spans end, then releases it',
    async () => {
      setup({ emitLlmCalls: true });
      const provider = new BasicTracerProvider({
        spanProcessors: [createSpanProcessor({ processor, productEvents: true })],
      });
      const { ref, first, second } = (() => {
        const owner = new Interaction({ interactionId: 'weak-paused', userId: 'a' });
        owner.pause();
        const attributes = { 'rudderstack.interaction_id': owner.id };
        const first = provider
          .getTracer('weak')
          .startSpan('first plain', { attributes }, ROOT_CONTEXT);
        const second = provider
          .getTracer('weak')
          .startSpan('second plain', { attributes }, ROOT_CONTEXT);
        return { ref: new WeakRef(owner), first, second };
      })();
      const collect = async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
        globalThis.gc!();
      };
      try {
        await collect();
        expect(ref.deref()).toBeDefined();
        first.setAttributes(model);
        first.end();
        await collect();
        expect(ref.deref()).toBeDefined();
        second.setAttributes(model);
        second.end();
        await provider.forceFlush();
        for (let n = 0; n < 30 && ref.deref(); n++) await collect();
        expect(ref.deref()).toBeUndefined();
        expect([first.isRecording(), second.isRecording()]).toEqual([false, false]);
      } finally {
        await provider.shutdown();
      }
    },
  );
});
