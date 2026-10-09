import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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

it('runs the real agent and emits one conformant response event with SDK cost', async () => {
  const env = {
    ...mockEnv(llm, dataPlane),
    CLAUDE_CONFIG_DIR: mkdtempSync(join(tmpdir(), 'claude-example-')),
  };
  const run = runExample('src/index.ts', { cwd, env });
  expect(await run.exited, run.output()).toBe(0);
  const events = await dataPlane.waitFor((e) => e.length >= 2);
  assertEventsConform(events, packageJson.version);
  expect(events.map((e) => e.event)).toEqual(['ai_user_prompt_created', 'ai_response_received']);
  const response = events[1]!.properties!;
  expect(response).toMatchObject({
    response_status: 'success',
    tool_call_count: 1,
    llm_call_count: 2,
    primary_provider: 'anthropic',
  });
  expect(response.total_cost_usd).toBeGreaterThan(0);
  expect(
    events.every(
      (e) =>
        (e.context!.wrapperLibrary as Record<string, unknown>).integration === 'claude-agent-sdk',
    ),
  ).toBe(true);
});
