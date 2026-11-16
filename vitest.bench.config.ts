import { defineConfig } from 'vitest/config';

// Benchmarks: one process, run in file order, with --expose-gc for the retained-heap figure.
export default defineConfig({
  test: {
    include: ['bench/**/*.test.ts'],
    environment: 'node',
    pool: 'forks',
    execArgv: ['--expose-gc'],
    fileParallelism: false,
    sequence: { concurrent: false },
  },
});
