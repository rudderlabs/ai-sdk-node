import { ROOT_CONTEXT } from '@opentelemetry/api';
import { BasicTracerProvider } from '@opentelemetry/sdk-trace-base';
import { describe, expect, it } from 'vitest';
import { Interaction } from '../../src/index.ts';
import { createSpanProcessor } from '../../src/tracing/setup.ts';
import { checkedClient, setup } from '../helpers.ts';

describe.each(['simple', 'batch'] as const)('snapshot owner order %s', (processor) => {
  it.each([false, true])(
    'retains A ahead of older D after restored B ends (emitSpans=%s)',
    async (emitSpans) => {
      setup({ emitSpans, emitLlmCalls: true, captureContent: true, redact: false });
      const clientD = checkedClient(),
        clientA = checkedClient(),
        clientB = checkedClient();
      const d = new Interaction({
        interactionId: 'restore-owner-order',
        userId: 'tenant-d',
        analytics: clientD,
      });
      const a = new Interaction({ interactionId: d.id, userId: 'tenant-a', analytics: clientA });
      const provider = new BasicTracerProvider({
        spanProcessors: [createSpanProcessor({ processor, productEvents: true })],
      });
      const tracer = provider.getTracer('snapshot-owner-order');
      const model = {
        'gen_ai.operation.name': 'chat',
        'gen_ai.provider.name': 'openai',
        'gen_ai.request.model': 'gpt-mock',
        'rudderstack.interaction_id': a.id,
      };
      const first = tracer.startSpan('A in flight', { attributes: model }, ROOT_CONTEXT);
      const b = new Interaction({
        resume: JSON.parse(JSON.stringify(a.pause())),
        analytics: clientB,
      });
      try {
        first.end();
        b.end();
        tracer
          .startSpan(
            'A follow-up',
            {
              attributes: {
                ...model,
                'gen_ai.completion.0.content': 'TENANT_A_PRIVATE_AFTER_RESTORE',
              },
            },
            ROOT_CONTEXT,
          )
          .end();
        await provider.forceFlush();
      } finally {
        a.end();
        b.end();
        d.end();
        await provider.shutdown();
      }
      expect(JSON.stringify(clientD.events)).not.toContain('TENANT_A_PRIVATE_AFTER_RESTORE');
    },
  );
});
