import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  assertEventsConform,
  mockEnv,
  runExample,
  startMockDataPlane,
  startMockLlmServer,
  type MockDataPlane,
  type MockLlmServer,
  type ScriptedReply,
  type ScriptRoute,
} from '@internal/testkit';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import packageJson from '../../../package.json' with { type: 'json' };

interface Cassette {
  synthetic: boolean;
  route: ScriptRoute;
  replies: ScriptedReply[];
  expected: Record<string, unknown>;
}

const cwd = fileURLToPath(new URL('..', import.meta.url));
// Shared with the Python SDK's example test (spec/ is byte-identical across the two repos).
const cassette = (mode: string): Cassette =>
  JSON.parse(
    readFileSync(
      new URL(
        `../../../spec/fixtures/cassettes/openai-agents-triage-${mode}.json`,
        import.meta.url,
      ),
      'utf8',
    ),
  ) as Cassette;

/** `"<number>"` in a cassette matches any measured number. */
function measured(expected: unknown): unknown {
  if (expected === '<number>') return expect.any(Number);
  if (Array.isArray(expected)) return expected.map(measured);
  if (expected && typeof expected === 'object')
    return Object.fromEntries(Object.entries(expected).map(([k, v]) => [k, measured(v)]));
  return expected;
}

let llm: MockLlmServer;
let dataPlane: MockDataPlane;
beforeAll(async () => {
  [llm, dataPlane] = await Promise.all([startMockLlmServer(), startMockDataPlane()]);
});
afterAll(() => Promise.all([llm.close(), dataPlane.close()]));

describe.each([
  ['Responses', 'responses', 'responses'],
  ['Chat Completions', 'chat', 'chat_completions'],
] as const)('%s cassette', (_name, mode, api) => {
  it('reports the triage handoff, specialist calls and tools as one interaction', async () => {
    const { route, replies, expected } = cassette(mode);
    dataPlane.events.length = 0;
    llm.reset();
    llm.script(route, ...replies);
    const run = runExample('src/index.ts', {
      cwd,
      env: { ...mockEnv(llm, dataPlane), OPENAI_AGENTS_API: api },
    });
    expect(await run.exited, run.output()).toBe(0);
    const events = await dataPlane.waitFor((received) =>
      received.some((event) => event.event === 'ai_response_received'),
    );
    assertEventsConform(events, packageJson.version);
    expect(events.map((event) => event.event)).toEqual([
      'ai_user_prompt_created',
      'ai_response_received',
    ]);
    const prompt = events[0]!.properties!;
    const response = events[1]!.properties!;
    for (const [key, value] of Object.entries(expected))
      expect(response[key], key).toEqual(measured(value));
    // The session ID is the conversation, on both events.
    expect(response.conversation_id).toEqual(expect.any(String));
    expect(prompt).toMatchObject({
      conversation_id: response.conversation_id,
      feature: 'support_agent',
      prompt_text: 'Where is order 1234?',
    });
    expect(events.map((event) => event.userId)).toEqual(['user_42', 'user_42']);
    expect(
      events.map((event) => (event.context!.wrapperLibrary as Record<string, unknown>).integration),
    ).toEqual(['openai-agents', 'openai-agents']);
    // Every scripted reply was requested, through the selected API.
    expect(llm.requests.map((request) => request.path)).toEqual(
      replies.map(() => (mode === 'chat' ? '/v1/chat/completions' : '/v1/responses')),
    );
  });
});
