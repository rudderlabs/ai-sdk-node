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
import { checkEvents } from './expected.ts';

const cwd = fileURLToPath(new URL('..', import.meta.url));
let llm: MockLlmServer;
let dataPlane: MockDataPlane;
beforeAll(async () => {
  [llm, dataPlane] = await Promise.all([startMockLlmServer(), startMockDataPlane()]);
});
afterAll(() => Promise.all([llm.close(), dataPlane.close()]));

it('reports the real Mastra tool loop as one conformant answer', async () => {
  dataPlane.events.length = 0;
  const run = runExample('src/index.ts', { cwd, env: mockEnv(llm, dataPlane) });
  expect(await run.exited, run.output()).toBe(0);
  const events = await dataPlane.waitFor((e) => e.some((x) => x.event === 'ai_response_received'));
  assertEventsConform(events, packageJson.version);
  expect(events.map((e) => e.event)).toEqual(['ai_user_prompt_created', 'ai_response_received']);
  expect(events[1]!.properties).toMatchObject({
    response_status: 'success',
    llm_call_count: 2,
    tool_call_count: 1,
    primary_provider: 'anthropic',
    primary_model: 'claude-haiku-4-5',
  });
  expect(events[1]!.properties!.total_cost_usd).toBeGreaterThan(0);
  expect(events[1]!.properties!.response_text).toEqual(expect.any(String));
  expect(events[0]!.properties!.prompt_text).toBe('Where is my order 1234?');
  expect(
    events.every(
      (e) =>
        e.userId === 'user_42' &&
        (e.context!.wrapperLibrary as Record<string, unknown>).integration === 'mastra',
    ),
  ).toBe(true);
  expect(run.output()).toContain('shipped');
});

it('replays the recorded Anthropic cassette with matching token and tool totals', async () => {
  dataPlane.events.length = 0;
  const cassette = readCassette('examples/node-mastra.json');
  replayCassette(llm, cassette);
  const run = runExample('src/index.ts', { cwd, env: mockEnv(llm, dataPlane) });
  expect(await run.exited, run.output()).toBe(0);
  const events = await dataPlane.waitFor((e) => e.some((x) => x.event === 'ai_response_received'));
  assertEventsConform(events, packageJson.version);
  checkEvents(events, cassette);
  expect(llm.pending()).toBe(0);
});
