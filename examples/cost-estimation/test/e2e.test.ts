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

it('sends total_cost_usd from the registered price, equal to estimateCost', async () => {
  const run = runExample('src/index.ts', { cwd, env: mockEnv(llm, dataPlane) });
  expect(await run.exited, run.output()).toBe(0);
  const events = await dataPlane.waitFor((e) => e.some((x) => x.event === 'ai_response_received'));
  assertEventsConform(events, packageJson.version);
  const response = events.find((e) => e.event === 'ai_response_received')!.properties!;
  const input = response.total_input_tokens as number;
  const output = response.total_output_tokens as number;
  // gpt-4.1-mini at $0.40 in / $1.60 out per million tokens, no cached tokens from the mock.
  const expected = Math.round(((input * 0.4 + output * 1.6) / 1e6) * 1e8) / 1e8;
  expect(response.total_cost_usd).toBeCloseTo(expected, 10);
  expect(response.total_cost_source).toBe('registered');
  const breakdown = response.usage_breakdown as Record<string, unknown>[];
  expect(breakdown[0]).toMatchObject({ provider: 'openai', cost_usd: response.total_cost_usd });
  const printed = run.output().match(/Cost on \S+: \$([\d.]+)/)?.[1];
  expect(Number(printed)).toBeCloseTo(response.total_cost_usd as number, 8);
  // The what-if on gpt-4.1 is five times the mini price for these rates.
  const whatIf = run.output().match(/Same tokens on gpt-4\.1: \$([\d.]+)/)?.[1];
  expect(Number(whatIf)).toBeCloseTo((response.total_cost_usd as number) * 5, 7);
});

it('leaves total_cost_usd out for a model with no registered or default price', async () => {
  dataPlane.events.length = 0;
  const run = runExample('src/index.ts', {
    cwd,
    env: { ...mockEnv(llm, dataPlane), OPENAI_MODEL: 'example-unpriced-model' },
  });
  expect(await run.exited, run.output()).toBe(0);
  expect(run.output()).toContain('unpriced');
  const events = await dataPlane.waitFor((e) => e.some((x) => x.event === 'ai_response_received'));
  assertEventsConform(events, packageJson.version);
  const response = events.find((e) => e.event === 'ai_response_received')!.properties!;
  expect(response.total_cost_usd).toBeUndefined();
});
