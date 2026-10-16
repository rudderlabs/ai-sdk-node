import { fileURLToPath } from 'node:url';
import {
  assertEventsConform,
  runExample,
  startMockDataPlane,
  startMockLlmServer,
  type MockDataPlane,
  type MockLlmServer,
} from '@internal/testkit';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import packageJson from '../../../package.json' with { type: 'json' };

const cwd = fileURLToPath(new URL('..', import.meta.url));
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

// The mock serves Mistral's OpenAI-compatible chat route.
const env = (model?: string) => ({
  MISTRAL_API_KEY: 'test-mistral-key',
  MISTRAL_BASE_URL: llm.url,
  ...(model && { MISTRAL_MODEL: model }),
  RUDDERSTACK_WRITE_KEY: 'test-write-key',
  RUDDERSTACK_DATA_PLANE_URL: dataPlane.url,
});

it('reports the fetched call with its tokens and the registered price', async () => {
  llm.script('openai.chat', {
    json: {
      id: 'cmpl-mistral-1',
      object: 'chat.completion',
      created: 1760000000,
      model: 'mistral-small-latest',
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: 'Standard shipping takes 3-5 business days.' },
          finish_reason: 'stop',
        },
      ],
      usage: { prompt_tokens: 1200, completion_tokens: 300, total_tokens: 1500 },
    },
  });
  const run = runExample('src/index.ts', { cwd, env: env() });
  expect(await run.exited, run.output()).toBe(0);
  const events = await dataPlane.waitFor((e) => e.some((x) => x.event === 'ai_response_received'));
  assertEventsConform(events, packageJson.version);
  expect(events.map((e) => e.event)).toEqual(['ai_user_prompt_created', 'ai_response_received']);
  const response = events[1]!.properties!;
  expect(response).toMatchObject({
    response_status: 'success',
    llm_call_count: 1,
    primary_provider: 'mistral_ai',
    primary_model: 'mistral-small-latest',
    total_input_tokens: 1200,
    total_output_tokens: 300,
    response_text: 'Standard shipping takes 3-5 business days.',
  });
  // 1200 * $0.1/M + 300 * $0.3/M
  expect(response.total_cost_usd).toBeCloseTo(0.00021, 10);
  expect(events[1]!.context!.wrapperLibrary).toMatchObject({ integration: 'manual' });
  const request = llm.requests.find((r) => r.path === '/v1/chat/completions')!;
  expect(request.headers.authorization).toBe('Bearer test-mistral-key');
});

it('records a 429 as a failed, unpriced call and exits 1', async () => {
  const run = runExample('src/index.ts', { cwd, env: env('rate-limit') });
  expect(await run.exited, run.output()).toBe(1);
  expect(run.output()).toContain('AI request failed');
  const events = await dataPlane.waitFor((e) => e.some((x) => x.event === 'ai_response_received'));
  assertEventsConform(events, packageJson.version);
  const response = events.find((e) => e.event === 'ai_response_received')!.properties!;
  expect(response).toMatchObject({ response_status: 'error', error_type: 'rate_limit' });
  expect(response.total_cost_usd ?? 0).toBe(0);
});
