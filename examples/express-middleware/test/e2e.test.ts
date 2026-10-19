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
} from '@internal/testkit';
import { afterAll, beforeAll, expect, it } from 'vitest';
import packageJson from '../../../package.json' with { type: 'json' };

// Cookie values written by the RudderStack JavaScript SDK (v3), shared with the Python SDK.
const fixture = JSON.parse(
  readFileSync(new URL('../../../spec/fixtures/cookies-v3.json', import.meta.url), 'utf8'),
) as { values: Array<{ name: string; raw: string }> };
const cookie = (name: string) => fixture.values.find((v) => v.name === name)!.raw;
const COOKIE = `rl_anonymous_id=${cookie('anonymous_id')}; rl_user_id=${cookie('user_id_unicode')}; rl_session=${cookie('session_auto')}`;

const cwd = fileURLToPath(new URL('..', import.meta.url));
let llm: MockLlmServer;
let dataPlane: MockDataPlane;
beforeAll(async () => {
  [llm, dataPlane] = await Promise.all([startMockLlmServer(), startMockDataPlane()]);
});
afterAll(() => Promise.all([llm.close(), dataPlane.close()]));

it('gives every AI event of a request the identity from its browser SDK cookies', async () => {
  const run = runExample('src/server.ts', {
    cwd,
    env: { ...mockEnv(llm, dataPlane), PORT: '0' },
  });
  let interactionId: string | undefined;
  try {
    const [, port] = await run.waitForOutput(/listening on (\d+)/);
    const res = await fetch(`http://127.0.0.1:${port}/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: COOKIE },
      body: JSON.stringify({ message: 'How long does shipping take?', conversationId: 'conv_1' }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { answer: string; interactionId: string };
    expect(body.answer).toEqual(expect.any(String));
    interactionId = body.interactionId;

    const bad = await fetch(`http://127.0.0.1:${port}/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(bad.status).toBe(400);
  } finally {
    expect(await run.stop(), run.output()).toBe(0);
  }

  const events = await dataPlane.waitFor((e) => e.some((x) => x.event === 'ai_response_received'));
  assertEventsConform(events, packageJson.version);
  expect(interactionId).toEqual(expect.any(String));
  expect(events.map((e) => e.event)).toEqual(['ai_user_prompt_created', 'ai_response_received']);
  for (const e of events) {
    expect(e).toMatchObject({
      userId: 'usér_42 ✓',
      anonymousId: '9f7e1c2a-4b3d-4e5f-8a6b-7c8d9e0f1a2b',
      context: { sessionId: 1760342400123 },
    });
    expect(e.properties).toMatchObject({
      interaction_id: interactionId,
      conversation_id: 'conv_1',
    });
  }
  expect(events[1]!.properties).toMatchObject({
    response_status: 'success',
    primary_provider: 'openai',
    llm_call_count: 1,
  });
});
