import { ROOT_CONTEXT, type Tracer } from '@opentelemetry/api';
import { BasicTracerProvider } from '@opentelemetry/sdk-trace-base';
import { describe, expect, it } from 'vitest';
import { Interaction, type PausedInteraction } from '../../src/index.ts';
import { createSpanProcessor } from '../../src/tracing/setup.ts';
import type { FakeAnalytics } from '../helpers.ts';
import { collect } from './completed-owner-helpers.ts';
import { attrs, client, identity, portable, setup } from './duplicate-id-helpers.ts';

// SDK-7017 paths 1 and 2: a restore must never hand a same-ID tenant the restored run's
// detached spans, whether that tenant is open at the restore or starts after it.
type Format = 'in-process' | 'JSON' | 'tokenless';
type Kind = 'model' | 'tool';
const formats: Format[] = ['in-process', 'JSON', 'tokenless'];
const kinds: Kind[] = ['model', 'tool'];

function snapshotOf(owner: Interaction, format: Format): PausedInteraction {
  const snapshot = owner.pause()!;
  if (format === 'JSON') return JSON.parse(JSON.stringify(snapshot)) as PausedInteraction;
  return format === 'tokenless' ? portable(snapshot) : snapshot;
}

function calls(analytics: FakeAnalytics, kind: Kind): number {
  const key = kind === 'model' ? 'llm_call_count' : 'tool_call_count';
  return analytics
    .named('ai_response_received')
    .reduce((n, event) => n + Number(event.properties[key]), 0);
}

function expectNone(analytics: FakeAnalytics, kind: Kind, label: string): void {
  expect(JSON.stringify(analytics.events), `${label} received A's private content`).not.toContain(
    'A_PRIVATE',
  );
  expect(calls(analytics, kind), `${label} counted A's ${kind} call`).toBe(0);
}

const detached = (tracer: Tracer, id: string, kind: Kind) =>
  tracer
    .startSpan('A detached private', { attributes: attrs(id, 'A_PRIVATE', kind) }, ROOT_CONTEXT)
    .end();

function processorFor(processor: 'simple' | 'batch') {
  const provider = new BasicTracerProvider({
    spanProcessors: [createSpanProcessor({ processor, productEvents: true })],
  });
  return { provider, tracer: provider.getTracer('restored-original-owner') };
}

describe.each(['simple', 'batch'] as const)('%s restore beside an open twin (S1)', (processor) => {
  it.each(
    (['a', 'b'] as const).flatMap((first) =>
      (['open', 'pause-resume'] as const).flatMap((twin) =>
        formats.flatMap((format) => kinds.map((kind) => ({ first, twin, format, kind }))),
      ),
    ),
  )('$first first, B $twin, $format snapshot, $kind', async ({ first, twin, format, kind }) => {
    setup(false);
    const ca = client(),
      cb = client();
    const { provider, tracer } = processorFor(processor);
    const make = (analytics: FakeAnalytics) => new Interaction({ ...identity(), analytics });
    const b0 = first === 'b' ? make(cb) : undefined;
    const a = make(ca);
    const b = b0 ?? make(cb);
    let restored: Interaction | undefined;
    try {
      const snapshot = snapshotOf(a, format);
      if (twin === 'pause-resume') {
        b.pause();
        b.resume();
      }
      restored = new Interaction({ resume: snapshot, analytics: ca });
      restored.end();
      detached(tracer, a.id, kind);
      await provider.forceFlush();
      b.end();
      a.end();
      await provider.forceFlush();
      expectNone(cb, kind, 'tenant B');
    } finally {
      restored?.end();
      a.end();
      b.end();
      await provider.shutdown();
    }
  });
});

describe.each(['simple', 'batch'] as const)('%s restored original still held (S2)', (processor) => {
  it.each(
    (['after', 'before'] as const).flatMap((twin) =>
      formats.flatMap((format) => kinds.map((kind) => ({ twin, format, kind }))),
    ),
  )('B starts $twin the restore, $format snapshot, $kind', async ({ twin, format, kind }) => {
    setup(false);
    const ca = client(),
      cb = client();
    const { provider, tracer } = processorFor(processor);
    const a = new Interaction({ ...identity(), analytics: ca });
    let b: Interaction | undefined;
    let restored: Interaction | undefined;
    try {
      const snapshot = snapshotOf(a, format);
      if (twin === 'before') b = new Interaction({ ...identity(), analytics: cb });
      restored = new Interaction({ resume: snapshot, analytics: ca });
      restored.end();
      // The app still holds the original A, paused.
      expect(a.paused).toBe(true);
      if (twin === 'after') b = new Interaction({ ...identity(), analytics: cb });
      detached(tracer, a.id, kind);
      await provider.forceFlush();
      b!.end();
      a.end();
      await provider.forceFlush();
      expectNone(cb, kind, 'tenant B');
    } finally {
      restored?.end();
      a.end();
      b?.end();
      await provider.shutdown();
    }
  });
});

// Single-tenant behaviour on main, pinned: the displaced original keeps the ID ambiguous while
// the app holds it (the span drops); once it is collected, the restored run receives the span.
describe.each(['simple', 'batch'] as const)('%s single tenant restore control', (processor) => {
  it.each(formats.flatMap((format) => kinds.map((kind) => ({ format, kind }))))(
    'original held: $format snapshot, $kind span while the restored run is open drops',
    async ({ format, kind }) => {
      setup(false);
      const ca = client();
      const { provider, tracer } = processorFor(processor);
      const a = new Interaction({ ...identity(), analytics: ca });
      let restored: Interaction | undefined;
      try {
        restored = new Interaction({ resume: snapshotOf(a, format), analytics: ca });
        detached(tracer, a.id, kind);
        await provider.forceFlush();
        restored.end();
        a.end();
        await provider.forceFlush();
        expect(JSON.stringify(ca.events)).not.toContain('A_PRIVATE');
        expect(calls(ca, kind)).toBe(0);
      } finally {
        restored?.end();
        a.end();
        await provider.shutdown();
      }
    },
  );

  it
    .skipIf(!globalThis.gc)
    .each(formats.flatMap((format) => kinds.map((kind) => ({ format, kind }))))(
    'original collected: $format snapshot, $kind span reaches the restored run',
    async ({ format, kind }) => {
      setup(false);
      const ca = client();
      const { provider, tracer } = processorFor(processor);
      const { ref, snapshot } = (() => {
        const a = new Interaction({ ...identity(), analytics: ca });
        return { ref: new WeakRef(a), snapshot: snapshotOf(a, format) };
      })();
      await collect();
      expect(ref.deref()).toBeUndefined();
      const restored = new Interaction({ resume: snapshot, analytics: ca });
      try {
        detached(tracer, restored.id, kind);
        await provider.forceFlush();
        restored.end();
        await provider.forceFlush();
        expect(JSON.stringify(ca.events)).toContain('A_PRIVATE_OUTPUT');
        expect(calls(ca, kind)).toBe(1);
      } finally {
        restored.end();
        await provider.shutdown();
      }
    },
  );

  // A late ID resolves like a pinned owner: the held original stands for its restored run, which
  // ended, so the span drops instead of reviving the original (review R4).
  it.each(kinds)(
    'original held after its restored run ended: a late-ID %s span does not revive it',
    async (kind) => {
      setup(false);
      const ca = client();
      const { provider, tracer } = processorFor(processor);
      const a = new Interaction({ ...identity(), analytics: ca });
      const restored = new Interaction({ resume: a.pause()!, analytics: ca });
      try {
        restored.end();
        const { 'rudderstack.interaction_id': id, ...rest } = attrs(a.id, 'A_PRIVATE', kind);
        const span = tracer.startSpan('A late private', { attributes: rest }, ROOT_CONTEXT);
        span.setAttribute('rudderstack.interaction_id', id);
        span.end();
        expect(a.paused, 'the paused original was resumed by the span').toBe(true);
        a.end();
        await provider.forceFlush();
        expect(JSON.stringify(ca.events)).not.toContain('A_PRIVATE');
        expect(calls(ca, kind)).toBe(0);
      } finally {
        restored.end();
        a.end();
        await provider.shutdown();
      }
    },
  );
});
