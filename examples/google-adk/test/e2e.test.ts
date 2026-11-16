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
let llm: MockLlmServer;
let dataPlane: MockDataPlane;
beforeAll(async () => {
  [llm, dataPlane] = await Promise.all([startMockLlmServer(), startMockDataPlane()]);
});
afterAll(() => Promise.all([llm.close(), dataPlane.close()]));

it('replays the recorded Gemini SSE tool loop as one priced ADK answer', async () => {
  const cassette = readCassette('examples/node-google-adk.json');
  replayCassette(llm, cassette);
  const run = runExample('src/index.ts', { cwd, env: mockEnv(llm, dataPlane) });
  expect(await run.exited, run.output()).toBe(0);
  const events = await dataPlane.waitFor((e) => e.some((x) => x.event === 'ai_response_received'));
  assertEventsConform(events, packageJson.version);
  assertCassetteEvents(events, cassette, 'gcp.gemini');
  expect(events.map((e) => e.event)).toEqual(['ai_user_prompt_created', 'ai_response_received']);
  expect(
    events.every(
      (e) => (e.context!.wrapperLibrary as Record<string, unknown>).integration === 'google-adk',
    ),
  ).toBe(true);
  const answer = events[1]!.properties!;
  expect(answer).toMatchObject({
    llm_call_count: 2,
    tool_call_count: 1,
    primary_model: 'gemini-3.5-flash-lite',
  });
  expect(answer.time_to_first_token_ms).toBeGreaterThanOrEqual(0);
  expect(answer.total_cost_usd).toBeGreaterThan(0);
  expect(llm.pending()).toBe(0);
});

it('reports model failure, exits 1 and flushes the error event', async () => {
  dataPlane.events.length = 0;
  llm.reset();
  llm.script('google.stream', {
    status: 400,
    json: { error: { code: 400, status: 'INVALID_ARGUMENT', message: 'Bad request' } },
  });
  const run = runExample('src/index.ts', { cwd, env: mockEnv(llm, dataPlane) });
  expect(await run.exited, run.output()).toBe(1);
  const events = await dataPlane.waitFor((e) => e.some((x) => x.event === 'ai_response_received'));
  assertEventsConform(events, packageJson.version);
  expect(events.find((e) => e.event === 'ai_response_received')!.properties).toMatchObject({
    response_status: 'error',
    error_type: 'invalid_request',
    llm_call_count: 1,
  });
});

it('replays an AgentTool child run inside the one support answer', async () => {
  dataPlane.events.length = 0;
  llm.reset();
  const cassette = readCassette('examples/node-google-adk-agent-tool.json');
  replayCassette(llm, cassette);
  const run = runExample('src/index.ts', {
    cwd,
    args: ['agent-tool'],
    env: mockEnv(llm, dataPlane),
  });
  expect(await run.exited, run.output()).toBe(0);
  const events = await dataPlane.waitFor((e) => e.some((x) => x.event === 'ai_response_received'));
  assertEventsConform(events, packageJson.version);
  assertCassetteEvents(events, cassette, 'gcp.gemini');
  expect(events.map((e) => e.event)).toEqual(['ai_user_prompt_created', 'ai_response_received']);
  const answer = events[1]!.properties!;
  expect(answer).toMatchObject({ llm_call_count: 4, tool_call_count: 2 });
  expect(answer.usage_breakdown).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ agent_name: 'support', call_count: 2 }),
      expect.objectContaining({ agent_name: 'orders', call_count: 2 }),
    ]),
  );
  expect(answer.tool_breakdown).toEqual([
    expect.objectContaining({
      tool_name: 'lookup_order',
      agent_name: 'orders',
      parent_tool: 'orders',
    }),
    expect.objectContaining({ tool_name: 'orders', agent_name: 'support' }),
  ]);
  expect(llm.pending()).toBe(0);
});
