import { ROOT_CONTEXT, type Span } from '@opentelemetry/api';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import { beforeEach, expect, it } from 'vitest';
import { Interaction, type PausedInteraction } from '../../src/index.ts';
import { interactionOwners } from '../../src/core/state.ts';
import { createSpanProcessor } from '../../src/tracing/setup.ts';
import { FakeAnalytics, setup } from '../helpers.ts';
import { collect, model } from './completed-owner-helpers.ts';

beforeEach(() => {
  setup({
    emitLlmCalls: true,
    captureContent: true,
    redact: false,
    limits: { maxOpenInteractions: 1, interactionTtlMs: 60000 },
  });
});

it
  .skipIf(!globalThis.gc)
  .each(
    ['ended', 'paused'].flatMap((lifecycle) =>
      ['app', 'batch', 'memory'].map((retention) => ({ lifecycle, retention })),
    ),
  )(
  'releases a $lifecycle owner and client with $retention span retention',
  async ({ lifecycle, retention }) => {
    const memory = new InMemorySpanExporter();
    const provider = new BasicTracerProvider({
      spanProcessors: [
        // Omit processor for the default batch queue; do not flush it before collection.
        createSpanProcessor({
          ...(retention === 'batch' ? {} : { processor: 'simple' as const }),
          productEvents: true,
        }),
        ...(retention === 'memory' ? [new SimpleSpanProcessor(memory)] : []),
      ],
    });
    const held: Span[] = [];
    const refs = (() => {
      // A checkedClient would itself retain this client until afterEach.
      const analytics = new FakeAnalytics();
      const owner = new Interaction({
        interactionId: 'retained-owner',
        userId: 'tenant-a',
        analytics,
      });
      const snapshot = lifecycle === 'paused' ? owner.pause() : undefined;
      const span = owner.run(() =>
        provider.getTracer('retained-owner').startSpan('plain', {}, ROOT_CONTEXT),
      );
      span.end();
      if (lifecycle === 'ended') owner.end();
      if (retention === 'app') held.push(span);
      return { owner: new WeakRef(owner), analytics: new WeakRef(analytics), snapshot };
    })();
    try {
      if (retention !== 'batch') await provider.forceFlush();
      await collect();
      expect(refs.owner.deref()).toBeUndefined();
      expect(refs.analytics.deref()).toBeUndefined();
      expect([...interactionOwners.values()]).toHaveLength(0);
      if (retention === 'app') expect(held).toHaveLength(1);
      if (retention === 'memory') expect(memory.getFinishedSpans()).toHaveLength(1);
      if (refs.snapshot) {
        // Collection releases the owner/client and its slot; the restore is admitted normally.
        expect(interactionOwners.size).toBe(0);
        const restored = new Interaction({ resume: refs.snapshot });
        expect(restored.recordCall({ provider: 'openai', model: 'owner-mock' })).toBe(true);
        restored.end();
      }
      expect(interactionOwners.size).toBe(0);
      const next = new Interaction({ interactionId: 'next-owner', userId: 'tenant-b' });
      try {
        expect([...interactionOwners.values()]).toEqual([next]);
        expect(
          next.recordCall({
            provider: 'openai',
            model: 'owner-mock',
            inputTokens: 2,
            outputTokens: 3,
          }),
        ).toBe(true);
      } finally {
        next.end();
      }
    } finally {
      held.length = 0;
      memory.reset();
      await provider.shutdown();
    }
  },
);

it.skipIf(!globalThis.gc)(
  'collects a displaced paused original despite a retained span, releasing ID ambiguity',
  async () => {
    const provider = new BasicTracerProvider({
      spanProcessors: [createSpanProcessor({ processor: 'simple', productEvents: true })],
    });
    const tracer = provider.getTracer('ambiguity');
    const { ref, snapshot, span } = (() => {
      const original = new Interaction({ interactionId: 'transfer', userId: 'tenant-a' });
      const snapshot = JSON.parse(JSON.stringify(original.pause())) as PausedInteraction;
      const span = original.run(() => tracer.startSpan('plain', {}, ROOT_CONTEXT));
      span.end();
      return { ref: new WeakRef(original), snapshot, span };
    })();
    const restored = new Interaction({ resume: snapshot });
    try {
      // The original is still alive in this job: a counted-slot transfer must not hide ambiguity.
      expect(ref.deref()).toBeDefined();
      const attributes = { ...model, 'rudderstack.interaction_id': restored.id };
      tracer.startSpan('ambiguous', { attributes }, ROOT_CONTEXT).end();
      expect(restored.callCount).toBe(0);
      await provider.forceFlush();
      await collect();
      expect(ref.deref()).toBeUndefined();
      expect([...interactionOwners.values()]).toEqual([restored]);
      tracer.startSpan('unique follow-up', { attributes }, ROOT_CONTEXT).end();
      expect(restored.callCount).toBe(1);
      expect(span.isRecording()).toBe(false);
    } finally {
      restored.end();
      await provider.shutdown();
    }
  },
);
