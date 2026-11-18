import { ROOT_CONTEXT } from '@opentelemetry/api';
import { BasicTracerProvider } from '@opentelemetry/sdk-trace-base';
import { describe, expect, it } from 'vitest';
import { Interaction } from '../../src/index.ts';
import { createSpanProcessor } from '../../src/tracing/setup.ts';
import { attrs, client, identity, portable, setup } from './duplicate-id-helpers.ts';

describe.each(['simple', 'batch'] as const)('unresolved owner at start %s', (processor) => {
  describe.each([false, true])('emitSpans=%s', (emitSpans) => {
    it.each(['1', '2'].flatMap((id) => ['detached', 'ambient'].map((route) => ({ id, route }))))(
      'id=$id ambiguous owner span $route then newer tenant created',
      async ({ id, route }) => {
        setup(emitSpans);
        const ca = client(),
          cb = client(),
          cc = client();
        const a = new Interaction({ ...identity(id), analytics: ca });
        const sa = portable(a.pause());
        const b = new Interaction({ ...identity(id), analytics: cb });
        b.pause();
        const restored = new Interaction({ resume: sa, analytics: ca });
        restored.end();
        const provider = new BasicTracerProvider({
          spanProcessors: [createSpanProcessor({ processor, productEvents: true })],
        });
        const work = () =>
          provider
            .getTracer('unresolved')
            .startSpan(
              'B private in-flight',
              { attributes: attrs(b.id, 'B_UNPINNED_PRIVATE') },
              ROOT_CONTEXT,
            );
        const pending = route === 'ambient' ? b.run(work) : work();
        const c = new Interaction({ ...identity(id), analytics: cc });
        try {
          pending.end();
          a.end();
          b.end();
          c.end();
          await provider.forceFlush();
          expect(JSON.stringify(cc.events), 'newer tenant C received B input/output').not.toContain(
            'B_UNPINNED_PRIVATE',
          );
          expect(JSON.stringify(ca.events)).not.toContain('B_UNPINNED_PRIVATE');
          expect(JSON.stringify(cb.events).includes('B_UNPINNED_PRIVATE_OUTPUT')).toBe(
            route === 'ambient',
          );
        } finally {
          pending.end();
          a.end();
          b.end();
          c.end();
          restored.end();
          await provider.shutdown();
        }
      },
    );
  });
});
