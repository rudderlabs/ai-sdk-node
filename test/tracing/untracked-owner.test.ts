import { ROOT_CONTEXT } from '@opentelemetry/api';
import { BasicTracerProvider } from '@opentelemetry/sdk-trace-base';
import { describe, expect, it } from 'vitest';
import { configure, currentInteraction, Interaction, joinInteraction } from '../../src/index.ts';
import { interactionOwners } from '../../src/core/state.ts';
import { createSpanProcessor } from '../../src/tracing/setup.ts';
import type { FakeAnalytics } from '../helpers.ts';
import { collect } from './completed-owner-helpers.ts';
import { attrs, client, identity, portable, setup } from './duplicate-id-helpers.ts';

// SDK-7017: a run refused at maxOpenInteractions sends nothing, but its detached spans name the
// same ID as a tracked tenant's run and must never reach that tenant.
type Kind = 'model' | 'tool';
const call = { provider: 'openai', model: 'mock', inputTokens: 2, outputTokens: 3 };

function start(processor: 'simple' | 'batch') {
  setup(false);
  configure({ limits: { maxOpenInteractions: 1 }, onError: () => {} });
  const provider = new BasicTracerProvider({
    spanProcessors: [createSpanProcessor({ processor, productEvents: true })],
  });
  return { provider, tracer: provider.getTracer('untracked-owner') };
}

function received(analytics: FakeAnalytics, kind: Kind, secret: string): boolean {
  const key = kind === 'model' ? 'llm_call_count' : 'tool_call_count';
  const calls = analytics
    .named('ai_response_received')
    .reduce((n, event) => n + Number(event.properties[key]), 0);
  return JSON.stringify(analytics.events).includes(secret) || calls > 0;
}

describe.each(['simple', 'batch'] as const)('%s run refused at the cap', (processor) => {
  it.each(
    (['start', 'late'] as const).flatMap((when) =>
      (['model', 'tool'] as const).map((kind) => ({ when, kind })),
    ),
  )("B's detached $kind span with the ID at $when never reaches A", async ({ when, kind }) => {
    const { provider, tracer } = start(processor);
    const ca = client(),
      cb = client();
    const a = new Interaction({ ...identity(), analytics: ca });
    const b = new Interaction({ ...identity(), analytics: cb });
    try {
      expect(interactionOwners.size).toBe(1);
      const { 'rudderstack.interaction_id': id, ...rest } = attrs('1', 'B_PRIVATE', kind);
      const span = tracer.startSpan(
        "B's detached work",
        { attributes: when === 'start' ? { ...rest, 'rudderstack.interaction_id': id } : rest },
        ROOT_CONTEXT,
      );
      if (when === 'late') span.setAttribute('rudderstack.interaction_id', id);
      span.end();
      b.end();
      a.end();
      await provider.forceFlush();
      expect(received(ca, kind, 'B_PRIVATE'), 'tracked tenant A received B').toBe(false);
    } finally {
      a.end();
      b.end();
      await provider.shutdown();
    }
  });

  it('a refused run never takes a slot or changes admission', () => {
    start(processor);
    const a = new Interaction({ ...identity(), analytics: client() });
    const b = new Interaction({ ...identity(), analytics: client() });
    const refused = new Interaction({ ...identity('other'), analytics: client() });
    let next: Interaction | undefined;
    try {
      expect(b.recordCall(call)).toBe(false);
      expect(refused.recordCall(call)).toBe(false);
      expect(interactionOwners.size).toBe(1);
      expect([...interactionOwners.values()]).toEqual([a]);
      a.end();
      next = new Interaction({ ...identity('other'), analytics: client() });
      expect(next.recordCall(call)).toBe(true);
      expect(interactionOwners.size).toBe(1);
    } finally {
      a.end();
      b.end();
      refused.end();
      next?.end();
    }
  });

  // A refused run is no restore candidate: a token-less restore beside it must not mark the
  // tracked run ambiguous for joinInteraction (review R2).
  it('a token-less restore beside a refused run leaves the tracked run joinable', () => {
    start(processor);
    const a = new Interaction({ ...identity(), analytics: client() });
    const snapshot = portable(a.pause());
    const b = new Interaction({ ...identity(), analytics: client() });
    const restored = new Interaction({ resume: snapshot, analytics: client() });
    try {
      b.end();
      restored.end();
      a.resume();
      expect(joinInteraction({ interactionId: a.id }, () => currentInteraction())).toBe(a);
    } finally {
      a.end();
      b.end();
      restored.end();
    }
  });

  it.each(['start', 'late'] as const)(
    'after B ends, a detached span with the ID at %s reaches A again',
    async (when) => {
      const { provider, tracer } = start(processor);
      const ca = client();
      const a = new Interaction({ ...identity(), analytics: ca });
      const b = new Interaction({ ...identity(), analytics: client() });
      try {
        b.end();
        const { 'rudderstack.interaction_id': id, ...rest } = attrs('1', 'A_PRIVATE');
        const span = tracer.startSpan(
          "A's detached work",
          { attributes: when === 'start' ? { ...rest, 'rudderstack.interaction_id': id } : rest },
          ROOT_CONTEXT,
        );
        if (when === 'late') span.setAttribute('rudderstack.interaction_id', id);
        span.end();
        await provider.forceFlush();
        expect(a.callCount).toBe(1);
      } finally {
        a.end();
        b.end();
        await provider.shutdown();
      }
    },
  );

  it.skipIf(!globalThis.gc)(
    'after B is collected without an end, a detached span reaches A again',
    async () => {
      const { provider, tracer } = start(processor);
      const a = new Interaction({ ...identity(), analytics: client() });
      const ref = (() => new WeakRef(new Interaction({ ...identity(), analytics: client() })))();
      try {
        await collect();
        expect(ref.deref()).toBeUndefined();
        tracer
          .startSpan("A's detached work", { attributes: attrs('1', 'A_PRIVATE') }, ROOT_CONTEXT)
          .end();
        await provider.forceFlush();
        expect(a.callCount).toBe(1);
      } finally {
        a.end();
        await provider.shutdown();
      }
    },
  );
});
