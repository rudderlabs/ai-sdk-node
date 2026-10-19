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
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import packageJson from '../../../package.json' with { type: 'json' };

// The Gemini replies come from spec/fixtures/cassettes/google-genai.json (recorded from the real API).
const cwd = fileURLToPath(new URL('..', import.meta.url));
let llm: MockLlmServer;
let dataPlane: MockDataPlane;
beforeAll(async () => {
  [llm, dataPlane] = await Promise.all([startMockLlmServer(), startMockDataPlane()]);
});
beforeEach(() => {
  llm.reset();
  dataPlane.events.length = 0;
});
afterAll(() => Promise.all([llm.close(), dataPlane.close()]));

it('reports the chat tool turn and the streamed answer as one priced answer', async () => {
  const run = runExample('src/index.ts', { cwd, env: mockEnv(llm, dataPlane) });
  expect(await run.exited, run.output()).toBe(0);
  const events = await dataPlane.waitFor((e) => e.length >= 2);
  assertEventsConform(events, packageJson.version);
  expect(llm.requests.map((r) => r.path)).toEqual([
    '/v1beta/models/gemini-3.5-flash-lite:generateContent',
    '/v1beta/models/gemini-3.5-flash-lite:streamGenerateContent',
  ]);
  expect(events.map((e) => e.event)).toEqual(['ai_user_prompt_created', 'ai_response_received']);
  for (const e of events) {
    expect(e.userId).toBe('user_42');
    expect((e.context!.wrapperLibrary as Record<string, unknown>).integration).toBe('google-genai');
  }
  const response = events[1]!.properties!;
  // Cassette: call 1 = 55 prompt, 16 candidates; call 2 = 99 prompt, 16 candidates. No thinking tokens.
  expect(response).toMatchObject({
    response_status: 'success',
    primary_provider: 'gcp.gemini',
    primary_model: 'gemini-3.5-flash-lite',
    finish_reason: 'stop',
    llm_call_count: 2,
    tool_call_count: 1,
    total_input_tokens: 154,
    total_output_tokens: 32,
    total_cached_input_tokens: 0,
    total_tokens: 186,
    usage_breakdown: [
      {
        provider: 'gcp.gemini',
        model: 'gemini-3.5-flash-lite',
        call_count: 2,
        input_tokens: 154,
        output_tokens: 32,
        total_tokens: 186,
        cached_input_tokens: 0,
      },
    ],
    response_text: 'The weather in Paris is sunny with a temperature of 20°C.',
  });
  // Gemini 3 models send a function call id, so the function response is tied to its call.
  expect(response).not.toHaveProperty('total_reasoning_tokens');
  expect(response.tool_breakdown).toEqual([
    { tool_name: 'get_weather', call_count: 1, error_count: 0 },
  ]);
  expect(response.time_to_first_token_ms).toEqual(expect.any(Number));
  expect(response.total_cost_usd).toBeCloseTo((154 * 0.3 + 32 * 2.5) / 1e6, 12);
});

it('reports a 429 RESOURCE_EXHAUSTED as rate_limit, exits 1 and still delivers the error event', async () => {
  const run = runExample('src/index.ts', {
    cwd,
    env: { ...mockEnv(llm, dataPlane), GEMINI_MODEL: 'mock-rate-limited' },
  });
  expect(await run.exited, run.output()).toBe(1);
  expect(run.output()).toContain('AI request failed');
  const events = await dataPlane.waitFor((e) => e.some((x) => x.event === 'ai_response_received'));
  assertEventsConform(events, packageJson.version);
  const response = events.find((e) => e.event === 'ai_response_received')!.properties!;
  expect(response).toMatchObject({
    response_status: 'error',
    error_type: 'rate_limit',
    primary_provider: 'gcp.gemini',
    llm_call_count: 1,
  });
});
