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

it('reports the whole agent loop in one conformant response event', async () => {
  const run = runExample('src/index.ts', { cwd, env: mockEnv(llm, dataPlane) });
  expect(await run.exited, run.output()).toBe(0);
  const events = await dataPlane.waitFor((e) => e.length >= 2);
  assertEventsConform(events, packageJson.version);
  expect(events.map((e) => e.event)).toEqual(['ai_user_prompt_created', 'ai_response_received']);
  const response = events[1]!.properties!;
  expect(response).toMatchObject({
    response_status: 'success',
    llm_call_count: 2,
    tool_call_count: 1,
    primary_provider: 'openai',
  });
  expect((response.usage_breakdown as Array<Record<string, unknown>>)[0]!.agent_name).toBe(
    'support_agent',
  );
  expect(
    events.every(
      (e) => (e.context!.wrapperLibrary as Record<string, unknown>).integration === 'langchain',
    ),
  ).toBe(true);
});
