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

it('reports manually recorded calls and tools as one interaction', async () => {
  const run = runExample('src/index.ts', { cwd, env: mockEnv(llm, dataPlane) });
  expect(await run.exited, run.output()).toBe(0);
  expect(run.output()).toContain('shipped');
  const events = await dataPlane.waitFor((e) => e.some((x) => x.event === 'ai_response_received'));
  assertEventsConform(events, packageJson.version);
  expect(events.map((e) => e.event)).toEqual(['ai_user_prompt_created', 'ai_response_received']);
  const [prompt, response] = events.map((e) => e.properties!);
  expect(prompt).toMatchObject({ feature: 'manual_example', intent: 'order_status' });
  expect(response).toMatchObject({
    interaction_id: prompt!.interaction_id,
    response_status: 'success',
    llm_call_count: 2,
    tool_call_count: 1,
    outcome: 'answered',
    primary_provider: 'openai',
  });
  expect(response!.total_input_tokens).toBeGreaterThan(0);
  expect(response!.response_text).toContain('shipped');
  expect(
    events.map((e) => (e.context!.wrapperLibrary as Record<string, unknown>).integration),
  ).toEqual(['manual', 'manual']);
  expect(llm.requests.filter((r) => r.path === '/v1/chat/completions')).toHaveLength(2);
});

it('ends the interaction with the error status when the call fails', async () => {
  dataPlane.events.length = 0;
  const run = runExample('src/index.ts', {
    cwd,
    env: { ...mockEnv(llm, dataPlane), OPENAI_MODEL: 'gpt-rate-limit' },
  });
  expect(await run.exited, run.output()).toBe(1);
  expect(run.output()).toContain('AI request failed');
  const events = await dataPlane.waitFor((e) => e.some((x) => x.event === 'ai_response_received'));
  assertEventsConform(events, packageJson.version);
  const response = events.find((e) => e.event === 'ai_response_received')!.properties!;
  expect(response).toMatchObject({ response_status: 'error', error_type: 'rate_limit' });
});
