import { ROOT_CONTEXT } from '@opentelemetry/api';
import { BasicTracerProvider, type ReadableSpan } from '@opentelemetry/sdk-trace-base';
import { describe, expect, it, vi } from 'vitest';
import { configure, Interaction, type PausedInteraction } from '../../src/index.ts';
import { interactionOwners } from '../../src/core/state.ts';
import { InteractionRegistry } from '../../src/core/interaction-registry.ts';
import { createSpanProcessor } from '../../src/tracing/setup.ts';
import { captureWarnings, type FakeAnalytics } from '../helpers.ts';
import { collect } from './completed-owner-helpers.ts';
import { attrs, client, identity, setup } from './duplicate-id-helpers.ts';

// SDK-7017 path 3: a detached span that gets its interaction ID only after start must never reach
// a same-ID tenant that did not exist when the span started.
const calls = (analytics: FakeAnalytics, key: string) =>
  analytics
    .named('ai_response_received')
    .reduce((n, event) => n + Number(event.properties[key]), 0);

// shared-new: A and B live while the ID is set, both end, then C starts (the canonical S3).
// shared-one-left: A and B live while the ID is set, B (whose work it may be) ends, A remains.
// single: only A, live from start to end (unchanged single-tenant control).
describe.each(['simple', 'batch'] as const)('%s late interaction ID (S3)', (processor) => {
  it.each(
    (['model', 'tool', 'late-ai'] as const).flatMap((kind) =>
      (['shared-new', 'shared-one-left', 'single'] as const).map((live) => ({ kind, live })),
    ),
  )('$kind span, $live', async ({ kind, live }) => {
    setup(false);
    const ca = client(),
      cb = client(),
      cc = client();
    const provider = new BasicTracerProvider({
      spanProcessors: [createSpanProcessor({ processor, productEvents: true })],
    });
    const a = new Interaction({ ...identity(), analytics: ca });
    const b = live === 'single' ? undefined : new Interaction({ ...identity(), analytics: cb });
    const owners = [a, ...(b ? [b] : [])];
    const full = attrs('1', 'LATE_PRIVATE', kind === 'tool' ? 'tool' : 'model');
    const { 'rudderstack.interaction_id': id, ...rest } = full;
    const span = provider
      .getTracer('late-id-owner')
      .startSpan('no ID yet', { attributes: kind === 'late-ai' ? {} : rest }, ROOT_CONTEXT);
    const key = kind === 'tool' ? 'tool_call_count' : 'llm_call_count';
    try {
      if (kind === 'late-ai') span.setAttributes(full);
      else span.setAttribute('rudderstack.interaction_id', id);
      if (live === 'shared-new') {
        a.end();
        b!.end();
        owners.push(new Interaction({ ...identity(), analytics: cc }));
      }
      if (live === 'shared-one-left') b!.end();
      span.end();
      for (const owner of owners) owner.end();
      await provider.forceFlush();
      if (live !== 'single') {
        const others =
          live === 'shared-new'
            ? ([
                ['late tenant C', cc],
                ['tenant B', cb],
              ] as const)
            : ([['remaining tenant A', ca]] as const);
        for (const [label, analytics] of others) {
          expect(JSON.stringify(analytics.events), `${label} received the span`).not.toContain(
            'LATE_PRIVATE',
          );
          expect(calls(analytics, key), `${label} counted the span`).toBe(0);
        }
      } else {
        // Unchanged single-tenant behaviour: the only owner, live from start to end, receives it.
        expect(JSON.stringify(ca.events)).toContain('LATE_PRIVATE_OUTPUT');
        expect(calls(ca, key)).toBe(1);
      }
    } finally {
      span.end();
      for (const owner of owners) owner.end();
      await provider.shutdown();
    }
  });

  // Known limit, single tenant: a turn that ends while the span is open could own it, so the
  // next turn with the same IDs and client does not receive its late ID.
  it.each(['model', 'tool'] as const)(
    '%s span open across two turns of one tenant drops',
    async (kind) => {
      setup(false);
      const ca = client();
      const provider = new BasicTracerProvider({
        spanProcessors: [createSpanProcessor({ processor, productEvents: true })],
      });
      const first = new Interaction({ ...identity(), analytics: ca });
      const full = attrs('1', 'LATE_PRIVATE', kind);
      const { 'rudderstack.interaction_id': id, ...rest } = full;
      const span = provider
        .getTracer('late-id-owner')
        .startSpan('no ID yet', { attributes: rest }, ROOT_CONTEXT);
      let second: Interaction | undefined;
      try {
        first.end();
        second = new Interaction({ ...identity(), analytics: ca });
        span.setAttribute('rudderstack.interaction_id', id);
        span.end();
        second.end();
        await provider.forceFlush();
        expect(JSON.stringify(ca.events)).not.toContain('LATE_PRIVATE');
        expect(calls(ca, kind === 'tool' ? 'tool_call_count' : 'llm_call_count')).toBe(0);
      } finally {
        span.end();
        first.end();
        second?.end();
        await provider.shutdown();
      }
    },
  );

  // A and B start after the span; B ends before the ID is set. The processor cannot see when the
  // ID was set, so B could own it: the span drops (same in Go and Python).
  it.each(['model', 'tool'] as const)(
    '%s span drops when a same-ID run ended while it was open (ID timing not observable)',
    async (kind) => {
      setup(false);
      const ca = client(),
        cb = client();
      const provider = new BasicTracerProvider({
        spanProcessors: [createSpanProcessor({ processor, productEvents: true })],
      });
      const { 'rudderstack.interaction_id': id, ...rest } = attrs('1', 'LATE_PRIVATE', kind);
      const span = provider
        .getTracer('late-id-owner')
        .startSpan('no ID yet', { attributes: rest }, ROOT_CONTEXT);
      const a = new Interaction({ ...identity(), analytics: ca });
      const b = new Interaction({ ...identity(), analytics: cb });
      try {
        b.end();
        span.setAttribute('rudderstack.interaction_id', id);
        span.end();
        a.end();
        await provider.forceFlush();
        for (const analytics of [ca, cb]) {
          expect(JSON.stringify(analytics.events)).not.toContain('LATE_PRIVATE');
          expect(calls(analytics, kind === 'tool' ? 'tool_call_count' : 'llm_call_count')).toBe(0);
        }
      } finally {
        span.end();
        a.end();
        b.end();
        await provider.shutdown();
      }
    },
  );

  // Single tenant, span open across a token restore: the original's run continues in the restored
  // run, so the original leaving (ended by the app, or collected) is no retirement (as on main).
  const restoreRows = (['in-process', 'JSON'] as const).flatMap((format) =>
    (['model', 'tool'] as const).map((kind) => ({ format, kind })),
  );
  const snapshotOf = (owner: Interaction, format: 'in-process' | 'JSON') => {
    const snapshot = owner.pause()!;
    return format === 'JSON'
      ? (JSON.parse(JSON.stringify(snapshot)) as PausedInteraction)
      : snapshot;
  };
  const expectRestoredReceived = (analytics: FakeAnalytics, kind: 'model' | 'tool') => {
    expect(JSON.stringify(analytics.events)).toContain('LATE_PRIVATE_OUTPUT');
    expect(calls(analytics, kind === 'tool' ? 'tool_call_count' : 'llm_call_count')).toBe(1);
  };

  it.each(restoreRows)(
    '$kind span across a $format restore whose original the app ended reaches the restored run',
    async ({ format, kind }) => {
      setup(false);
      const ca = client();
      const provider = new BasicTracerProvider({
        spanProcessors: [createSpanProcessor({ processor, productEvents: true })],
      });
      const a = new Interaction({ ...identity(), analytics: ca });
      const { 'rudderstack.interaction_id': id, ...rest } = attrs('1', 'LATE_PRIVATE', kind);
      const span = provider
        .getTracer('late-id-owner')
        .startSpan('no ID yet', { attributes: rest }, ROOT_CONTEXT);
      const restored = new Interaction({ resume: snapshotOf(a, format), analytics: ca });
      try {
        a.end();
        span.setAttribute('rudderstack.interaction_id', id);
        span.end();
        restored.end();
        await provider.forceFlush();
        expectRestoredReceived(ca, kind);
      } finally {
        span.end();
        a.end();
        restored.end();
        await provider.shutdown();
      }
    },
  );

  it.skipIf(!globalThis.gc).each(restoreRows)(
    '$kind span across a $format restore whose original was collected reaches the restored run',
    async ({ format, kind }) => {
      setup(false);
      const ca = client();
      const provider = new BasicTracerProvider({
        spanProcessors: [createSpanProcessor({ processor, productEvents: true })],
      });
      const { 'rudderstack.interaction_id': id, ...rest } = attrs('1', 'LATE_PRIVATE', kind);
      const { span, restored, ref } = (() => {
        const a = new Interaction({ ...identity(), analytics: ca });
        const span = provider
          .getTracer('late-id-owner')
          .startSpan('no ID yet', { attributes: rest }, ROOT_CONTEXT);
        const restored = new Interaction({ resume: snapshotOf(a, format), analytics: ca });
        return { span, restored, ref: new WeakRef(a) };
      })();
      try {
        await collect();
        expect(ref.deref()).toBeUndefined();
        span.setAttribute('rudderstack.interaction_id', id);
        span.end();
        restored.end();
        await provider.forceFlush();
        expectRestoredReceived(ca, kind);
      } finally {
        span.end();
        restored.end();
        await provider.shutdown();
      }
    },
  );

  it.each(['running', 'resume-then-pause', 'held-paused'] as const)(
    'original after restored run ended accepts late ID only after resume: %s',
    async (phase) => {
      setup(false);
      const ca = client();
      const provider = new BasicTracerProvider({
        spanProcessors: [createSpanProcessor({ processor, productEvents: true })],
      });
      const a = new Interaction({ ...identity(), analytics: ca });
      const restored = new Interaction({ resume: a.pause()!, analytics: ca });
      restored.end();
      if (phase !== 'held-paused') a.resume();
      if (phase === 'resume-then-pause') a.pause();
      const { 'rudderstack.interaction_id': id, ...rest } = attrs('1', 'LATE_PRIVATE');
      const span = provider
        .getTracer('late-id-owner')
        .startSpan('no ID yet', { attributes: rest }, ROOT_CONTEXT);
      try {
        span.setAttribute('rudderstack.interaction_id', id);
        span.end();
        a.end();
        await provider.forceFlush();
        if (phase === 'held-paused') {
          expect(JSON.stringify(ca.events)).not.toContain('LATE_PRIVATE');
          expect(calls(ca, 'llm_call_count')).toBe(0);
        } else expectRestoredReceived(ca, 'model');
      } finally {
        span.end();
        a.end();
        restored.end();
        await provider.shutdown();
      }
    },
  );

  it('span never seen at start still records to a resumed original', async () => {
    setup(false);
    const ca = client();
    const spanProcessor = createSpanProcessor({ processor, productEvents: true });
    const provider = new BasicTracerProvider({ spanProcessors: [spanProcessor] });
    const unseenProvider = new BasicTracerProvider();
    const a = new Interaction({ ...identity(), analytics: ca });
    const restored = new Interaction({ resume: a.pause()!, analytics: ca });
    restored.end();
    a.resume();
    const span = unseenProvider
      .getTracer('late-id-owner')
      .startSpan('unseen', { attributes: attrs('1', 'LATE_PRIVATE') }, ROOT_CONTEXT);
    try {
      span.end();
      spanProcessor.onEnd(span as unknown as ReadableSpan);
      a.end();
      await provider.forceFlush();
      expectRestoredReceived(ca, 'model');
    } finally {
      span.end();
      a.end();
      restored.end();
      await provider.shutdown();
      await unseenProvider.shutdown();
    }
  });

  it
    .skipIf(!globalThis.gc)
    .each(
      (['model', 'tool'] as const).flatMap((kind) =>
        (['running', 'resume-then-pause'] as const).map((phase) => ({ kind, phase })),
      ),
    )(
    '$kind span drops across collection of a resumed original: $phase',
    async ({ kind, phase }) => {
      setup(false);
      const ca = client();
      const provider = new BasicTracerProvider({
        spanProcessors: [createSpanProcessor({ processor, productEvents: true })],
      });
      const { 'rudderstack.interaction_id': id, ...rest } = attrs('1', 'LATE_PRIVATE', kind);
      const { span, restored, ref } = (() => {
        const a = new Interaction({ ...identity(), analytics: ca });
        const restored = new Interaction({ resume: a.pause()!, analytics: ca });
        a.resume();
        if (phase === 'resume-then-pause') a.pause();
        const span = provider
          .getTracer('late-id-owner')
          .startSpan('no ID yet', { attributes: rest }, ROOT_CONTEXT);
        return { span, restored, ref: new WeakRef(a) };
      })();
      try {
        await collect();
        expect(ref.deref()).toBeUndefined();
        span.setAttribute('rudderstack.interaction_id', id);
        span.end();
        restored.end();
        await provider.forceFlush();
        expect(JSON.stringify(ca.events)).not.toContain('LATE_PRIVATE');
        expect(calls(ca, kind === 'tool' ? 'tool_call_count' : 'llm_call_count')).toBe(0);
      } finally {
        span.end();
        restored.end();
        await provider.shutdown();
      }
    },
  );

  it('evicted target retirement drops an older late ID but accepts a new span', async () => {
    setup(false);
    configure({ limits: { maxMapEntries: 2 }, onError: () => {} });
    const ca = client();
    const provider = new BasicTracerProvider({
      spanProcessors: [createSpanProcessor({ processor, productEvents: true })],
    });
    const tracer = provider.getTracer('late-id-owner');
    const { 'rudderstack.interaction_id': id, ...rest } = attrs('1', 'EVICTED_PRIVATE');
    const target = new Interaction({ ...identity(), analytics: ca });
    const older = tracer.startSpan('before eviction', { attributes: rest }, ROOT_CONTEXT);
    let live: Interaction | undefined;
    try {
      target.end();
      for (const other of ['other-1', 'other-2'])
        new Interaction({ ...identity(other), analytics: ca }).end();
      live = new Interaction({ ...identity(), analytics: ca });
      older.setAttribute('rudderstack.interaction_id', id);
      older.end();
      const { 'rudderstack.interaction_id': freshId, ...freshAttrs } = attrs('1', 'FRESH_PRIVATE');
      const fresh = tracer.startSpan('after eviction', { attributes: freshAttrs }, ROOT_CONTEXT);
      fresh.setAttribute('rudderstack.interaction_id', freshId);
      fresh.end();
      live.end();
      await provider.forceFlush();
      expect(JSON.stringify(ca.events)).not.toContain('EVICTED_PRIVATE');
      expect(JSON.stringify(ca.events)).toContain('FRESH_PRIVATE_OUTPUT');
      expect(calls(ca, 'llm_call_count')).toBe(1);
    } finally {
      older.end();
      target.end();
      live?.end();
      await provider.shutdown();
    }
  });

  // Chain O -> C1 -> C2: whichever link is collected first, the run continues in C2 (review R3).
  it.skipIf(!globalThis.gc).each(['C1 then O', 'O then C1'] as const)(
    'span across a restore chain whose links are collected %s reaches the newest run',
    async (order) => {
      setup(false);
      const ca = client();
      const provider = new BasicTracerProvider({
        spanProcessors: [createSpanProcessor({ processor, productEvents: true })],
      });
      const { 'rudderstack.interaction_id': id, ...rest } = attrs('1', 'LATE_PRIVATE');
      const held = new Map<'o' | 'c1', Interaction>();
      const { span, c2 } = (() => {
        const o = new Interaction({ ...identity(), analytics: ca });
        const span = provider
          .getTracer('late-id-owner')
          .startSpan('no ID yet', { attributes: rest }, ROOT_CONTEXT);
        const c1 = new Interaction({ resume: o.pause()!, analytics: ca });
        const c2 = new Interaction({ resume: c1.pause()!, analytics: ca });
        held.set('o', o).set('c1', c1);
        return { span, c2 };
      })();
      try {
        for (const link of order === 'C1 then O'
          ? (['c1', 'o'] as const)
          : (['o', 'c1'] as const)) {
          const ref = new WeakRef(held.get(link)!);
          held.delete(link);
          await collect();
          expect(ref.deref()).toBeUndefined();
        }
        span.setAttribute('rudderstack.interaction_id', id);
        span.end();
        c2.end();
        await provider.forceFlush();
        expectRestoredReceived(ca, 'model');
      } finally {
        span.end();
        c2.end();
        await provider.shutdown();
      }
    },
  );

  // An original the app resumes runs on its own, so its later end is a retirement even while its
  // restored run is live (as in Go and Python).
  it.each(['model', 'tool'] as const)(
    '%s span drops when a resumed original ends while its restored run is live',
    async (kind) => {
      setup(false);
      const ca = client();
      const provider = new BasicTracerProvider({
        spanProcessors: [createSpanProcessor({ processor, productEvents: true })],
      });
      const a = new Interaction({ ...identity(), analytics: ca });
      const restored = new Interaction({ resume: a.pause()!, analytics: ca });
      const { 'rudderstack.interaction_id': id, ...rest } = attrs('1', 'LATE_PRIVATE', kind);
      const span = provider
        .getTracer('late-id-owner')
        .startSpan('no ID yet', { attributes: rest }, ROOT_CONTEXT);
      try {
        a.resume();
        a.end();
        span.setAttribute('rudderstack.interaction_id', id);
        span.end();
        restored.end();
        await provider.forceFlush();
        expect(JSON.stringify(ca.events)).not.toContain('LATE_PRIVATE');
        expect(calls(ca, kind === 'tool' ? 'tool_call_count' : 'llm_call_count')).toBe(0);
      } finally {
        span.end();
        a.end();
        restored.end();
        await provider.shutdown();
      }
    },
  );
});

// An older copy's shared registry has no retirement clock: late-ID spans drop (fail closed) and
// the processor says so once.
it('an older shared registry drops late-ID spans and warns once', async () => {
  setup(false);
  const ca = client();
  const registry = interactionOwners as unknown as Record<string, unknown>;
  const keys = ['watch', 'tick', 'retiredSince'];
  for (const key of keys)
    Object.defineProperty(registry, key, { value: undefined, configurable: true });
  const provider = new BasicTracerProvider({
    spanProcessors: [createSpanProcessor({ processor: 'simple', productEvents: true })],
  });
  const a = new Interaction({ ...identity(), analytics: ca });
  const { 'rudderstack.interaction_id': id, ...rest } = attrs('1', 'LATE_PRIVATE');
  try {
    const warnings = await captureWarnings(() => {
      for (let n = 0; n < 2; n++) {
        const span = provider
          .getTracer('late-id-owner')
          .startSpan('no ID yet', { attributes: rest }, ROOT_CONTEXT);
        span.setAttribute('rudderstack.interaction_id', id);
        span.end();
      }
    });
    a.end();
    await provider.forceFlush();
    expect(warnings.filter((w) => w.includes('older copy'))).toHaveLength(1);
    expect(calls(ca, 'llm_call_count')).toBe(0);
  } finally {
    for (const key of keys) Reflect.deleteProperty(registry, key);
    a.end();
    await provider.shutdown();
  }
});

it('repeated retirements reinsert the ID and evict history in tick order', () => {
  setup(false);
  configure({ limits: { maxMapEntries: 2 }, onError: () => {} });
  const ca = client();
  const retire = (id: string) => new Interaction({ ...identity(id), analytics: ca }).end();
  retire('target');
  const first = interactionOwners.tick;
  retire('other-1');
  const second = interactionOwners.tick;
  retire('target');
  const repeated = interactionOwners.tick;
  retire('other-2');
  expect(interactionOwners.retiredSince('target', second)).toBe(true);
  // The missing-ID floor is other-1's tick, not the target's newer tick.
  expect(interactionOwners.retiredSince('missing', first)).toBe(true);
  expect(interactionOwners.retiredSince('missing', second)).toBe(false);
  retire('other-3');
  expect(interactionOwners.retiredSince('target', second)).toBe(true);
  expect(interactionOwners.retiredSince('missing', second)).toBe(true);
  expect(interactionOwners.retiredSince('missing', repeated)).toBe(false);
});

it('retirement-map eviction reports limit_reached once per minute', () => {
  setup(false);
  const onError = vi.fn();
  configure({ limits: { maxMapEntries: 10_000 }, onError });
  const registry = new InteractionRegistry(new Map(), new Map(), undefined, () => 2);
  const ca = client();
  for (const id of ['first', 'second', 'third', 'fourth']) {
    const owner = new Interaction({ ...identity(id), analytics: ca });
    registry.register(owner);
    owner.end();
    registry.unregister(owner);
  }
  expect(onError).toHaveBeenCalledTimes(1);
  expect(onError).toHaveBeenCalledWith(
    expect.objectContaining({ message: expect.stringContaining('limits.maxMapEntries (2)') }),
    { kind: 'limit_reached', where: 'interaction.retired' },
  );
});
