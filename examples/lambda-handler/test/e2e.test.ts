import { fileURLToPath } from 'node:url';
import {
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
import { checkEvents } from './expected.ts';

const cwd = fileURLToPath(new URL('..', import.meta.url));
let llm: MockLlmServer;
let dataPlane: MockDataPlane;

beforeAll(async () => {
  [llm, dataPlane] = await Promise.all([startMockLlmServer(), startMockDataPlane()]);
});
afterAll(() => Promise.all([llm.close(), dataPlane.close()]));

it('flushes the response and classification before the Lambda invocation exits (node-lambda-handler)', async () => {
  dataPlane.events.length = 0;
  const cassette = readCassette('examples/node-lambda-handler.json');
  replayCassette(llm, cassette);
  const run = runExample('src/index.ts', { cwd, env: mockEnv(llm, dataPlane) });
  expect(await run.exited, run.output()).toBe(0);
  expect(llm.pending()).toBe(0);
  expect(run.output()).toContain('statusCode: 200');
  const events = await dataPlane.waitFor((received) => received.length >= 3);
  assertEventsConform(events, packageJson.version);
  expect(events.map((event) => event.event)).toEqual([
    'ai_user_prompt_created',
    'ai_response_received',
    'ai_interaction_classified',
  ]);
  expect(events[1]).toMatchObject({
    userId: 'user_42',
    properties: { response_status: 'success', llm_call_count: 1, primary_provider: 'openai' },
  });
  expect(events[2]!.properties).toMatchObject({ intent: 'support', outcome: 'resolved' });
  // Usage, model and finish reason of the recorded call, field by field.
  checkEvents(events, cassette);
});

it('flushes error telemetry before rethrowing provider failures', async () => {
  dataPlane.events.length = 0;
  const run = runExample('src/index.ts', {
    cwd,
    env: { ...mockEnv(llm, dataPlane), OPENAI_MODEL: 'mock-unauthorized' },
  });
  expect(await run.exited, run.output()).toBe(1);
  const events = await dataPlane.waitFor((received) =>
    received.some((event) => event.event === 'ai_response_received'),
  );
  assertEventsConform(events, packageJson.version);
  expect(events.map((event) => event.event)).toEqual([
    'ai_user_prompt_created',
    'ai_response_received',
  ]);
  expect(events[1]).toMatchObject({
    userId: 'user_42',
    properties: { response_status: 'error', error_type: 'auth_error' },
  });
});
