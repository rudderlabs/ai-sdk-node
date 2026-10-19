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

// The mock adds `retry-after: 1` to every 429 (spec/fixtures/CASSETTE-FORMAT.md).
const throttled = {
  status: 429,
  json: { type: 'error', error: { type: 'rate_limit_error', message: 'Too many requests (mock)' } },
};

it('counts a retried call once and prices it once (429 from the mock, then the recorded answer)', async () => {
  const cassette = readCassette('examples/node-provider-retries.json');
  llm.script('anthropic.messages', throttled);
  replayCassette(llm, cassette);
  const run = runExample('src/index.ts', { cwd, env: mockEnv(llm, dataPlane) });
  expect(await run.exited, run.output()).toBe(0);
  const events = await dataPlane.waitFor((e) => e.length >= 2);
  assertEventsConform(events, packageJson.version);
  // llm_call_count, usage and finish reason of the one recorded success.
  assertCassetteEvents(events, cassette, 'anthropic');
  expect(events[1]!.properties).toMatchObject({ response_status: 'success', llm_call_count: 1 });
  expect(events[1]!.properties!.total_cost_usd).toBe(
    expectedCost(
      providerFacts(cassette).map((c) => c.usage),
      PRICE,
    ),
  );
  // Two requests reached the mock: the throttled one and its retry.
  expect(llm.requests.filter((r) => r.path === '/v1/messages')).toHaveLength(2);
  expect(llm.pending()).toBe(0);
});

it('reports the 429 once the retries are used up, exits 1 and still delivers the error event', async () => {
  llm.script('anthropic.messages', throttled, throttled, throttled);
  const run = runExample('src/index.ts', { cwd, env: mockEnv(llm, dataPlane) });
  expect(await run.exited, run.output()).toBe(1);
  expect(run.output()).toContain('AI request failed');
  const events = await dataPlane.waitFor((e) => e.some((x) => x.event === 'ai_response_received'));
  assertEventsConform(events, packageJson.version);
  expect(events.find((e) => e.event === 'ai_response_received')!.properties).toMatchObject({
    response_status: 'error',
    error_type: 'rate_limit',
    llm_call_count: 1,
  });
  expect(llm.requests.filter((r) => r.path === '/v1/messages')).toHaveLength(3);
});
