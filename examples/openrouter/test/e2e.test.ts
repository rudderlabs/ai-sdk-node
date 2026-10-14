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

const env = () => ({
  ...mockEnv(llm, dataPlane),
  OPENROUTER_API_KEY: 'test-openrouter-key',
  OPENROUTER_BASE_URL: `${llm.url}/api/v1`,
});

it('matches the provider traffic recorded in the node-openrouter cassette, with its usage.cost', async () => {
  dataPlane.events.length = 0;
  const cassette = readCassette('examples/node-openrouter.json');
  replayCassette(llm, cassette);
  const run = runExample('src/index.ts', { cwd, env: env() });
  expect(await run.exited, run.output()).toBe(0);
  const events = await dataPlane.waitFor((e) => e.some((x) => x.event === 'ai_response_received'));
  assertEventsConform(events, packageJson.version);
  assertCassetteEvents(events, cassette, 'openai');
  const response = events.find((e) => e.event === 'ai_response_received')!.properties!;
  // OpenRouter's reported cost (0 on a :free model) is sent as is, never a registered price.
  expect(response).toMatchObject({ primary_model: 'openai/gpt-oss-20b', total_cost_usd: 0 });
  expect(llm.pending()).toBe(0);
});

it('reports OpenRouter usage.cost, the served vendor and the requested router model', async () => {
  dataPlane.events.length = 0;
  const chunk = (choice: object, usage?: object) => ({
    data: {
      id: 'gen-example-1',
      object: 'chat.completion.chunk',
      model: 'anthropic/claude-sonnet-4-5',
      choices: [{ index: 0, ...choice }],
      ...(usage ? { usage } : {}),
    },
  });
  llm.script('openai.chat', {
    sse: [
      chunk({ delta: { content: 'Hi' }, finish_reason: null }),
      chunk({ delta: {}, finish_reason: 'stop' }),
      chunk(
        { delta: {}, finish_reason: 'stop' },
        { prompt_tokens: 10, completion_tokens: 2, cost: 0.00042 },
      ),
      { data: '[DONE]' },
    ],
  });
  const run = runExample('src/index.ts', {
    cwd,
    env: { ...env(), OPENROUTER_MODEL: 'openrouter/auto' },
  });
  expect(await run.exited, run.output()).toBe(0);
  const events = await dataPlane.waitFor((e) => e.some((x) => x.event === 'ai_response_received'));
  assertEventsConform(events, packageJson.version);
  const response = events.find((e) => e.event === 'ai_response_received')!.properties!;
  expect(response).toMatchObject({
    llm_call_count: 1,
    primary_provider: 'anthropic',
    primary_model: 'anthropic/claude-sonnet-4-5',
    total_cost_usd: 0.00042,
  });
  expect((response.usage_breakdown as Array<Record<string, unknown>>)[0]!.requested_model).toBe(
    'openrouter/auto',
  );
});
