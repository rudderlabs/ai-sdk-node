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

it('reports the fallback the proxy served as one call, with its served model and cost', async () => {
  const cassette = readCassette('examples/node-litellm-proxy.json');
  replayCassette(llm, cassette);
  const run = runExample('src/index.ts', {
    cwd,
    env: { ...mockEnv(llm, dataPlane), LITELLM_BASE_URL: llm.openaiBaseUrl },
  });
  expect(await run.exited, run.output()).toBe(0);
  expect(llm.pending()).toBe(0);
  const events = await dataPlane.waitFor((e) => e.some((x) => x.event === 'ai_response_received'));
  assertEventsConform(events, packageJson.version);
  // x-litellm-model-name: openai/qwen3:1.7b, reported under its vendor prefix.
  assertCassetteEvents(events, cassette, 'openai');
  const response = events.find((e) => e.event === 'ai_response_received')!.properties!;
  expect(response).toMatchObject({ llm_call_count: 1, total_cost_usd: 0 });
  expect((response.usage_breakdown as Array<Record<string, unknown>>)[0]).toMatchObject({
    model: 'openai/qwen3:1.7b',
    requested_model: 'unavailable-model',
  });
});
