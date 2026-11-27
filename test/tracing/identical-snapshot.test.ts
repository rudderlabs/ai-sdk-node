import { describe, expect, it } from 'vitest';
import { ROOT_CONTEXT } from '@opentelemetry/api';
import { BasicTracerProvider } from '@opentelemetry/sdk-trace-base';
import { interactionOwners } from '../../src/core/state.ts';
import { Interaction } from '../../src/index.ts';
import { createSpanProcessor } from '../../src/tracing/setup.ts';
import { portable } from './duplicate-id-helpers.ts';
import { checkedClient, setup } from '../helpers.ts';
describe.each(['simple', 'batch'] as const)(
  'same identity across tenant clients %s',
  (processor) => {
    describe.each(['a', 'b'] as const)('restores %s', (restore) => {
      it.each([false, true])(
        'restoring a legacy snapshot must preserve the other paused owner emitSpans=%s',
        async (emitSpans) => {
          setup({ emitSpans, emitLlmCalls: true, captureContent: true, redact: false });
          const ca = checkedClient(),
            cb = checkedClient();
          const options = {
            interactionId: 'same-id',
            userId: 'user-1',
            anonymousId: 'anon-1',
            conversationId: 'conversation-1',
          };
          const a = new Interaction({ ...options, analytics: ca });
          const snapshot = portable(a.pause());
          const b = new Interaction({ ...options, analytics: cb });
          const snapshotB = portable(b.pause());
          const restored = new Interaction({
            resume: restore === 'a' ? snapshot : snapshotB,
            analytics: restore === 'a' ? ca : cb,
          });
          expect([...interactionOwners.values()]).toEqual(expect.arrayContaining([a, b, restored]));
          expect(interactionOwners.size).toBe(3);
          expect(a.paused).toBe(true);
          expect(b.paused).toBe(true);
          restored.end();
          const other = restore === 'a' ? b : a;
          const expected = restore === 'a' ? cb : ca;
          const foreign = restore === 'a' ? ca : cb;
          const provider = new BasicTracerProvider({
            spanProcessors: [createSpanProcessor({ processor, productEvents: true })],
          });
          try {
            provider
              .getTracer('same-id')
              .startSpan(
                'B private follow-up',
                {
                  attributes: {
                    'rudderstack.interaction_id': other.id,
                    'gen_ai.operation.name': 'chat',
                    'gen_ai.provider.name': 'openai',
                    'gen_ai.request.model': 'mock',
                    'gen_ai.completion.0.content': 'B_PRIVATE_IDENTICAL_SNAPSHOT_FIELDS',
                  },
                },
                ROOT_CONTEXT,
              )
              .end();
            await provider.forceFlush();
            // ID-only lookup may drop the call; direct ownership must still route it safely.
            other.recordCall({
              provider: 'openai',
              model: 'mock',
              outputText: 'DIRECT_PRIVATE_AFTER_AMBIGUOUS_RESTORE',
            });
            a.end();
            b.end();
            await provider.forceFlush();
            expect(JSON.stringify(foreign.events)).not.toContain(
              'B_PRIVATE_IDENTICAL_SNAPSHOT_FIELDS',
            );
            expect(JSON.stringify(expected.events)).toContain(
              'DIRECT_PRIVATE_AFTER_AMBIGUOUS_RESTORE',
            );
            expect(JSON.stringify(foreign.events)).not.toContain(
              'DIRECT_PRIVATE_AFTER_AMBIGUOUS_RESTORE',
            );
          } finally {
            a.end();
            b.end();
            restored.end();
            await provider.shutdown();
          }
        },
      );
    });
  },
);

it('an ambiguous legacy restore needs a new admission slot', () => {
  setup({ limits: { maxOpenInteractions: 2 }, onError: () => {} });
  const options = {
    interactionId: 'ambiguous-admission',
    userId: 'same-user',
    conversationId: 'same-conversation',
  };
  const a = new Interaction({ ...options, analytics: checkedClient() });
  const snapshot = portable(a.pause());
  const b = new Interaction({ ...options, analytics: checkedClient() });
  b.pause();
  const restored = new Interaction({ resume: snapshot, analytics: checkedClient() });
  try {
    expect([...interactionOwners.values()]).toEqual([a, b]);
    expect(interactionOwners.size).toBe(2);
    expect(a.paused).toBe(true);
    expect(b.paused).toBe(true);
    expect(restored.recordCall({ provider: 'openai', model: 'mock' })).toBe(false);
  } finally {
    a.end();
    b.end();
    restored.end();
  }
});
