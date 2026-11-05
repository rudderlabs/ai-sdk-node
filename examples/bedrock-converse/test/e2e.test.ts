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

const cwd = fileURLToPath(new URL('..', import.meta.url));
const MODEL = 'us.anthropic.claude-sonnet-4-5-20250929-v1:0';
let llm: MockLlmServer;
let dataPlane: MockDataPlane;
beforeAll(async () => {
  [llm, dataPlane] = await Promise.all([startMockLlmServer(), startMockDataPlane()]);
});
afterAll(() => Promise.all([llm.close(), dataPlane.close()]));
beforeEach(() => {
  llm.reset();
  dataPlane.events.length = 0;
});

/** The real BedrockRuntimeClient against the mock's cassette replay, never a real AWS account. */
function env(extra: Record<string, string> = {}): Record<string, string | undefined> {
  const inherited = Object.keys(process.env).filter((k) => k.startsWith('AWS_'));
  return {
    ...Object.fromEntries(inherited.map((k) => [k, undefined])),
    ...mockEnv(llm, dataPlane),
    AWS_ENDPOINT_URL_BEDROCK_RUNTIME: llm.bedrockUrl,
    AWS_ACCESS_KEY_ID: 'test-access-key-id',
    AWS_SECRET_ACCESS_KEY: 'test-secret-access-key',
    AWS_REGION: 'us-east-1',
    AWS_MAX_ATTEMPTS: '1',
    BEDROCK_MODEL_ID: MODEL,
    ...extra,
  };
}

it('replays tool use then a streamed answer and emits the cassette numbers', async () => {
  const run = runExample('src/index.ts', { cwd, env: env() });
  expect(await run.exited, run.output()).toBe(0);
  expect(run.output()).toContain('It is 18°C and cloudy in Paris.');
  const model = encodeURIComponent(MODEL);
  expect(llm.requests.map((r) => r.path)).toEqual([
    `/model/${model}/converse`,
    `/model/${model}/converse-stream`,
  ]);
  const events = await dataPlane.waitFor((e) => e.length >= 2);
  assertEventsConform(events, packageJson.version);
  expect(events.map((e) => e.event)).toEqual(['ai_user_prompt_created', 'ai_response_received']);
  for (const e of events) {
    expect(e.userId).toBe('user_42');
    expect((e.context!.wrapperLibrary as Record<string, unknown>).integration).toBe('bedrock');
  }
  const response = events[1]!.properties!;
  // call 1: 412 + 0 + 1024 in, 54 out; call 2: 96 + 1024 + 0 in, 18 out (cassette usage).
  expect(response).toMatchObject({
    response_status: 'success',
    llm_call_count: 2,
    tool_call_count: 1,
    tool_breakdown: [{ tool_name: 'get_weather', call_count: 1, error_count: 0 }],
    primary_provider: 'aws.bedrock',
    primary_model: 'claude-sonnet-4-5',
    finish_reason: 'stop',
    total_input_tokens: 2556,
    total_output_tokens: 72,
    total_cached_input_tokens: 1024,
    total_tokens: 2628,
  });
  // (412*3 + 1024*3.75 + 54*15)/1e6 + (96*3 + 1024*0.3 + 18*15)/1e6
  expect(response.total_cost_usd).toBeCloseTo(0.0067512, 10);
});

it('reports a ThrottlingException, exits 1 and still delivers the error event', async () => {
  const run = runExample('src/index.ts', {
    cwd,
    env: env({ BEDROCK_MODEL_ID: 'us.anthropic.rate-limit-v1:0' }),
  });
  expect(await run.exited, run.output()).toBe(1);
  expect(run.output()).toContain('AI request failed');
  const events = await dataPlane.waitFor((e) => e.some((x) => x.event === 'ai_response_received'));
  assertEventsConform(events, packageJson.version);
  const response = events.find((e) => e.event === 'ai_response_received')!.properties!;
  expect(response).toMatchObject({
    response_status: 'error',
    error_type: 'rate_limit',
    primary_provider: 'aws.bedrock',
  });
  expect(llm.requests).toHaveLength(1);
});
