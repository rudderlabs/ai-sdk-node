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

it.each(['anthropic', 'openai'])(
  'reports the whole agent loop in one conformant response event (%s)',
  async (provider) => {
    dataPlane.events.length = 0;
    const run = runExample('src/index.ts', {
      cwd,
      env: { ...mockEnv(llm, dataPlane), LLM_PROVIDER: provider },
    });
    expect(await run.exited, run.output()).toBe(0);
    const events = await dataPlane.waitFor((e) => e.length >= 2);
    assertEventsConform(events, packageJson.version);
    // identity forwarding and opt-in content capture
    for (const e of events.filter((e) => e.event !== 'ai_user_action')) {
      expect(e.userId).toBe('user_42');
      expect(e.anonymousId).toBe('3f2b8c1e-7a4d-4e9b-b6c5-0d1e2f3a4b5c');
    }
    expect(
      events.find((e) => e.event === 'ai_user_prompt_created')!.properties!.prompt_text,
    ).toEqual(expect.any(String));
    expect(
      events.find((e) => e.event === 'ai_response_received')!.properties!.response_text,
    ).toEqual(expect.any(String));
    expect(events.map((e) => e.event)).toEqual(['ai_user_prompt_created', 'ai_response_received']);
    const response = events[1]!.properties!;
    expect(response).toMatchObject({
      response_status: 'success',
      llm_call_count: 2,
      tool_call_count: 1,
      primary_provider: provider,
    });
    expect((response.usage_breakdown as Array<Record<string, unknown>>)[0]!.agent_name).toBe(
      'support_agent',
    );
    expect(
      events.every(
        (e) => (e.context!.wrapperLibrary as Record<string, unknown>).integration === 'langchain',
      ),
    ).toBe(true);
  },
);

it('reports a provider error (429 insufficient_quota), exits 1 and still delivers the error event', async () => {
  dataPlane.events.length = 0;
  const run = runExample('src/index.ts', {
    cwd,
    env: {
      ...mockEnv(llm, dataPlane),
      LLM_PROVIDER: 'openai',
      OPENAI_MODEL: 'gpt-insufficient-quota',
    },
  });
  expect(await run.exited, run.output()).toBe(1);
  expect(run.output()).toContain('AI request failed');
  const events = await dataPlane.waitFor((e) => e.some((x) => x.event === 'ai_response_received'));
  assertEventsConform(events, packageJson.version);
  const response = events.find((e) => e.event === 'ai_response_received')!.properties!;
  expect(response).toMatchObject({ response_status: 'error', error_type: 'rate_limit' });
});

it('matches the provider traffic recorded in the node-langchain-openai cassette', async () => {
  dataPlane.events.length = 0;
  const cassette = readCassette('examples/node-langchain-openai.json');
  replayCassette(llm, cassette);
  const run = runExample('src/index.ts', {
    cwd,
    env: { ...mockEnv(llm, dataPlane), LLM_PROVIDER: 'openai' },
  });
  expect(await run.exited, run.output()).toBe(0);
  const events = await dataPlane.waitFor((e) => e.some((x) => x.event === 'ai_response_received'));
  assertCassetteEvents(events, cassette, 'openai');
  expect(llm.pending()).toBe(0);
});
