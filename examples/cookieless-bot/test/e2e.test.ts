import { fileURLToPath } from 'node:url';
import {
  assertEventsConform,
  mockEnv,
  readCassette,
  replayCassette,
  runExample,
  startMockDataPlane,
  startMockLlmServer,
  type MockDataPlane,
  type MockLlmServer,
} from '@internal/testkit';
import { afterAll, beforeAll, expect, it } from 'vitest';
import packageJson from '../../../package.json' with { type: 'json' };
import { checkEvents, ready } from './expected.ts';

const cwd = fileURLToPath(new URL('..', import.meta.url));
let llm: MockLlmServer;
let dataPlane: MockDataPlane;
beforeAll(async () => {
  [llm, dataPlane] = await Promise.all([startMockLlmServer(), startMockDataPlane()]);
});
afterAll(() => Promise.all([llm.close(), dataPlane.close()]));

it('keeps the Slack user and the per-workspace cron identity apart from ai_system', async () => {
  const cassette = readCassette('examples/node-cookieless-bot.json');
  replayCassette(llm, cassette);
  const run = runExample('src/index.ts', { cwd, env: mockEnv(llm, dataPlane) });
  expect(await run.exited, run.output()).toBe(0);
  expect(llm.pending()).toBe(0);
  const events = await dataPlane.waitFor(ready);
  assertEventsConform(events, packageJson.version);
  expect(events.map((e) => e.event)).toEqual([
    'ai_user_prompt_created',
    'ai_response_received',
    'ai_response_received',
  ]);
  checkEvents(events, cassette);
});
