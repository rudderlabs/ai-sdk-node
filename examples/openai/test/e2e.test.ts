import { fileURLToPath } from 'node:url';
import {
  assertEventsConform,
  mockEnv,
  runExample,
  startMockDataPlane,
  startMockLlmServer,
  type MockDataPlane,
  type MockLlmServer,
} from '@internal/testkit';
import { afterAll, beforeAll, expect, it } from 'vitest';
import packageJson from '../../../package.json' with { type: 'json' };

const cwd = fileURLToPath(new URL('..', import.meta.url));
let llm: MockLlmServer;
let dataPlane: MockDataPlane;
beforeAll(async () => {
  [llm, dataPlane] = await Promise.all([startMockLlmServer(), startMockDataPlane()]);
});
afterAll(() => Promise.all([llm.close(), dataPlane.close()]));

it('emits a conformant prompt, response and feedback event', async () => {
  const run = runExample('src/index.ts', { cwd, env: mockEnv(llm, dataPlane) });
  expect(await run.exited, run.output()).toBe(0);
  const events = await dataPlane.waitFor((e) => e.length >= 3);
  assertEventsConform(events, packageJson.version);
  expect(events.map((e) => e.event)).toEqual([
    'ai_user_prompt_created',
    'ai_response_received',
    'ai_user_action',
  ]);
  const response = events[1]!.properties!;
  expect(response).toMatchObject({
    response_status: 'success',
    llm_call_count: 1,
    outcome: 'answered',
  });
  expect(events[2]!.properties!.interaction_id).toBe(response.interaction_id);
  expect(
    events.map((e) => (e.context!.wrapperLibrary as Record<string, unknown>).integration),
  ).toEqual(['openai', 'openai', 'manual']);
  expect(dataPlane.writeKeys.has('test-write-key')).toBe(true);
  expect(llm.requests.some((r) => r.path === '/v1/chat/completions')).toBe(true);
});
