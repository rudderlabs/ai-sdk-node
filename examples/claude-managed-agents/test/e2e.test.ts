import { fileURLToPath } from 'node:url';
import {
  assertEventsConform,
  mockEnv,
  readCassette,
  replayManagedAgents,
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

const cassette = readCassette('claude-managed-agents-tools.json');

it('replays the recorded session as one priced answer with both tools', async () => {
  replayManagedAgents(llm, cassette);
  const run = runExample('src/index.ts', { cwd, env: mockEnv(llm, dataPlane) });
  expect(await run.exited, run.output()).toBe(0);
  const events = await dataPlane.waitFor((e) => e.some((x) => x.event === 'ai_response_received'));
  assertEventsConform(events, packageJson.version);
  expect(events.map((e) => e.event)).toEqual(['ai_user_prompt_created', 'ai_response_received']);
  expect(
    events.every(
      (e) =>
        (e.context!.wrapperLibrary as Record<string, unknown>).integration ===
        'claude-managed-agents',
    ),
  ).toBe(true);
  const answer = events[1]!.properties!;
  expect(answer).toMatchObject({
    conversation_id: 'sesn_016wWdgSK9ouXnMMGFJvH58e',
    feature: 'managed_agents_example',
    response_status: 'success',
    response_text: 'Sunny',
    primary_model: 'claude-haiku-5-5',
    primary_provider: 'anthropic',
    llm_call_count: 2,
    tool_call_count: 2,
    total_input_tokens: 8879,
    total_output_tokens: 224,
    total_cached_input_tokens: 4283,
    total_cache_write_tokens: 4590,
    total_cost_usd: 0.00072919,
  });
  expect(answer.tool_breakdown).toEqual([
    expect.objectContaining({ tool_name: 'bash', call_count: 1, error_count: 0 }),
    expect.objectContaining({ tool_name: 'get_weather', call_count: 1, error_count: 0 }),
  ]);
  expect(llm.pending()).toBe(0);
});

it('reports a rate-limited session, exits 1 and flushes the error event', async () => {
  dataPlane.events.length = 0;
  llm.reset();
  const json = (path: string) =>
    cassette.interactions.find((i) => i.request.path.endsWith(path) && i.response.body)!.response
      .body;
  const at = '2026-11-16T10:00:00.000000Z';
  llm.script(
    'anthropic.managed_agents',
    { json: json('/v1/environments') },
    { json: json('/v1/agents') },
    { json: json('/v1/sessions') },
    {
      sse: [
        { id: 'sevt_1', type: 'user.message', content: [{ type: 'text', text: 'Hi' }] },
        { id: 'sevt_2', type: 'span.model_request_start' },
        {
          id: 'sevt_3',
          type: 'session.error',
          error: {
            type: 'model_rate_limited_error',
            message: 'Rate limited',
            retry_status: { type: 'exhausted' },
          },
        },
        {
          id: 'sevt_4',
          type: 'span.model_request_end',
          is_error: true,
          model_request_start_id: 'sevt_2',
          model_usage: { input_tokens: 0, output_tokens: 0 },
        },
        {
          id: 'sevt_5',
          type: 'session.status_idle',
          stop_details: null,
          stop_reason: { type: 'retries_exhausted' },
        },
      ].map((data) => ({ event: 'message', data: { ...data, processed_at: at } })),
    },
    { json: { data: [] } },
    { json: json('/v1/sessions/sesn_016wWdgSK9ouXnMMGFJvH58e') },
  );
  const run = runExample('src/index.ts', { cwd, env: mockEnv(llm, dataPlane) });
  expect(await run.exited, run.output()).toBe(1);
  const events = await dataPlane.waitFor((e) => e.some((x) => x.event === 'ai_response_received'));
  assertEventsConform(events, packageJson.version);
  expect(events.at(-1)!.properties).toMatchObject({
    response_status: 'error',
    error_type: 'rate_limit',
    llm_call_count: 1,
  });
});

it('exits 1 when the stream ends before the session goes idle', async () => {
  dataPlane.events.length = 0;
  llm.reset();
  const json = (path: string) =>
    cassette.interactions.find((i) => i.request.path.endsWith(path) && i.response.body)!.response
      .body;
  const at = '2026-11-16T10:00:00.000000Z';
  llm.script(
    'anthropic.managed_agents',
    { json: json('/v1/environments') },
    { json: json('/v1/agents') },
    { json: json('/v1/sessions') },
    {
      sse: [
        { id: 'sevt_1', type: 'user.message', content: [{ type: 'text', text: 'Hi' }] },
        { id: 'sevt_2', type: 'span.model_request_start' },
      ].map((data) => ({ event: 'message', data: { ...data, processed_at: at } })),
    },
    { json: { data: [] } },
    { json: json('/v1/sessions/sesn_016wWdgSK9ouXnMMGFJvH58e') },
  );
  const run = runExample('src/index.ts', { cwd, env: mockEnv(llm, dataPlane) });
  expect(await run.exited, run.output()).toBe(1);
  const events = await dataPlane.waitFor((e) => e.some((x) => x.event === 'ai_response_received'));
  expect(events.at(-1)!.properties).toMatchObject({ response_status: 'cancelled' });
});
