import { performance } from 'node:perf_hooks';
import { expect, it } from 'vitest';
import { startInteraction } from '../src/index.ts';
import { interactionOwners } from '../src/core/state.ts';
import { setup } from './helpers.ts';

it('admits 5,000 live interactions within 500 ms', () => {
  setup({ limits: { maxOpenInteractions: 10_000, interactionTtlMs: 60_000 } });
  const runs = [];
  const started = performance.now();
  for (let n = 0; n < 5_000; n++) runs.push(startInteraction({ userId: 'u', emitPrompt: false }));
  const elapsed = performance.now() - started;
  console.log(`Admission: 5,000 starts in ${elapsed.toFixed(2)} ms`);
  try {
    expect(interactionOwners.size).toBe(5_000);
    expect(elapsed).toBeLessThan(500);
  } finally {
    for (const run of runs) run.end();
  }
});
