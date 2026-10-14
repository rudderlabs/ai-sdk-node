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
import { agentCalls, checkEvents, ready } from './expected.ts';

const cwd = fileURLToPath(new URL('..', import.meta.url));
let llm: MockLlmServer;
let dataPlane: MockDataPlane;
beforeAll(async () => {
  [llm, dataPlane] = await Promise.all([startMockLlmServer(), startMockDataPlane()]);
});
afterAll(() => Promise.all([llm.close(), dataPlane.close()]));

it('matches the mixed Claude and Gemini run recorded in the node-deep-agents cassette', async () => {
  const cassette = readCassette('examples/node-deep-agents.json');
  // The recording covers every agent on both providers.
  expect(new Set(agentCalls(cassette).map((c) => `${c.agent}:${c.provider}`))).toEqual(
    new Set(['support:anthropic', 'billing:anthropic', 'researcher:gcp.gemini']),
  );
  replayCassette(llm, cassette);
  const run = runExample('src/index.ts', { cwd, env: mockEnv(llm, dataPlane) });
  expect(await run.exited, run.output()).toBe(0);
  expect(llm.pending()).toBe(0);
  const events = await dataPlane.waitFor(ready);
  assertEventsConform(events, packageJson.version);
  expect(events.map((e) => e.event)).toEqual(['ai_user_prompt_created', 'ai_response_received']);
  checkEvents(events, cassette);
});
