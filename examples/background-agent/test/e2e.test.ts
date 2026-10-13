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

it('emits a chained parent and sub-task as system events for the account', async () => {
  const run = runExample('src/index.ts', { cwd, env: mockEnv(llm, dataPlane) });
  expect(await run.exited, run.output()).toBe(0);
  const events = await dataPlane.waitFor((e) => e.length >= 2);
  assertEventsConform(events, packageJson.version);
  // No prompt events for system runs; the sub-task ends first.
  expect(events.map((e) => e.event)).toEqual(['ai_response_received', 'ai_response_received']);
  const [draft, triage] = events.map((e) => e);
  for (const e of [draft!, triage!]) {
    expect(e.userId).toBeUndefined();
    expect(e.anonymousId).toBe('ai_system');
    expect(e.properties).toMatchObject({
      trigger: 'system',
      response_status: 'success',
      account_id: 'workspace_acme',
      on_behalf_of: 'user_42',
      llm_call_count: 1,
      primary_provider: 'anthropic',
    });
    expect(e.properties!.total_cost_usd).toBeGreaterThan(0);
  }
  expect(triage!.properties).toMatchObject({
    task_name: 'alert-triage',
    trigger_source: 'schedule',
  });
  expect(triage!.properties).not.toHaveProperty('parent_interaction_id');
  expect(draft!.properties).toMatchObject({
    task_name: 'draft-status-update',
    trigger_source: 'agent',
    parent_interaction_id: triage!.properties!.interaction_id,
    conversation_id: triage!.properties!.conversation_id,
  });
  expect(llm.requests.filter((r) => r.path === '/v1/messages')).toHaveLength(2);
});

it('reports a failed task, exits 1 and still delivers the error event', async () => {
  dataPlane.events.length = 0;
  const run = runExample('src/index.ts', {
    cwd,
    env: { ...mockEnv(llm, dataPlane), ANTHROPIC_MODEL: 'claude-insufficient-quota' },
  });
  expect(await run.exited, run.output()).toBe(1);
  expect(run.output()).toContain('Background job failed');
  const events = await dataPlane.waitFor((e) => e.some((x) => x.event === 'ai_response_received'));
  assertEventsConform(events, packageJson.version);
  expect(events.find((e) => e.event === 'ai_response_received')!.properties).toMatchObject({
    task_name: 'alert-triage',
    response_status: 'error',
    error_type: 'rate_limit',
  });
});
