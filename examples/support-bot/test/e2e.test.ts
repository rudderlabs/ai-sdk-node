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

const chat = async (base: string, body: Record<string, unknown>) => {
  const res = await fetch(`${base}/chat`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-user-id': 'user_42',
      'x-anonymous-id': 'anon_7',
    },
    body: JSON.stringify(body),
  });
  return { res, text: await res.text() };
};

it.each(['anthropic', 'openai'])(
  'serves a chat answer and feedback, emitting conformant, joinable events (%s)',
  async (provider) => {
    dataPlane.events.length = 0;
    const run = runExample('src/server.ts', {
      cwd,
      env: { ...mockEnv(llm, dataPlane), PORT: '0', LLM_PROVIDER: provider },
    });
    try {
      const [, port] = await run.waitForOutput(/listening on http:\/\/localhost:(\d+)/);
      const base = `http://127.0.0.1:${port}`;

      const first = await chat(base, { message: 'Where is my order 1234?' });
      expect(first.res.status).toBe(200);
      expect(first.text).toContain('shipped');
      const interactionId = first.res.headers.get('x-interaction-id')!;
      const conversationId = first.res.headers.get('x-conversation-id')!;
      expect(first.res.headers.get('x-intent')).toBe('order_status');

      const second = await chat(base, {
        message: 'I want a refund for order 1234',
        conversationId,
      });
      expect(second.res.headers.get('x-intent')).toBe('refund_request');

      const feedback = await fetch(`${base}/feedback`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-user-id': 'user_42',
          'x-anonymous-id': 'anon_7',
        },
        body: JSON.stringify({ interactionId, conversationId, action: 'thumbs_up' }),
      });
      expect(feedback.status).toBe(200);
    } finally {
      expect(await run.stop(), run.output()).toBe(0);
    }

    const events = await dataPlane.waitFor((e) => e.length >= 5);
    assertEventsConform(events, packageJson.version);
    for (const e of events) {
      expect(e.userId).toBe('user_42');
      expect(e.anonymousId).toBe('anon_7');
    }
    expect(events.find((e) => e.event === 'ai_user_prompt_created')!.properties!.prompt_text).toBe(
      'Where is my order 1234?',
    );
    const responses = events
      .filter((e) => e.event === 'ai_response_received')
      .map((e) => e.properties!);
    expect(responses).toHaveLength(2);
    expect(responses[0]).toMatchObject({
      response_status: 'success',
      intent: 'order_status',
      outcome: 'answered',
      llm_call_count: 3,
      tool_call_count: 1,
      feature: 'support_bot',
    });
    expect(responses[0]!.total_cost_usd).toBeGreaterThan(0); // priced by the app's registered prices
    expect(responses[1]).toMatchObject({ intent: 'refund_request', outcome: 'resolved' });
    expect(
      (responses[0]!.usage_breakdown as Array<Record<string, unknown>>).map((e) => e.agent_name),
    ).toEqual(['classifier', 'writer']);
    const action = events.find((e) => e.event === 'ai_user_action')!;
    expect(action.userId).toBe('user_42');
    expect(action.properties).toMatchObject({
      interaction_id: responses[0]!.interaction_id,
      conversation_id: responses[0]!.conversation_id,
      action_type: 'feedback_given',
    });
    expect(responses[0]!.response_text).toContain('shipped');
  },
);

it('rejects a chat request without a message', async () => {
  const run = runExample('src/server.ts', { cwd, env: { ...mockEnv(llm, dataPlane), PORT: '0' } });
  try {
    const [, port] = await run.waitForOutput(/listening on http:\/\/localhost:(\d+)/);
    const { res } = await chat(`http://127.0.0.1:${port}`, {});
    expect(res.status).toBe(400);
  } finally {
    await run.stop();
  }
});

it('answers 502 on a provider error (429 insufficient_quota) and still sends the error event', async () => {
  dataPlane.events.length = 0;
  const run = runExample('src/server.ts', {
    cwd,
    env: {
      ...mockEnv(llm, dataPlane),
      PORT: '0',
      LLM_PROVIDER: 'openai',
      OPENAI_MODEL: 'gpt-insufficient-quota',
    },
  });
  try {
    const [, port] = await run.waitForOutput(/listening on http:\/\/localhost:(\d+)/);
    const { res } = await chat(`http://127.0.0.1:${port}`, { message: 'Where is my order 1234?' });
    expect(res.status).toBe(502);
  } finally {
    expect(await run.stop(), run.output()).toBe(0);
  }
  const events = await dataPlane.waitFor((e) => e.some((x) => x.event === 'ai_response_received'));
  assertEventsConform(events, packageJson.version);
  expect(events.find((e) => e.event === 'ai_response_received')!.properties).toMatchObject({
    response_status: 'error',
    error_type: 'rate_limit',
  });
});
