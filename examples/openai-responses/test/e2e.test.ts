import { fileURLToPath } from 'node:url';
import {
  assertCassetteRuns,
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

it('matches the node-openai-responses cassette: tools, chaining, reasoning tokens, incomplete', async () => {
  const cassette = readCassette('examples/node-openai-responses.json');
  replayCassette(llm, cassette);
  const run = runExample('src/index.ts', { cwd, env: mockEnv(llm, dataPlane) });
  expect(await run.exited, run.output()).toBe(0);
  const events = await dataPlane.waitFor((e) => e.length >= 4);
  assertEventsConform(events, packageJson.version);
  expect(events.map((e) => e.event)).toEqual([
    'ai_user_prompt_created',
    'ai_response_received',
    'ai_user_prompt_created',
    'ai_response_received',
  ]);
  // The follow-up is cut off at max_output_tokens: incomplete under spec v0.3.
  assertCassetteRuns([events], cassette, 'openai', [{}, { status: 'incomplete' }]);
  expect(llm.pending()).toBe(0);

  // Cost: the registered price x each call's usage in the cassette.
  const calls = providerFacts(cassette).map((c) => c.usage);
  const [answer, followUp] = events.filter((e) => e.event === 'ai_response_received');
  expect(answer!.properties!.total_cost_usd).toBe(expectedCost(calls.slice(0, 2), PRICE));
  expect(followUp!.properties!.total_cost_usd).toBe(expectedCost(calls.slice(2), PRICE));
  expect(followUp!.properties).toMatchObject({
    response_status: 'incomplete',
    error_type: 'length',
  });

  // The requests chain each response to the previous one; the tool output answers the cassette's call.
  const responses = cassette.interactions.map(({ response }) => {
    const final = response.events?.at(-1)?.payload as { response: { id: string } } | undefined;
    return final?.response ?? (response.body as { id: string });
  });
  const bodies = llm.requests.filter((r) => r.path === '/v1/responses').map((r) => r.body!);
  expect(bodies.map((b) => b.previous_response_id ?? null)).toEqual([
    null,
    responses[0]!.id,
    responses[1]!.id,
  ]);
  const call = (
    responses[0] as unknown as { output: Array<{ type: string; call_id?: string }> }
  ).output.find((item) => item.type === 'function_call');
  expect(bodies[1]!.input).toEqual([
    expect.objectContaining({ type: 'function_call_output', call_id: call!.call_id }),
  ]);
  expect(bodies.map((b) => b.stream ?? false)).toEqual([true, true, false]);
  expect(bodies[2]!.max_output_tokens).toBe(16);
});

it('reports a provider error (429 insufficient_quota), exits 1 and still delivers the error event', async () => {
  const run = runExample('src/index.ts', {
    cwd,
    env: { ...mockEnv(llm, dataPlane), OPENAI_MODEL: 'gpt-insufficient-quota' },
  });
  expect(await run.exited, run.output()).toBe(1);
  expect(run.output()).toContain('AI request failed');
  const events = await dataPlane.waitFor((e) => e.some((x) => x.event === 'ai_response_received'));
  assertEventsConform(events, packageJson.version);
  expect(events.find((e) => e.event === 'ai_response_received')!.properties).toMatchObject({
    response_status: 'error',
    error_type: 'rate_limit',
  });
});
