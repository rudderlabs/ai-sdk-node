import { ROOT_CONTEXT } from '@opentelemetry/api';
import { BasicTracerProvider } from '@opentelemetry/sdk-trace-base';
import { describe, expect, it } from 'vitest';
import { Interaction } from '../../src/index.ts';
import { createSpanProcessor } from '../../src/tracing/setup.ts';
import { attrs, client, identity, setup } from './duplicate-id-helpers.ts';

// Background work keeps an ended interaction's context; a tenant reusing its IDs must not get it.
describe.each(['simple', 'batch'] as const)(
  '%s span from an ended ambient interaction',
  (processor) => {
    describe.each([false, true])('emitSpans=%s', (emitSpans) => {
      it.each(
        (['model', 'tool'] as const).flatMap((kind) =>
          (['open', 'paused'] as const).flatMap((other) =>
            (['explicit', 'inherited'] as const).map((route) => ({ kind, other, route })),
          ),
        ),
      )('$kind span, other tenant $other, $route ID', async ({ kind, other, route }) => {
        setup(emitSpans);
        const ca = client(),
          cb = client();
        const provider = new BasicTracerProvider({
          spanProcessors: [createSpanProcessor({ processor, productEvents: true })],
        });
        const { 'rudderstack.interaction_id': _id, ...unnamed } = attrs(
          '1',
          'A_ENDED_PRIVATE',
          kind,
        );
        const a = new Interaction({ ...identity('1'), analytics: ca });
        let release!: () => void;
        const gate = new Promise<void>((resolve) => (release = resolve));
        const background = a.run(() =>
          gate.then(() =>
            provider.getTracer('ended-ambient').startSpan(
              'A background',
              {
                attributes: route === 'explicit' ? attrs('1', 'A_ENDED_PRIVATE', kind) : unnamed,
              },
              ROOT_CONTEXT,
            ),
          ),
        );
        a.end();
        const b = new Interaction({ ...identity('1'), analytics: cb });
        if (other === 'paused') b.pause();
        try {
          release();
          (await background).end();
          b.end();
          await provider.forceFlush();
          expect(
            JSON.stringify(cb.events),
            'other tenant received A background work',
          ).not.toContain('A_ENDED_PRIVATE');
          expect(JSON.stringify(ca.events), 'ended interaction recorded later work').not.toContain(
            'A_ENDED_PRIVATE',
          );
        } finally {
          b.end();
          await provider.shutdown();
        }
      });
    });
  },
);
