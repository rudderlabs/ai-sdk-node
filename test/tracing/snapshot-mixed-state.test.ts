import { ROOT_CONTEXT } from '@opentelemetry/api';
import { BasicTracerProvider } from '@opentelemetry/sdk-trace-base';
import { describe, expect, it } from 'vitest';
import { Interaction } from '../../src/index.ts';
import { createSpanProcessor } from '../../src/tracing/setup.ts';
import { attrs, client, identity, portable, setup } from './duplicate-id-helpers.ts';

describe.each(['simple', 'batch'] as const)('snapshot mixed state %s', (processor) => {
  describe.each([false, true])('emitSpans=%s', (emitSpans) => {
    describe.each(['a', 'b'] as const)('restore %s', (direction) => {
      describe.each(['manual', 'in-flight'] as const)('original resumes by %s', (resumeBy) => {
        it.each(
          ['1', '2'].flatMap((id) => ['detached', 'ambient'].map((route) => ({ id, route }))),
        )('id=$id other tenant follow-up $route', async ({ id, route }) => {
          setup(emitSpans);
          const ca = client(),
            cb = client();
          const provider = new BasicTracerProvider({
            spanProcessors: [createSpanProcessor({ processor, productEvents: true })],
          });
          const tracer = provider.getTracer('mixed-state');
          const a = new Interaction({ ...identity(id), analytics: ca });
          const firstA = a.run(() =>
            tracer.startSpan('A in-flight', { attributes: attrs(a.id, 'A_INITIAL') }, ROOT_CONTEXT),
          );
          const sa = portable(a.pause());
          const b = new Interaction({ ...identity(id), analytics: cb });
          const firstB = b.run(() =>
            tracer.startSpan('B in-flight', { attributes: attrs(b.id, 'B_INITIAL') }, ROOT_CONTEXT),
          );
          const sb = portable(b.pause());
          const original = direction === 'a' ? a : b;
          const other = direction === 'a' ? b : a;
          const foreign = direction === 'a' ? ca : cb;
          let restored: Interaction | undefined;
          try {
            if (resumeBy === 'manual') original.resume();
            else (direction === 'a' ? firstA : firstB).end();
            restored = new Interaction({ resume: direction === 'a' ? sa : sb, analytics: foreign });
            restored.end();
            const work = () =>
              tracer
                .startSpan(
                  'other private follow-up',
                  { attributes: attrs(other.id, 'OTHER_PRIVATE_AFTER_RESTORE') },
                  ROOT_CONTEXT,
                )
                .end();
            if (route === 'ambient') other.run(work);
            else work();
            await provider.forceFlush();
            a.end();
            b.end();
            expect(
              JSON.stringify(foreign.events),
              "another tenant received the other paused owner's private input/output",
            ).not.toContain('OTHER_PRIVATE_AFTER_RESTORE');
            const own = direction === 'a' ? cb : ca;
            expect(JSON.stringify(own.events).includes('OTHER_PRIVATE_AFTER_RESTORE_OUTPUT')).toBe(
              route === 'ambient',
            );
          } finally {
            a.end();
            b.end();
            restored?.end();
            firstA.end();
            firstB.end();
            await provider.shutdown();
          }
        });
      });
    });
  });
});
