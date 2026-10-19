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

const scored = (events: { event?: string }[]) =>
  events.filter((e) => e.event === 'ai_interaction_scored').length;

it('sends the evaluator scores and the human score for the same interaction', async () => {
  const run = runExample('src/index.ts', { cwd, env: mockEnv(llm, dataPlane) });
  expect(await run.exited, run.output()).toBe(0);
  const events = await dataPlane.waitFor((e) => scored(e) >= 3);
  assertEventsConform(events, packageJson.version);
  // The judge's model call is not tracked: one prompt and one response only.
  expect(events.filter((e) => e.event === 'ai_response_received')).toHaveLength(1);
  expect(llm.requests.filter((r) => r.path === '/v1/chat/completions')).toHaveLength(2);
  const response = events.find((e) => e.event === 'ai_response_received')!.properties!;
  const scores = events
    .filter((e) => e.event === 'ai_interaction_scored')
    .map((e) => e.properties!)
    .sort((a, b) => String(a.evaluation_name).localeCompare(String(b.evaluation_name)));
  for (const s of scores) {
    expect(s.interaction_id).toBe(response.interaction_id);
    expect(s.conversation_id).toBe(response.conversation_id);
  }
  expect(scores).toMatchObject([
    {
      evaluation_name: 'agent_review',
      score_value: 4,
      evaluator: 'human',
      explanation: 'Correct, but could link the shipping policy.',
    },
    { evaluation_name: 'concise', score_label: 'pass', evaluator: 'code' },
    { evaluation_name: 'helpfulness', score_label: 'helpful', evaluator: 'model' },
  ]);
  expect(scores[1]!.score_value).toBe((response.response_text as string).length);
});

it('scores only successful answers: a failed call sends no evaluator score', async () => {
  dataPlane.events.length = 0;
  const run = runExample('src/index.ts', {
    cwd,
    env: { ...mockEnv(llm, dataPlane), OPENAI_MODEL: 'gpt-rate-limit' },
  });
  expect(await run.exited, run.output()).toBe(1);
  expect(run.output()).toContain('AI request failed');
  const events = await dataPlane.waitFor((e) => e.some((x) => x.event === 'ai_response_received'));
  assertEventsConform(events, packageJson.version);
  expect(events.find((e) => e.event === 'ai_response_received')!.properties).toMatchObject({
    response_status: 'error',
    error_type: 'rate_limit',
  });
  expect(scored(events)).toBe(0);
});
