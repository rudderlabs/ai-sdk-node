// SDK-7326: one app-map walk reaches at most MAX_NODES values, so a shared graph with a cycle stays fast.
import { expect, it } from 'vitest';
import { startInteraction, trackAction } from '../src/index.ts';
import { appValues, MAX_NODES } from '../src/core/normalize.ts';
import { setup } from './helpers.ts';

// Each level references the next twice and the deepest is cyclic: 2^30 places, 31 distinct objects.
function sharedCyclicGraph(depth = 30): Record<string, unknown> {
  const leaf: Record<string, unknown> = { x: 1 };
  leaf.self = leaf;
  let level: Record<string, unknown> = leaf;
  for (let n = 0; n < depth; n++) level = { a: level, b: level };
  return level;
}

/** Values the walk keeps, counted at each place. */
function places(value: unknown): number {
  if (value === null || typeof value !== 'object') return 0;
  return Object.values(value).reduce<number>((n, v) => n + 1 + places(v), 0);
}

it('stops a shared graph with a cycle at the bound, fast', () => {
  const graph = sharedCyclicGraph();
  const started = performance.now();
  const kept = appValues({ keep: 'x', graph });
  expect(performance.now() - started).toBeLessThan(5_000);
  expect(kept.keep).toBe('x');
  expect(places(kept)).toBeLessThanOrEqual(MAX_NODES);
});

it('sends the events for a shared cyclic graph in context and extra properties, fast', () => {
  const run = (context: Record<string, unknown>): string[] => {
    const analytics = setup({ emitLlmCalls: true });
    const interaction = startInteraction({ userId: 'u', conversationId: 'c', context });
    interaction.recordCall({ provider: 'openai', model: 'm', inputTokens: 1, outputTokens: 1 });
    interaction.end({ extraProperties: context });
    // Details over 32 KiB drop their action, as before; only the time matters for it.
    trackAction({ interactionId: 'i', userId: 'u', actionType: 'shared', actionDetails: context });
    return analytics.names().filter((name) => name !== 'ai_user_action');
  };
  const expected = run({ keep: 'x' });
  const started = performance.now();
  const names = run({ keep: 'x', graph: sharedCyclicGraph() });
  expect(performance.now() - started).toBeLessThan(5_000);
  expect(names).toEqual(expected);
});

it('counts a reused unchanged subtree at each place', () => {
  // 1,000 references to one 200-value object: 201,000 places, though the object is walked once.
  const shared = Object.fromEntries(Array.from({ length: 200 }, (_, n) => [`k${n}`, n]));
  const list = Array.from({ length: 1_000 }, () => shared);
  const kept = appValues({ list });
  expect(places(kept)).toBe(MAX_NODES);
});
