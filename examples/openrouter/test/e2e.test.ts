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

it('uses OpenRouter usage.cost and records requested versus served models', async () => {
  llm.script('openai.chat', {
    json: {
      id: 'openrouter-example-1',
      model: 'openai/gpt-4o-mini',
      choices: [
        { index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'Hi!' } },
      ],
      usage: { prompt_tokens: 10, completion_tokens: 2, cost: 0.00042 },
    },
  });
  const env = mockEnv(llm, dataPlane);
  const run = runExample('src/index.ts', {
    cwd,
    env: {
      ...env,
      OPENROUTER_API_KEY: 'test-openrouter-key',
      OPENROUTER_BASE_URL: llm.openaiBaseUrl,
      OPENROUTER_MODEL: 'openai/auto',
    },
  });
  expect(await run.exited, run.output()).toBe(0);
  const events = await dataPlane.waitFor((items) =>
    items.some((event) => event.event === 'ai_response_received'),
  );
  assertEventsConform(events, packageJson.version);
  expect(events.find((event) => event.event === 'ai_response_received')?.properties).toMatchObject({
    llm_call_count: 1,
    primary_provider: 'openai',
    primary_model: 'openai/gpt-4o-mini',
    requested_model: 'openai/auto',
    total_cost_usd: 0.00042,
  });
});
