import { ROOT_CONTEXT, trace } from '@opentelemetry/api';
import { BasicTracerProvider } from '@opentelemetry/sdk-trace-base';
import { describe, expect, it } from 'vitest';
import { Interaction } from '../../src/index.ts';
import { createSpanProcessor } from '../../src/tracing/setup.ts';
import { OTEL_PRESET } from '../../src/tracing/mapper.ts';
import { attrs, client, identity, setup } from './duplicate-id-helpers.ts';

// Classification and owner registration may change while an ordinary OTel span is open.
// Its explicit or inherited start ID must already have a final ownership decision.
describe.each(['simple', 'batch'] as const)(
  '%s start decision before AI classification',
  (processor) => {
    describe.each([false, true])('emitSpans=%s', (emitSpans) => {
      it.each(
        ['1', '2'].flatMap((id) =>
          (['explicit', 'ambient', 'parent'] as const).flatMap((route) =>
            (['unique', 'ambiguous', 'absent'] as const).map((state) => ({ id, route, state })),
          ),
        ),
      )('id=$id $route ID with $state owner', async ({ id, route, state }) => {
        setup(emitSpans);
        const ca = client(),
          cb = client(),
          cc = client();
        const owners: Interaction[] = [];
        const a =
          state !== 'absent' || route === 'ambient'
            ? new Interaction({ ...identity(id), analytics: ca })
            : undefined;
        if (a) owners.push(a);
        if (state === 'ambiguous') owners.push(new Interaction({ ...identity(id), analytics: cb }));
        const provider = new BasicTracerProvider({
          spanProcessors: [
            createSpanProcessor(
              { processor, productEvents: true },
              {
                ...OTEL_PRESET,
                identityAttributes: ['rudderstack.interaction_id'],
              },
            ),
          ],
        });
        const tracer = provider.getTracer('start-decision');
        const parent = tracer.startSpan(
          'plain parent',
          {
            attributes: { 'rudderstack.interaction_id': id },
          },
          ROOT_CONTEXT,
        );
        const begin = () =>
          tracer.startSpan(
            'not AI yet',
            {
              attributes: route === 'explicit' ? { 'rudderstack.interaction_id': id } : {},
            },
            route === 'parent' ? trace.setSpan(ROOT_CONTEXT, parent) : ROOT_CONTEXT,
          );
        const pending = route === 'ambient' ? a!.run(begin) : begin();
        try {
          owners.push(new Interaction({ ...identity(id), analytics: cc }));
          pending.setAttributes(attrs(id, 'START_DECISION_PRIVATE'));
          pending.end();
          for (const owner of owners) owner.end();
          await provider.forceFlush();
          const delivered = route === 'ambient' || state === 'unique';
          expect(ca.named('ai_llm_response_received')).toHaveLength(delivered ? 1 : 0);
          expect(JSON.stringify(cb.events)).not.toContain('START_DECISION_PRIVATE');
          expect(JSON.stringify(cc.events)).not.toContain('START_DECISION_PRIVATE');
          if (delivered)
            expect(JSON.stringify(ca.events)).toContain('START_DECISION_PRIVATE_OUTPUT');
        } finally {
          pending.end();
          parent.end();
          for (const owner of owners) owner.end();
          await provider.shutdown();
        }
      });
    });
  },
);
