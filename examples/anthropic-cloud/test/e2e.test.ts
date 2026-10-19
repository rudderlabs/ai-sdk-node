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
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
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

const CLOUDS = {
  bedrock: {
    provider: 'aws.bedrock',
    env: (url: string) => ({
      AWS_BEARER_TOKEN_BEDROCK: 'test-bedrock-key',
      AWS_REGION: 'us-east-1',
      ANTHROPIC_BEDROCK_BASE_URL: url,
    }),
    paths: [
      '/model/us.anthropic.claude-haiku-4-5-20251001-v1:0/invoke',
      '/model/us.anthropic.claude-haiku-4-5-20251001-v1:0/invoke-with-response-stream',
    ],
  },
  vertex: {
    provider: 'gcp.vertex_ai',
    env: (url: string) => ({
      ANTHROPIC_VERTEX_PROJECT_ID: 'example-project',
      CLOUD_ML_REGION: 'us-east5',
      ANTHROPIC_VERTEX_ACCESS_TOKEN: 'test-vertex-token',
      ANTHROPIC_VERTEX_BASE_URL: `${url}/v1`,
    }),
    paths: [
      '/v1/projects/example-project/locations/us-east5/publishers/anthropic/models/claude-haiku-4-5@20251001:rawPredict',
      '/v1/projects/example-project/locations/us-east5/publishers/anthropic/models/claude-haiku-4-5@20251001:streamRawPredict',
    ],
  },
} as const;

describe.each(Object.entries(CLOUDS))('%s', (cloud, { provider, env, paths }) => {
  it(`matches the node-anthropic-cloud-${cloud} cassette: provider, model, usage, cost`, async () => {
    const cassette = readCassette(`examples/node-anthropic-cloud-${cloud}.json`);
    replayCassette(llm, cassette);
    const run = runExample('src/index.ts', {
      cwd,
      env: { ...mockEnv(llm, dataPlane), ANTHROPIC_CLOUD: cloud, ...env(llm.url) },
    });
    expect(await run.exited, run.output()).toBe(0);
    const events = await dataPlane.waitFor((e) => e.length >= 4);
    assertEventsConform(events, packageJson.version);
    expect(events.map((e) => e.event)).toEqual([
      'ai_user_prompt_created',
      'ai_response_received',
      'ai_user_prompt_created',
      'ai_response_received',
    ]);
    assertCassetteEvents(events, cassette, provider);
    expect(llm.pending()).toBe(0);
    const calls = providerFacts(cassette).map((c) => c.usage);
    const responses = events.filter((e) => e.event === 'ai_response_received');
    responses.forEach((response, i) =>
      expect(response.properties!.total_cost_usd).toBe(expectedCost([calls[i]!], PRICE)),
    );
    expect(llm.requests.map((r) => r.path)).toEqual(paths);
  });
});

it('reports a provider error (429), exits 1 and still delivers the error event', async () => {
  const throttled = {
    status: 429,
    json: {
      type: 'error',
      error: { type: 'rate_limit_error', message: 'Too many requests (mock)' },
    },
  };
  // The client's two default retries fail too.
  llm.script('anthropic.messages', throttled, throttled, throttled);
  const run = runExample('src/index.ts', {
    cwd,
    env: { ...mockEnv(llm, dataPlane), ANTHROPIC_CLOUD: 'vertex', ...CLOUDS.vertex.env(llm.url) },
  });
  expect(await run.exited, run.output()).toBe(1);
  expect(run.output()).toContain('AI request failed');
  const events = await dataPlane.waitFor((e) => e.some((x) => x.event === 'ai_response_received'));
  assertEventsConform(events, packageJson.version);
  expect(events.find((e) => e.event === 'ai_response_received')!.properties).toMatchObject({
    response_status: 'error',
    error_type: 'rate_limit',
    primary_provider: 'gcp.vertex_ai',
  });
});
