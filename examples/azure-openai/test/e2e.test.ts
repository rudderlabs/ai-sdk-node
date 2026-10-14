import { fileURLToPath } from 'node:url';
import {
  assertAiEvents,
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
const cassette = readCassette('examples/node-azure-openai.json');
const deployment = 'support-production';
const prompt = 'How long does standard shipping usually take?';
const answer = 'Standard shipping usually takes 3 to 5 business days.';
const cost = ((29 - 4) * 0.15 + 4 * 0.075 + 11 * 0.6) / 1_000_000;
let llm: MockLlmServer;
let dataPlane: MockDataPlane;

beforeAll(async () => {
  [llm, dataPlane] = await Promise.all([startMockLlmServer(), startMockDataPlane()]);
});
afterAll(() => Promise.all([llm.close(), dataPlane.close()]));

it('uses the real AzureOpenAI SDK against cassette replay and checks every event field', async () => {
  replayCassette(llm, cassette);
  const run = runExample('src/index.ts', {
    cwd,
    env: {
      ...mockEnv(llm, dataPlane),
      AZURE_OPENAI_API_KEY: 'test-azure-key',
      AZURE_OPENAI_BASE_URL: `${llm.url}/openai`,
      AZURE_OPENAI_DEPLOYMENT: deployment,
      AZURE_OPENAI_MODEL: 'gpt-4o-mini',
      OPENAI_API_VERSION: '2024-10-21',
    },
  });
  expect(await run.exited, run.output()).toBe(0);
  const events = await dataPlane.waitFor((received) =>
    received.some((event) => event.event === 'ai_response_received'),
  );
  assertEventsConform(events, packageJson.version);
  expect(events).toHaveLength(2);
  expect(events.map((event) => event.event)).toEqual([
    'ai_user_prompt_created',
    'ai_response_received',
  ]);

  const promptEvent = events[0]!;
  const responseEvent = events[1]!;
  expect(promptEvent.userId).toBe(EXAMPLE_IDENTITY.user_id);
  expect(promptEvent.anonymousId).toBe(EXAMPLE_IDENTITY.anonymous_id);
  expect(responseEvent.userId).toBe(EXAMPLE_IDENTITY.user_id);
  expect(responseEvent.anonymousId).toBe(EXAMPLE_IDENTITY.anonymous_id);
  expect(promptEvent.properties).toEqual({
    interaction_id: expect.any(String),
    conversation_id: expect.any(String),
    feature: 'azure_openai_example',
    prompt_text: prompt,
  });
  expect(responseEvent.properties).toMatchObject({
    interaction_id: promptEvent.properties!.interaction_id,
    conversation_id: promptEvent.properties!.conversation_id,
    feature: 'azure_openai_example',
    response_status: 'success',
    outcome: 'answered',
    primary_provider: 'azure.ai.openai',
    primary_model: deployment,
    finish_reason: 'stop',
    response_text: answer,
    total_input_tokens: 29,
    total_output_tokens: 11,
    total_tokens: 40,
    total_cached_input_tokens: 4,
    total_cost_usd: expect.closeTo(cost, 12),
    llm_call_count: 1,
    tool_call_count: 0,
    latency_ms: expect.any(Number),
    time_to_first_token_ms: expect.any(Number),
    usage_breakdown: [
      expect.objectContaining({
        provider: 'azure.ai.openai',
        model: deployment,
        call_count: 1,
        input_tokens: 29,
        output_tokens: 11,
        total_tokens: 40,
        cached_input_tokens: 4,
        cost_usd: expect.closeTo(cost, 12),
      }),
    ],
  });
  expect(responseEvent.properties!.latency_ms).toBeGreaterThanOrEqual(0);
  expect(responseEvent.properties!.time_to_first_token_ms).toBeGreaterThanOrEqual(0);

  assertAiEvents(events, {
    identity: EXAMPLE_IDENTITY,
    status: 'success',
    provider: 'azure.ai.openai',
    model: deployment,
    finish_reason: 'stop',
    llm_call_count: 1,
    usage: { input: 29, output: 11, cached: 4, cache_write: 0, reasoning: 0 },
    cost_usd: cost,
    tools: {},
    prompt,
    response: answer,
  });

  expect(
    events.every(
      (event) =>
        (event.context!.wrapperLibrary as Record<string, unknown>).integration === 'openai',
    ),
  ).toBe(true);

  const request = llm.requests.find((received) => received.path.includes('/chat/completions'))!;
  expect(request.path).toBe(`/openai/deployments/${deployment}/chat/completions`);
  expect(request.headers['api-key']).toBe('test-azure-key');
  expect(request.body).toMatchObject({
    model: deployment,
    stream: true,
    stream_options: { include_usage: true },
  });
  expect(llm.pending()).toBe(0);
});
