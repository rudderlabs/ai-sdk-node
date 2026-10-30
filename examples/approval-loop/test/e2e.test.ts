import { fileURLToPath } from 'node:url';
import {
  assertEventsConform,
  mockEnv,
  readCassette,
  replayCassette,
  runExample,
  startMockDataPlane,
  startMockLlmServer,
} from '@internal/testkit';
import { expect, it } from 'vitest';
import packageJson from '../../../package.json' with { type: 'json' };

it('resumes the same task after two approvals, with totals per segment', async () => {
  const [llm, dataPlane] = await Promise.all([startMockLlmServer(), startMockDataPlane()]);
  try {
    replayCassette(llm, readCassette('examples/approval-loop.json'));
    const cwd = fileURLToPath(new URL('..', import.meta.url));
    const run = runExample('src/index.ts', { cwd, env: mockEnv(llm, dataPlane) });
    expect(await run.exited, run.output()).toBe(0);
    const events = await dataPlane.waitFor((e) => e.length >= 4);
    assertEventsConform(events, packageJson.version);
    expect(events.map((e) => e.event)).toEqual([
      'ai_task_started',
      'ai_response_received',
      'ai_response_received',
      'ai_response_received',
    ]);
    const ids = events.map((e) => e.properties!.interaction_id);
    expect(new Set(ids).size).toBe(1);
    for (const event of events) {
      expect(event.userId).toBeUndefined();
      expect(event.anonymousId).toBe('ai_system');
      expect(event.properties).toMatchObject({
        task_name: 'refund-approval',
        trigger_source: 'queue',
        account_id: 'acct_acme',
      });
    }
    const segments = events.slice(1).map((e) => e.properties!);
    expect(segments.map((s) => s.response_status)).toEqual(['paused', 'paused', 'success']);
    expect(segments.map((s) => s.llm_call_count)).toEqual([1, 1, 1]);
    expect(segments[0]).not.toHaveProperty('pause_count');
    expect(segments[1]).not.toHaveProperty('pause_count');
    expect(segments[2]).toMatchObject({ pause_count: 2, total_paused_ms: expect.any(Number) });
    expect(llm.requests.filter((r) => r.path === '/v1/messages')).toHaveLength(3);
  } finally {
    await Promise.all([llm.close(), dataPlane.close()]);
  }
});
