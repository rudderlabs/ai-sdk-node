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

const cloudEnv = (): Record<string, string> => ({
  ...mockEnv(llm, dataPlane),
  ANTHROPIC_BEDROCK_BASE_URL: llm.url,
  AWS_ACCESS_KEY_ID: 'test-aws-access-key',
  AWS_SECRET_ACCESS_KEY: 'test-aws-secret-key',
  AWS_REGION: 'us-east-1',
  ANTHROPIC_VERTEX_BASE_URL: `${llm.url}/v1`,
  GOOGLE_CLOUD_PROJECT: 'example-project',
  GOOGLE_CLOUD_REGION: 'us-east5',
});

it('emits conformant, priced advanced-thinking and one-hour-cache events', async () => {
  dataPlane.events.length = 0;
  const cassette = readCassette('examples/node-anthropic-advanced.json');
  replayCassette(llm, cassette);
  const run = runExample('src/index.ts', {
    cwd,
    args: ['advanced'],
    env: mockEnv(llm, dataPlane),
  });
  expect(await run.exited, run.output()).toBe(0);
  const events = await dataPlane.waitFor((rows) =>
    rows.some((row) => row.event === 'ai_response_received'),
  );
  assertEventsConform(events, packageJson.version);
  assertCassetteEvents(events, cassette, 'anthropic');

  const responses = events.filter((event) => event.event === 'ai_response_received');
  expect(responses).toHaveLength(1);
  expect(responses[0]!.properties).toMatchObject({
    response_status: 'success',
    llm_call_count: 2,
    primary_provider: 'anthropic',
    primary_model: 'claude-sonnet-4-5-20250929',
    total_input_tokens: 2436,
    total_output_tokens: 126,
    total_reasoning_tokens: 70,
    total_cache_write_tokens: 1200,
    total_cached_input_tokens: 1200,
  });
  expect(responses[0]!.properties!.total_cost_usd).toBeCloseTo(0.009558, 10);
  expect(
    events.every(
      (event) =>
        event.event === 'ai_user_action' ||
        (event.context!.wrapperLibrary as Record<string, unknown>).integration === 'anthropic',
    ),
  ).toBe(true);

  const calls = llm.requests.filter((request) => request.path === '/v1/messages').slice(-2);
  expect(calls).toHaveLength(2);
  for (const call of calls) {
    expect(call.body).toMatchObject({
      model: 'claude-sonnet-4-5',
      thinking: { type: 'enabled', budget_tokens: 1024 },
      system: [expect.objectContaining({ cache_control: { type: 'ephemeral', ttl: '1h' } })],
    });
  }
  expect(llm.pending()).toBe(0);
});

it('reports a provider error (429 insufficient_quota), exits 1 and still delivers the error event', async () => {
  dataPlane.events.length = 0;
  const run = runExample('src/index.ts', {
    cwd,
    args: ['advanced'],
    env: { ...mockEnv(llm, dataPlane), ANTHROPIC_MODEL: 'claude-insufficient-quota' },
  });
  expect(await run.exited, run.output()).toBe(1);
  expect(run.output()).toContain('AI request failed');
  const events = await dataPlane.waitFor((rows) =>
    rows.some((event) => event.event === 'ai_response_received'),
  );
  assertEventsConform(events, packageJson.version);
  const response = events.find((event) => event.event === 'ai_response_received')!.properties!;
  expect(response).toMatchObject({ response_status: 'error', error_type: 'rate_limit' });
});

it.each([
  {
    mode: 'bedrock',
    cassetteName: 'node-anthropic-bedrock-sdk.json',
    provider: 'aws.bedrock',
    model: 'global.anthropic.claude-sonnet-4-5-20250929-v1:0',
    path: '/model/global.anthropic.claude-sonnet-4-5-20250929-v1:0/invoke',
    cost: 0.000366,
  },
  {
    mode: 'vertex',
    cassetteName: 'node-anthropic-vertex-sdk.json',
    provider: 'gcp.vertex_ai',
    model: 'claude-sonnet-4-5@20250929',
    path: '/v1/projects/example-project/locations/us-east5/publishers/anthropic/models/claude-sonnet-4-5@20250929:rawPredict',
    cost: 0.000372,
  },
])(
  'replays the official Anthropic $mode SDK route with canonical provider and pricing',
  async ({ mode, cassetteName, provider, model, path, cost }) => {
    dataPlane.events.length = 0;
    const cassette = readCassette(`examples/${cassetteName}`);
    replayCassette(llm, cassette);
    const run = runExample('src/index.ts', { cwd, args: [mode], env: cloudEnv() });
    expect(await run.exited, run.output()).toBe(0);
    const events = await dataPlane.waitFor((rows) =>
      rows.some((event) => event.event === 'ai_response_received'),
    );
    assertEventsConform(events, packageJson.version);
    assertCassetteEvents(events, cassette, provider);
    const response = events.find((event) => event.event === 'ai_response_received')!.properties!;
    const inputTokens = mode === 'bedrock' ? 42 : 44;
    expect(response).toMatchObject({
      response_status: 'success',
      llm_call_count: 1,
      primary_provider: provider,
      primary_model: model,
      total_input_tokens: inputTokens,
      total_output_tokens: 16,
      total_tokens: inputTokens + 16,
    });
    expect(response.usage_breakdown).toEqual([
      expect.objectContaining({
        provider,
        model,
        input_tokens: inputTokens,
        output_tokens: 16,
        cost_usd: cost,
      }),
    ]);
    expect(response.total_cost_usd).toBeCloseTo(cost, 10);
    expect(llm.requests.at(-1)?.path).toBe(path);
    expect(llm.pending()).toBe(0);
  },
);
