import { fileURLToPath } from 'node:url';
import {
  assertAiEvents,
  assertCassetteEvents,
  assertEventsConform,
  EXAMPLE_IDENTITY,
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
const cassette = readCassette('examples/node-openai-responses.json');
const prompt = 'Look up order 12345 and summarize its shipping status.';
const answer = 'Order 12345 has shipped and is expected Friday.';
const cost = ((30 - 4) * 1.1 + 4 * 0.275 + 23 * 4.4) / 1_000_000;
let llm: MockLlmServer;
let dataPlane: MockDataPlane;

beforeAll(async () => {
  [llm, dataPlane] = await Promise.all([startMockLlmServer(), startMockDataPlane()]);
});
afterAll(() => Promise.all([llm.close(), dataPlane.close()]));

it('covers streamed tools, previous_response_id, reasoning usage and incomplete status', async () => {
  replayCassette(llm, cassette);
  const run = runExample('src/index.ts', { cwd, env: mockEnv(llm, dataPlane) });
  expect(await run.exited, run.output()).toBe(0);
  const events = await dataPlane.waitFor((rows) =>
    rows.some((event) => event.event === 'ai_response_received'),
  );
  assertEventsConform(events, packageJson.version);
  assertCassetteEvents(events, cassette, 'openai');

  expect(events).toHaveLength(2);
  const response = events[1]!.properties!;
  expect(response).toMatchObject({
    feature: 'openai_responses_example',
    response_status: 'success',
    outcome: 'answered',
    primary_provider: 'openai',
    primary_model: 'o4-mini-2025-04-16',
    finish_reason: 'length',
    response_text: answer,
    total_input_tokens: 30,
    total_output_tokens: 23,
    total_cached_input_tokens: 4,
    total_reasoning_tokens: 12,
    total_cost_usd: cost,
    llm_call_count: 2,
    tool_call_count: 1,
    tool_breakdown: [expect.objectContaining({ tool_name: 'lookup_order', call_count: 1 })],
  });
  assertAiEvents(events, {
    identity: EXAMPLE_IDENTITY,
    status: 'success',
    provider: 'openai',
    model: 'o4-mini-2025-04-16',
    finish_reason: 'length',
    llm_call_count: 2,
    usage: { input: 30, output: 23, cached: 4, cache_write: 0, reasoning: 12 },
    cost_usd: cost,
    tools: { lookup_order: 1 },
    prompt,
    response: answer,
  });

  const requests = llm.requests.filter((request) => request.path === '/v1/responses').slice(-2);
  expect(requests).toHaveLength(2);
  expect(requests[0]!.body).toMatchObject({
    model: 'o4-mini',
    stream: true,
    reasoning: { effort: 'medium' },
    tools: [expect.objectContaining({ type: 'function', name: 'lookup_order' })],
  });
  expect(requests[1]!.body).toMatchObject({
    model: 'o4-mini',
    previous_response_id: 'resp_tool_example',
    max_output_tokens: 16,
    input: [
      expect.objectContaining({
        type: 'function_call_output',
        call_id: 'call_order_example',
      }),
    ],
  });
  expect(llm.pending()).toBe(0);
});
