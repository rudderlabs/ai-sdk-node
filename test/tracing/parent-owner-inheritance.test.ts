import { ROOT_CONTEXT, trace, type Span } from '@opentelemetry/api';
import { BasicTracerProvider, type ReadableSpan } from '@opentelemetry/sdk-trace-base';
import { describe, expect, it } from 'vitest';
import { Interaction } from '../../src/index.ts';
import { createSpanProcessor } from '../../src/tracing/setup.ts';
import { OTEL_PRESET } from '../../src/tracing/mapper.ts';
import { attrs, client, setup } from './duplicate-id-helpers.ts';

function spanAttributes(span: Span) {
  return (span as Span & ReadableSpan).attributes;
}

describe.each(['simple', 'batch'] as const)('parent owner inheritance: %s', (processor) => {
  describe.each([false, true])('emitSpans=%s', (emitSpans) => {
    it.each(
      [false, true].flatMap((endedParent) =>
        ['ended', 'unresolved', 'ambiguous', 'live'].flatMap((decision) =>
          ['model', 'tool'].flatMap((kind) =>
            ['inherited', 'explicit', 'ambient'].map((route) => ({
              endedParent,
              decision,
              kind,
              route,
            })),
          ),
        ),
      ),
    )(
      '$decision parent ended=$endedParent $kind $route children and grandchildren',
      async ({ endedParent, decision, kind, route }) => {
        setup(emitSpans);
        const ca = client(),
          cb = client();
        const id = 'same-id';
        const a =
          decision === 'unresolved'
            ? undefined
            : new Interaction({ interactionId: id, userId: 'tenant-a', analytics: ca });
        const ambiguous =
          decision === 'ambiguous'
            ? new Interaction({ interactionId: id, userId: 'tenant-other' })
            : undefined;
        const provider = new BasicTracerProvider({
          spanProcessors: [
            createSpanProcessor(
              { processor, productEvents: true },
              { ...OTEL_PRESET, identityAttributes: ['rudderstack.interaction_id'] },
            ),
          ],
        });
        const tracer = provider.getTracer('parent-owner');
        const parent =
          decision === 'ended' || decision === 'live'
            ? a!.run(() => tracer.startSpan('non-AI parent', {}, ROOT_CONTEXT))
            : tracer.startSpan(
                'non-AI parent',
                { attributes: { 'rudderstack.interaction_id': id } },
                ROOT_CONTEXT,
              );
        expect(spanAttributes(parent)['gen_ai.operation.name']).toBeUndefined();
        if (decision === 'ended' || decision === 'live')
          expect(spanAttributes(parent)['rudderstack.interaction_id']).toBeUndefined();
        if (decision !== 'live') a?.end();
        ambiguous?.end();
        if (endedParent) parent.end();
        const b = new Interaction({ interactionId: id, userId: 'tenant-b', analytics: cb });
        try {
          // Both explicit and matching ambient IDs override the retained parent's decision.
          const begin = (ancestor: typeof parent, secret: string) => {
            const attributes: Record<string, string | number> = {
              ...attrs(id, secret, kind),
              // Distinct model requests avoid the SDK's nested same-model deduplication.
              'gen_ai.request.model': secret,
              'gen_ai.usage.input_tokens': 2,
              'gen_ai.usage.output_tokens': 3,
            };
            if (route !== 'explicit') delete attributes['rudderstack.interaction_id'];
            const start = () =>
              tracer.startSpan(secret, { attributes }, trace.setSpan(ROOT_CONTEXT, ancestor));
            return route === 'ambient' ? b.run(start) : start();
          };
          const child = begin(parent, 'PARENT_PRIVATE_CHILD');
          expect(spanAttributes(child)['rudderstack.interaction_id']).toBe(id);
          child.end();
          // Starting after the child ends must preserve its decision for a grandchild too.
          const grandchild = begin(child, 'PARENT_PRIVATE_GRANDCHILD');
          expect(spanAttributes(grandchild)['rudderstack.interaction_id']).toBe(id);
          grandchild.end();
          const receivesA = route === 'inherited' && decision === 'live';
          const receivesB = route === 'ambient' || (route === 'explicit' && decision !== 'live');
          expect(a?.callCount ?? 0).toBe(receivesA && kind === 'model' ? 2 : 0);
          expect(b.callCount).toBe(receivesB && kind === 'model' ? 2 : 0);
          a?.end();
          b.end();
          parent.end();
          await provider.forceFlush();
          const eventName =
            kind === 'model' ? 'ai_llm_response_received' : 'private_tool_completed';
          expect(ca.named(eventName)).toHaveLength(receivesA ? 2 : 0);
          expect(cb.named(eventName)).toHaveLength(receivesB ? 2 : 0);
          for (const [analytics, receives, user] of [
            [ca, receivesA, 'tenant-a'],
            [cb, receivesB, 'tenant-b'],
          ] as const) {
            for (const secret of ['PARENT_PRIVATE_CHILD', 'PARENT_PRIVATE_GRANDCHILD'])
              expect(JSON.stringify(analytics.events).includes(`${secret}_OUTPUT`)).toBe(receives);
            expect(analytics.named(eventName).map((event) => event.userId)).toEqual(
              receives ? [user, user] : [],
            );
            if (receives && kind === 'model')
              expect(analytics.response()).toMatchObject({
                total_input_tokens: 4,
                total_output_tokens: 6,
              });
          }
        } finally {
          a?.end();
          ambiguous?.end();
          b.end();
          parent.end();
          await provider.shutdown();
        }
      },
    );
  });
});
