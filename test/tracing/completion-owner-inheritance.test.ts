import { ROOT_CONTEXT, trace } from '@opentelemetry/api';
import { BasicTracerProvider } from '@opentelemetry/sdk-trace-base';
import { describe, expect, it } from 'vitest';
import { Interaction } from '../../src/index.ts';
import { createSpanProcessor } from '../../src/tracing/setup.ts';
import { OTEL_PRESET } from '../../src/tracing/mapper.ts';
import { checkedClient, setup } from '../helpers.ts';
import { collect, model } from './completed-owner-helpers.ts';

const preset = { ...OTEL_PRESET, identityAttributes: ['rudderstack.interaction_id'] };

describe.each(['simple', 'batch'] as const)('%s completion owner inheritance', (processor) => {
  describe.each([false, true])('emitSpans=%s', (emitSpans) => {
    it.each(['late-owner', 'late-null', 'late-ambiguous', 'early-owner', 'live-owner'] as const)(
      'preserves $0 instead of resolving a reused ID',
      async (decision) => {
        setup({ emitSpans, emitLlmCalls: true, captureContent: true, redact: false });
        const id = 'completion-shared';
        const clientA = checkedClient(),
          clientB = checkedClient();
        const a =
          decision === 'late-null'
            ? undefined
            : new Interaction({
                interactionId: id,
                userId: 'tenant-a',
                analytics: clientA,
              });
        const other =
          decision === 'late-ambiguous'
            ? new Interaction({
                interactionId: id,
                userId: 'tenant-other',
              })
            : undefined;
        const provider = new BasicTracerProvider({
          spanProcessors: [createSpanProcessor({ processor, productEvents: true }, preset)],
        });
        const tracer = provider.getTracer('completion-owner');
        const parent = tracer.startSpan(
          'plain-parent',
          {
            attributes: decision === 'early-owner' ? { 'rudderstack.interaction_id': id } : {},
          },
          ROOT_CONTEXT,
        );
        parent.setAttribute('rudderstack.interaction_id', id);
        parent.end();
        if (decision !== 'live-owner') a?.end();
        other?.end();
        const b = new Interaction({ interactionId: id, userId: 'tenant-b', analytics: clientB });
        try {
          const child = tracer.startSpan(
            'private-child',
            { attributes: model },
            trace.setSpan(ROOT_CONTEXT, parent),
          );
          child.end();
          expect(b.callCount).toBe(0);
          expect(a?.callCount ?? 0).toBe(decision === 'live-owner' ? 1 : 0);
          a?.end();
          b.end();
          await provider.forceFlush();
          expect(JSON.stringify(clientB.events)).not.toContain('A_PRIVATE_OUTPUT');
          expect(clientB.named('ai_llm_response_received')).toHaveLength(0);
          expect(clientB.response()).toMatchObject({
            llm_call_count: 0,
            total_input_tokens: 0,
            total_output_tokens: 0,
          });
          if (decision === 'live-owner') {
            expect(clientA.one('ai_llm_response_received').userId).toBe('tenant-a');
            expect(JSON.stringify(clientA.events)).toContain('A_PRIVATE_OUTPUT');
            expect(clientA.response()).toMatchObject({
              llm_call_count: 1,
              total_input_tokens: 2,
              total_output_tokens: 3,
            });
          } else {
            expect(JSON.stringify(clientA.events)).not.toContain('A_PRIVATE_OUTPUT');
          }
        } finally {
          a?.end();
          other?.end();
          b.end();
          await provider.shutdown();
        }
      },
    );

    it.skipIf(!globalThis.gc).each(['early', 'late'] as const)(
      'a collected %s owner remains unresolved for descendants',
      async (timing) => {
        setup({ emitSpans, emitLlmCalls: true, captureContent: true, redact: false });
        const id = 'collected-completion';
        const provider = new BasicTracerProvider({
          spanProcessors: [createSpanProcessor({ processor, productEvents: true }, preset)],
        });
        const tracer = provider.getTracer('collected-completion');
        const { parent, ref } = (() => {
          const a = new Interaction({ interactionId: id, userId: 'tenant-a' });
          const parent = tracer.startSpan(
            'plain-parent',
            {
              attributes: timing === 'early' ? { 'rudderstack.interaction_id': id } : {},
            },
            ROOT_CONTEXT,
          );
          parent.setAttribute('rudderstack.interaction_id', id);
          parent.end();
          a.end();
          return { parent, ref: new WeakRef(a) };
        })();
        let b: Interaction | undefined;
        try {
          await provider.forceFlush();
          await collect();
          expect(ref.deref()).toBeUndefined();
          const clientB = checkedClient();
          b = new Interaction({ interactionId: id, userId: 'tenant-b', analytics: clientB });
          const child = tracer.startSpan(
            'private-child',
            { attributes: model },
            trace.setSpan(ROOT_CONTEXT, parent),
          );
          child.end();
          // Propagate the unresolved decision again after the child completes.
          const grandchild = tracer.startSpan(
            'private-grandchild',
            {
              attributes: { ...model, 'gen_ai.request.model': 'grandchild-mock' },
            },
            trace.setSpan(ROOT_CONTEXT, child),
          );
          grandchild.end();
          expect(b.callCount).toBe(0);
          b.end();
          await provider.forceFlush();
          expect(JSON.stringify(clientB.events)).not.toContain('A_PRIVATE_OUTPUT');
          expect(clientB.response()).toMatchObject({
            llm_call_count: 0,
            total_input_tokens: 0,
            total_output_tokens: 0,
          });
        } finally {
          b?.end();
          await provider.shutdown();
        }
      },
    );
  });
});
