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

it('records the final observable LiteLLM fallback response and cost once', async () => {
  llm.script('openai.chat', {
    headers: { 'x-litellm-response-cost': '0.00123' },
    json: {
      id: 'litellm-final-1',
      model: 'ollama/llama3.2',
      choices: [
        { index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'Hi!' } },
      ],
      usage: { prompt_tokens: 10, completion_tokens: 2 },
    },
  });
  const env = mockEnv(llm, dataPlane);
  const run = runExample('src/index.ts', {
    cwd,
    env: {
      ...env,
      LITELLM_BASE_URL: llm.openaiBaseUrl,
      LITELLM_API_KEY: 'test-litellm-key',
      LITELLM_MODEL: 'fallback-chain',
    },
  });
  expect(await run.exited, run.output()).toBe(0);
  expect(llm.requests.filter((request) => request.path.endsWith('/chat/completions'))).toHaveLength(
    1,
  );
  const events = await dataPlane.waitFor((items) =>
    items.some((event) => event.event === 'ai_response_received'),
  );
  assertEventsConform(events, packageJson.version);
  expect(events.filter((event) => event.event === 'ai_response_received')).toHaveLength(1);
  expect(events.find((event) => event.event === 'ai_response_received')?.properties).toMatchObject({
    llm_call_count: 1,
    primary_provider: 'ollama',
    primary_model: 'ollama/llama3.2',
    requested_model: 'fallback-chain',
    total_cost_usd: 0.00123,
  });
});
