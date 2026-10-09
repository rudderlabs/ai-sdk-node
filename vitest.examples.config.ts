import { defineConfig } from 'vitest/config';

// End-to-end tests: every example runs as a real process against the local mock
// LLM server and mock data plane. Requires `npm run build` first.
export default defineConfig({
  test: {
    include: ['examples/*/test/**/*.test.ts'],
    environment: 'node',
    testTimeout: 120_000,
    hookTimeout: 60_000,
  },
});
