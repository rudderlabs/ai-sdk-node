import { defineConfig } from 'vitest/config';

// The load test: one process with --expose-gc, so heap is compared after a full GC.
export default defineConfig({
  test: {
    include: ['load/**/*.test.ts'],
    environment: 'node',
    pool: 'forks',
    execArgv: ['--expose-gc'],
    testTimeout: 1_800_000,
  },
});
