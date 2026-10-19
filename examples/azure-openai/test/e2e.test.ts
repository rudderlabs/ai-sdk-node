import { fileURLToPath } from 'node:url';
import {
  assertCassetteEvents,
  assertEventsConform,
  expectedCost,
  mockEnv,
  providerFacts,
  readCassette,
  replayCassette,
  runExample,
  startMockDataPlane,
  startMockLlmServer,
  type MockDataPlane,
  type MockLlmServer,
} from '@internal/testkit';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import packageJson from '../../../package.json' with { type: 'json' };
import { PRICE } from '../src/prices.ts';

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

const azureEnv = () => ({
  ...mockEnv(llm, dataPlane),
  AZURE_OPENAI_API_KEY: 'test-azure-key',
  AZURE_OPENAI_ENDPOINT: llm.url,
  // AzureOpenAI reads OPENAI_BASE_URL too, which excludes an endpoint.
  OPENAI_BASE_URL: undefined,
});

it('matches the node-azure-openai cassette: base model, streamed usage, cost', async () => {
  const cassette = readCassette('examples/node-azure-openai.json');
  replayCassette(llm, cassette);
  const run = runExample('src/index.ts', { cwd, env: azureEnv() });
  expect(await run.exited, run.output()).toBe(0);
  const events = await dataPlane.waitFor((e) => e.length >= 2);
  assertEventsConform(events, packageJson.version);
  expect(events.map((e) => e.event)).toEqual(['ai_user_prompt_created', 'ai_response_received']);
  // primary_model is the base model the deployment reported, not the deployment name.
  assertCassetteEvents(events, cassette, 'azure.ai.openai');
  expect(llm.pending()).toBe(0);
  expect(events[1]!.properties!.total_cost_usd).toBe(
    expectedCost(
      providerFacts(cassette).map((c) => c.usage),
      PRICE,
    ),
  );
  const request = llm.requests.at(-1)!;
  expect(request.path).toBe('/openai/deployments/support-chat/chat/completions');
  expect(request.body).toMatchObject({
    model: 'support-chat',
    stream: true,
    stream_options: { include_usage: true },
  });
});

it('reports a provider error (429 insufficient_quota), exits 1 and still delivers the error event', async () => {
  const run = runExample('src/index.ts', {
    cwd,
    env: { ...azureEnv(), AZURE_OPENAI_DEPLOYMENT: 'gpt-insufficient-quota' },
  });
  expect(await run.exited, run.output()).toBe(1);
  expect(run.output()).toContain('AI request failed');
  const events = await dataPlane.waitFor((e) => e.some((x) => x.event === 'ai_response_received'));
  assertEventsConform(events, packageJson.version);
  expect(events.find((e) => e.event === 'ai_response_received')!.properties).toMatchObject({
    response_status: 'error',
    error_type: 'rate_limit',
    primary_provider: 'azure.ai.openai',
  });
});
