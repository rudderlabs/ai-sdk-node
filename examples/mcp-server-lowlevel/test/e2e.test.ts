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

it('tracks a low-level Server over stdio and Streamable HTTP: tools, a protocol error, a resource, a prompt', async () => {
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
