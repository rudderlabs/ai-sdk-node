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

// The Gemini replies come from spec/fixtures/cassettes/google-genai.json (synthetic until recorded).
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
    '/v1beta/models/gemini-2.5-flash:generateContent',
    '/v1beta/models/gemini-2.5-flash:streamGenerateContent',
  ]);
  expect(events.map((e) => e.event)).toEqual(['ai_user_prompt_created', 'ai_response_received']);
  for (const e of events) {
    expect(e.userId).toBe('user_42');
    expect((e.context!.wrapperLibrary as Record<string, unknown>).integration).toBe('google-genai');
  }
  const response = events[1]!.properties!;
  // Cassette: call 1 = 62 prompt, 15 candidates + 48 thoughts; call 2 = 105 prompt, 12 candidates.
  expect(response).toMatchObject({
    response_status: 'success',
    primary_provider: 'google',
    primary_model: 'gemini-2.5-flash',
    finish_reason: 'stop',
    llm_call_count: 2,
    tool_call_count: 1,
    total_input_tokens: 167,
    total_output_tokens: 75,
    total_reasoning_tokens: 48,
    total_cached_input_tokens: 0,
    total_tokens: 242,
    usage_breakdown: [
      {
        provider: 'google',
        model: 'gemini-2.5-flash',
        call_count: 2,
        input_tokens: 167,
        output_tokens: 75,
        reasoning_tokens: 48,
        total_tokens: 242,
        cached_input_tokens: 0,
      },
    ],
    response_text: 'It is sunny and 20 degrees in Paris right now.',
  });
  // The Gemini API sends no function call id, so the function response can't be tied to its call:
  // the outcome (error_count) stays unknown.
  expect(response.tool_breakdown).toEqual([{ tool_name: 'get_weather', call_count: 1 }]);
  expect(response.time_to_first_token_ms).toEqual(expect.any(Number));
  expect(response.total_cost_usd).toBeCloseTo((167 * 0.3 + 75 * 2.5) / 1e6, 12);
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
    primary_provider: 'google',
    llm_call_count: 1,
  });
});
