import { fileURLToPath } from 'node:url';
import {
  assertEventsConform,
  runExample,
  startMockDataPlane,
  type MockDataPlane,
} from '@internal/testkit';
import { afterAll, beforeAll, expect, it } from 'vitest';
import packageJson from '../../../package.json' with { type: 'json' };
import { checkEvents, ready } from './expected.ts';

const cwd = fileURLToPath(new URL('..', import.meta.url));
let dataPlane: MockDataPlane;
beforeAll(async () => {
  dataPlane = await startMockDataPlane();
});
afterAll(() => dataPlane.close());

it('tracks a 2.x server on 2025-06-18 and 2026-07-28 over stdio and stateless Streamable HTTP', async () => {
  const run = runExample('src/demo.ts', {
    cwd,
    env: {
      RUDDERSTACK_WRITE_KEY: 'test-write-key',
      RUDDERSTACK_DATA_PLANE_URL: dataPlane.url,
      MCP_LOCAL_USER_ID: undefined,
    },
  });
  expect(await run.exited, run.output()).toBe(0);
  const events = await dataPlane.waitFor(ready);
  assertEventsConform(events, packageJson.version);
  checkEvents(events);
});
