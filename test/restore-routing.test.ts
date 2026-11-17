import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { BasicTracerProvider } from '@opentelemetry/sdk-trace-base';
import { expect, it, vi } from 'vitest';
import {
  currentInteraction,
  joinInteraction,
  span,
  shutdown,
  startInteraction,
  type Interaction,
  type PausedInteraction,
} from '../src/index.ts';
import { createSpanProcessor } from '../src/tracing/setup.ts';
import { wrapOpenAI } from '../src/openai/index.ts';
import { state } from '../src/core/state.ts';
import { checkedClient, setup } from './helpers.ts';

const json = (value: unknown): PausedInteraction =>
  JSON.parse(JSON.stringify(value)) as PausedInteraction;
const orders = [[0], [1], [0, 1], [1, 0]];

function restoreInAnotherProcess(snapshot: PausedInteraction): void {
  execFileSync(
    process.execPath,
    [
      fileURLToPath(new URL('./vitest.mjs', import.meta.resolve('vitest/package.json'))),
      'run',
      '--configLoader',
      'native',
      'test/restore-routing.test.ts',
      '-t',
      'another-process',
    ],
    {
      env: { ...process.env, SDK_RESTORE_ROUTING_SNAPSHOT: JSON.stringify(snapshot) },
      stdio: 'pipe',
    },
  );
}

function needsGcWorker(name: string): boolean {
  if (global.gc) return false;
  execFileSync(
    process.execPath,
    [
      fileURLToPath(new URL('./vitest.mjs', import.meta.resolve('vitest/package.json'))),
      'run',
      '--configLoader',
      'native',
      '--execArgv=--expose-gc',
      'test/restore-routing.test.ts',
      '-t',
      name,
    ],
    { env: process.env, stdio: 'pipe' },
  );
  return true;
}

it('collects a dropped paused interaction and its context while keeping its snapshot', async ({
  task,
}) => {
  if (needsGcWorker(task.name)) return;
  setup({ limits: { maxOpenInteractions: 1 } });
  expect(global.gc, 'run with --execArgv=--expose-gc').toBeTypeOf('function');
  const saved = (() => {
    const context = { privatePayload: new Uint8Array(1024 * 1024) };
    const interaction = startInteraction({ userId: 'a', context });
    interaction.recordCall({ provider: 'openai', model: 'm', inputTokens: 5 });
    return {
      interaction: new WeakRef(interaction),
      context: new WeakRef(context),
      snapshot: json(interaction.pause()),
    };
  })();
  // Dereferencing keeps the target alive until the next job, so yield before every GC.
  for (let n = 0; n < 20; n++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
    global.gc!();
    if (!saved.interaction.deref() && !saved.context.deref()) break;
  }
  expect(saved.interaction.deref()).toBeUndefined();
  expect(saved.context.deref()).toBeUndefined();
  restoreInAnotherProcess(saved.snapshot);
  const restored = startInteraction({ resume: saved.snapshot });
  expect(restored.recordCall({ provider: 'openai', model: 'm', inputTokens: 2 })).toBe(true);
  expect(restored.userId).toBe('a');
  restored.end();
});

it('keeps a collected pause token and slot until JSON restore consumes that reservation', async ({
  task,
}) => {
  if (needsGcWorker(task.name)) return;
  const analytics = setup({ limits: { maxOpenInteractions: 2, interactionTtlMs: 1000 } });
  expect(global.gc, 'run with --execArgv=--expose-gc').toBeTypeOf('function');
  const saved = (() => {
    const interaction = startInteraction({ interactionId: 'shared', userId: 'a' });
    return { ref: new WeakRef(interaction), snapshot: json(interaction.pause()) };
  })();
  for (let n = 0; n < 20; n++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
    global.gc!();
    if (!saved.ref.deref()) break;
  }
  expect(saved.ref.deref()).toBeUndefined();
  const other = startInteraction({ interactionId: 'shared', userId: 'b' });
  other.pause();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.now() + 2000);
  await shutdown();
  const refused = startInteraction({ userId: 'third' });
  expect(refused.recordCall({ provider: 'openai', model: 'm' })).toBe(false);
  refused.end();
  expect(state.pausedInteractions.has(saved.snapshot.pause_token!)).toBe(true);
  const restored = startInteraction({ resume: saved.snapshot });
  expect(restored.recordCall({ provider: 'openai', model: 'm', inputTokens: 2 })).toBe(true);
  expect(state.pausedInteractions.has(saved.snapshot.pause_token!)).toBe(false);
  other.run(() => expect(currentInteraction()).toBe(other));
  const stillRefused = startInteraction({ userId: 'fourth' });
  expect(stillRefused.recordCall({ provider: 'openai', model: 'm' })).toBe(false);
  stillRefused.end();
  const stale = startInteraction({ resume: saved.snapshot });
  expect(stale.recordCall({ provider: 'openai', model: 'm' })).toBe(false);
  stale.end();
  restored.end();
  const fresh = startInteraction({ userId: 'fresh' });
  expect(fresh.recordCall({ provider: 'openai', model: 'm' })).toBe(true);
  fresh.end();
  other.end();
  vi.useRealTimers();
  expect(
    analytics
      .named('ai_response_received')
      .filter((e) => e.userId === 'a')
      .at(-1)!.properties,
  ).toMatchObject({ llm_call_count: 1, total_input_tokens: 2 });
});

it.each(orders.flatMap((order) => [false, true].map((joined) => ({ order, joined }))))(
  'routes saved contexts, wrappers and spans only to their own pause: $order, joined=$joined',
  async ({ order, joined }) => {
    setup({ emitSpans: true, emitLlmCalls: true, captureContent: true });
    const clients = [checkedClient(), checkedClient()];
    const originals: Interaction[] = [];
    const snapshots: PausedInteraction[] = [];
    const releases: Array<() => void> = [];
    const targets: Interaction[] = [];
    const provider = new BasicTracerProvider({
      spanProcessors: [
        createSpanProcessor({
          processor: 'simple',
          productEvents: true,
          analytics: clients[0],
          captureContent: true,
        }),
      ],
    });
    const work = clients.map((analytics, n) => {
      const i = startInteraction({
        interactionId: 'shared',
        userId: `tenant-${n}`,
        conversationId: `conv-${n}`,
        analytics,
      });
      originals[n] = i;
      targets[n] = i;
      const pending = i.run(() => {
        const body = async () => {
          await new Promise<void>((resolve) => {
            releases[n] = resolve;
          });
          expect(currentInteraction()).toBe(targets[n]);
          const wrapped = wrapOpenAI({
            chat: {
              completions: {
                create: async () => ({
                  id: `response-${n}`,
                  model: 'm',
                  choices: [{ finish_reason: 'stop', message: { content: `private-${n}` } }],
                  usage: { prompt_tokens: 5, completion_tokens: 2 },
                }),
              },
            },
          });
          await wrapped.chat.completions.create();
          span({ name: `manual-${n}`, operation: 'retrieval' }, () => {});
          const otel = provider.getTracer('app').startSpan(`otel-${n}`, {
            attributes: {
              'gen_ai.operation.name': 'chat',
              'gen_ai.provider.name': 'openai',
              'gen_ai.request.model': 'm',
              'gen_ai.response.id': `otel-response-${n}`,
              'gen_ai.usage.input_tokens': 5,
              'gen_ai.usage.output_tokens': 2,
              'gen_ai.output.messages': `private-${n}`,
            },
          });
          otel.end();
        };
        return joined ? joinInteraction({ interactionId: i.id }, body) : body();
      });
      snapshots[n] = json(i.pause());
      return pending;
    });
    for (const n of order)
      targets[n] = startInteraction({ resume: snapshots[n], analytics: clients[n] });
    releases.forEach((release) => release());
    try {
      await Promise.all(work);
    } finally {
      targets.forEach((i) => i.end());
      originals.forEach((i) => i.end());
      await provider.forceFlush();
      await provider.shutdown();
    }
    clients.forEach((client, n) => {
      const calls = client.named('ai_llm_response_received');
      expect(calls).toHaveLength(2);
      for (const e of calls) {
        expect(e.userId).toBe(`tenant-${n}`);
        expect(e.properties.conversation_id).toBe(`conv-${n}`);
      }
      expect(
        JSON.stringify(
          client.events.filter((e) => !String(e.properties.span_name).startsWith('otel-')),
        ),
      ).not.toContain(`private-${1 - n}`);
    });
    // The OTel exporter uses a fixed client, while SDK spans use their owner's client.
    const otelEvents = clients[0]!
      .named('ai_otel_span')
      .filter((e) => String(e.properties.span_name).startsWith('otel-'));
    expect(otelEvents).toHaveLength(2);
    for (const e of otelEvents)
      expect(e.userId).toBe(`tenant-${String(e.properties.span_name).at(-1)}`);
  },
);

it.each(['legacy', 'resumed', 'paused-again', 'consumed'])(
  'does not reattach a snapshot whose pause is no longer current: %s',
  (kind) => {
    setup();
    const source = startInteraction({ interactionId: 'shared', userId: 'a' });
    const snapshot = json(source.pause());
    let owner = source;
    if (kind === 'legacy') delete snapshot.pause_token;
    if (kind === 'resumed' || kind === 'paused-again') source.resume();
    if (kind === 'paused-again') source.pause();
    if (kind === 'consumed') {
      owner = startInteraction({ resume: snapshot });
      owner.pause();
    }
    const copy = startInteraction({ resume: snapshot });
    source.run(() => expect(currentInteraction()).toBe(owner));
    copy.end();
    owner.end();
    source.end();
  },
);

it('each colliding pause keeps its own slot and restore takes only that slot', () => {
  setup({ limits: { maxOpenInteractions: 2 } });
  const a = startInteraction({ interactionId: 'shared', userId: 'a' });
  const snapshot = json(a.pause());
  const b = startInteraction({ interactionId: 'shared', userId: 'b' });
  b.pause();
  const refused = startInteraction({ userId: 'third' });
  expect(refused.recordCall({ model: 'm', provider: 'openai' })).toBe(false);
  refused.end();
  const restored = startInteraction({ resume: snapshot });
  expect(restored.ended).toBe(false);
  a.run(() => expect(currentInteraction()).toBe(restored));
  b.run(() => expect(currentInteraction()).toBe(b));
  restored.end();
  a.end();
  b.end();
});

it('another-process JSON restore never takes a local pause with the same ID', () => {
  const raw = process.env.SDK_RESTORE_ROUTING_SNAPSHOT;
  if (raw) {
    setup({ limits: { maxOpenInteractions: 1 } });
    const local = startInteraction({ interactionId: 'shared', userId: 'b' });
    local.pause();
    const snapshot = JSON.parse(raw) as PausedInteraction;
    const refused = startInteraction({ resume: snapshot });
    expect(refused.recordCall({ model: 'm', provider: 'openai' })).toBe(false);
    refused.end();
    local.run(() => expect(currentInteraction()).toBe(local));
    local.end();
    const restored = startInteraction({ resume: snapshot });
    expect(restored.userId).toBe('a');
    expect(restored.ended).toBe(false);
    restored.end();
    return;
  }
  setup();
  const source = startInteraction({ interactionId: 'shared', userId: 'a' });
  const snapshot = source.pause();
  source.end();
  restoreInAnotherProcess(snapshot!);
});

it.each(
  orders.flatMap((order) =>
    (['simple', 'batch'] as const).map((processor) => ({ order, processor })),
  ),
)(
  'spans started before pause retain their exact owner through restore: $order, $processor',
  async ({ order, processor }) => {
    setup({ emitSpans: true, emitLlmCalls: true, captureContent: true });
    const clients = [checkedClient(), checkedClient()];
    const provider = new BasicTracerProvider({
      spanProcessors: [
        createSpanProcessor({
          processor,
          productEvents: true,
          analytics: clients[0],
          captureContent: true,
        }),
      ],
    });
    const spans: ReturnType<ReturnType<typeof provider.getTracer>['startSpan']>[] = [];
    const sources: Interaction[] = [];
    const snapshots: PausedInteraction[] = [];
    for (let n = 0; n < 2; n++) {
      const i = startInteraction({
        interactionId: 'shared',
        userId: `tenant-${n}`,
        conversationId: `conv-${n}`,
        analytics: clients[n],
      });
      sources[n] = i;
      spans[n] = i.run(() =>
        provider.getTracer('app').startSpan(`pending-${n}`, {
          attributes: {
            'gen_ai.operation.name': 'chat',
            'gen_ai.provider.name': 'openai',
            'gen_ai.request.model': 'm',
            'gen_ai.response.id': `pending-${n}`,
            'gen_ai.usage.input_tokens': 5,
            'gen_ai.usage.output_tokens': 2,
          },
        }),
      );
      snapshots[n] = json(i.pause());
    }
    const targets = [...sources];
    for (const n of order)
      targets[n] = startInteraction({ resume: snapshots[n], analytics: clients[n] });
    try {
      spans.forEach((s) => s.end());
      targets.forEach((i) => i.end());
      sources.forEach((i) => i.end());
      await provider.forceFlush();
      clients.forEach((client, n) => {
        const event = client.one('ai_llm_response_received');
        expect(event.userId).toBe(`tenant-${n}`);
        expect(event.properties.conversation_id).toBe(`conv-${n}`);
      });
      for (const e of clients[0]!.named('ai_otel_span'))
        expect(e.userId).toBe(`tenant-${String(e.properties.span_name).at(-1)}`);
    } finally {
      targets.forEach((i) => i.end());
      sources.forEach((i) => i.end());
      await provider.shutdown();
    }
  },
);

it.each([{ order: [0, 1] }, { order: [1, 0] }])(
  'both restored tenants retain capacity slots: $order',
  ({ order }) => {
    setup({ limits: { maxOpenInteractions: 2 } });
    const sources = ['a', 'b'].map((userId) => {
      const interaction = startInteraction({ interactionId: 'shared', userId });
      return { interaction, snapshot: JSON.parse(JSON.stringify(interaction.pause())) };
    });
    const restored = order.map((n) => startInteraction({ resume: sources[n]!.snapshot }));
    const third = startInteraction({ userId: 'third' });
    try {
      expect(restored.map((i) => i.recordCall({ provider: 'openai', model: 'm' }))).toEqual([
        true,
        true,
      ]);
      expect(third.recordCall({ provider: 'openai', model: 'm' })).toBe(false);
    } finally {
      third.end();
      restored.forEach((i) => i.end());
      sources.forEach(({ interaction }) => interaction.end());
    }
  },
);

it.each(['shutdown', 'ttl'])(
  'both restored tenants flush their final segments on %s',
  async (mode) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const a = setup({ limits: { interactionTtlMs: 1000, maxOpenInteractions: 2 } });
    const sources = ['a', 'b'].map((userId) => {
      const interaction = startInteraction({ interactionId: 'shared', userId });
      return { interaction, snapshot: JSON.parse(JSON.stringify(interaction.pause())) };
    });
    const restored = sources.map(({ snapshot }) => startInteraction({ resume: snapshot }));
    try {
      restored.forEach((i) => i.recordCall({ provider: 'openai', model: 'm', inputTokens: 5 }));
      if (mode === 'shutdown') await shutdown();
      else {
        vi.setSystemTime(Date.now() + 2000);
        startInteraction({ userId: 'sweep' }).end();
      }
      expect(
        a
          .named('ai_response_received')
          .filter((e) => e.properties.llm_call_count === 1)
          .map((e) => e.userId)
          .sort(),
      ).toEqual(['a', 'b']);
    } finally {
      restored.forEach((i) => i.end());
      sources.forEach(({ interaction }) => interaction.end());
      vi.useRealTimers();
    }
  },
);
