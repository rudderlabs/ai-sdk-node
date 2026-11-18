import { ROOT_CONTEXT } from '@opentelemetry/api';
import { BasicTracerProvider } from '@opentelemetry/sdk-trace-base';
import { describe, expect, it } from 'vitest';
import { Interaction } from '../../src/index.ts';
import { createSpanProcessor } from '../../src/tracing/setup.ts';
import { checkedClient, setup } from '../helpers.ts';

describe.each(['simple', 'batch'] as const)('%s three sequential tenants', (processor) => {
  describe.each([false, true])('emitSpans=%s', (emitSpans) => {
    it.each(['none', 'foreign'] as const)('ambient=%s', async (ambient) => {
      setup({ emitSpans, emitLlmCalls: true, captureContent: true, redact: false });
      const clients = [checkedClient(), checkedClient(), checkedClient()];
      const foreign = new Interaction({ interactionId: 'foreign', userId: 'foreign' });
      const provider = new BasicTracerProvider({
        spanProcessors: [createSpanProcessor({ processor, productEvents: true })],
      });
      const owners: Interaction[] = [];
      try {
        for (const id of ['1', '2']) {
          const start = (tenant: number) => {
            const owner = new Interaction({
              interactionId: id,
              userId: `tenant-${tenant}`,
              analytics: clients[tenant],
            });
            owners.push(owner);
            return owner;
          };
          const span = (tenant: number) => {
            const work = () =>
              provider.getTracer('sequential').startSpan(
                'private',
                {
                  attributes: {
                    'rudderstack.interaction_id': id,
                    'gen_ai.operation.name': 'chat',
                    'gen_ai.provider.name': 'openai',
                    'gen_ai.request.model': 'gpt-mock',
                    'gen_ai.usage.input_tokens': 2,
                    'gen_ai.usage.output_tokens': 3,
                    'gen_ai.completion.0.content': `TENANT_${tenant}_PRIVATE`,
                  },
                },
                ROOT_CONTEXT,
              );
            return ambient === 'foreign' ? foreign.run(work) : work();
          };
          const a = start(0),
            first = span(0);
          a.pause();
          const b = start(1);
          b.pause();
          first.end();
          const second = span(1),
            c = start(2);
          c.pause();
          second.end();
          b.end();
          const third = span(2);
          a.end();
          third.end();
          c.end();
        }
        await provider.forceFlush();
        for (const [tenant, client] of clients.entries()) {
          expect(client.named('ai_llm_response_received')).toHaveLength(tenant === 0 ? 2 : 0);
          expect(
            client
              .named('ai_llm_response_received')
              .every(
                (e) =>
                  e.userId === `tenant-${tenant}` &&
                  e.properties.output_text === `TENANT_${tenant}_PRIVATE`,
              ),
          ).toBe(true);
          const totals = client
            .named('ai_response_received')
            .reduce((total, event) => total + Number(event.properties.total_tokens), 0);
          expect(totals).toBe(tenant === 0 ? 10 : 0);
          for (const other of [0, 1, 2])
            if (other !== tenant)
              expect(JSON.stringify(client.events)).not.toContain(`TENANT_${other}_PRIVATE`);
        }
      } finally {
        for (const owner of owners) owner.end();
        foreign.end();
        await provider.shutdown();
      }
    });
  });
});
