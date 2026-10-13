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

it('runs a tool workflow and checks the emitted fields against provider responses', async () => {
  const run = runExample('src/index.ts', { cwd, env: mockEnv(llm, dataPlane) });
  expect(await run.exited, run.output()).toBe(0);
  const events = await dataPlane.waitFor((received) => received.length >= 2);
  assertEventsConform(events, packageJson.version);
  expect(events.map((event) => event.event)).toEqual([
    'ai_user_prompt_created',
    'ai_response_received',
  ]);
  const requests = llm.requests.filter((request) => request.path === '/v1/responses');
  expect(requests).toHaveLength(2);
  const response = events[1]!.properties!;
  expect(response).toMatchObject({
    response_status: 'success',
    primary_provider: 'openai',
    primary_model: 'gpt-4.1-mini-2026-01-01',
    llm_call_count: requests.length,
    tool_call_count: 1,
    finish_reason: 'stop',
    response_text: expect.stringContaining('shipped'),
  });
  expect(Number(response.total_input_tokens)).toBeGreaterThan(0);
  expect(Number(response.total_output_tokens)).toBeGreaterThan(0);
  expect(response.usage_breakdown).toEqual([
    expect.objectContaining({ agent_name: 'support_agent', call_count: requests.length }),
  ]);
  expect(response.tool_breakdown).toEqual([
    expect.objectContaining({ tool_name: 'lookup_order', call_count: 1, error_count: 0 }),
  ]);
  for (const event of events) {
    expect(event.userId).toBe('user_42');
    expect(event.anonymousId).toBe('3f2b8c1e-7a4d-4e9b-b6c5-0d1e2f3a4b5c');
    expect((event.context!.wrapperLibrary as Record<string, unknown>).integration).toBe(
      'openai-agents',
    );
  }
});

it('reports a provider 429, exits 1, and still delivers the error event', async () => {
  dataPlane.events.length = 0;
  const run = runExample('src/index.ts', {
    cwd,
    env: { ...mockEnv(llm, dataPlane), OPENAI_MODEL: 'gpt-insufficient-quota' },
  });
  expect(await run.exited, run.output()).toBe(1);
  const events = await dataPlane.waitFor((received) =>
    received.some((event) => event.event === 'ai_response_received'),
  );
  assertEventsConform(events, packageJson.version);
  expect(events.find((event) => event.event === 'ai_response_received')!.properties).toMatchObject({
    response_status: 'error',
    error_type: 'rate_limit',
    llm_call_count: 0,
  });
});
