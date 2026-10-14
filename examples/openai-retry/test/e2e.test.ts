import { fileURLToPath } from 'node:url';
import {
  assertCassetteEvents,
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

const cwd = fileURLToPath(new URL('..', import.meta.url));
const cassette = readCassette('examples/node-openai-retry.json');
const prompt = 'How long does standard shipping usually take?';
const answer = 'Standard shipping usually takes 3 to 5 business days.';
let llm: MockLlmServer;
let dataPlane: MockDataPlane;

beforeAll(async () => {
  [llm, dataPlane] = await Promise.all([startMockLlmServer(), startMockDataPlane()]);
});
afterAll(() => Promise.all([llm.close(), dataPlane.close()]));

it('retries one 429 in the real SDK but records and prices one successful call', async () => {
  replayCassette(llm, cassette);
  const run = runExample('src/index.ts', { cwd, env: mockEnv(llm, dataPlane) });
  expect(await run.exited, run.output()).toBe(0);
  const events = await dataPlane.waitFor((rows) =>
    rows.some((event) => event.event === 'ai_response_received'),
  );
  assertEventsConform(events, packageJson.version);
  expect(events.map((event) => event.event)).toEqual([
    'ai_user_prompt_created',
    'ai_response_received',
  ]);
  expect(events[1]!.properties).toMatchObject({
    feature: 'openai_retry_example',
    outcome: 'answered',
    response_text: answer,
    llm_call_count: 1,
    tool_call_count: 0,
  });
  assertCassetteEvents(events, cassette, 'openai');
  expect(events[0]!.properties?.prompt_text).toBe(prompt);
  expect(events[1]!.properties?.response_text).toBe(answer);
  const attempts = llm.requests.filter((request) => request.path === '/v1/chat/completions');
  expect(attempts).toHaveLength(2);
  expect(attempts.map((request) => request.body?.model)).toEqual(['gpt-4.1-mini', 'gpt-4.1-mini']);
  expect(llm.pending()).toBe(0);
});
