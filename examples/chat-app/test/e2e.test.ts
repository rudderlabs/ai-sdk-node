import { fileURLToPath } from 'node:url';
import { getEncryptedValueBrowser } from '@rudderstack/analytics-js-cookies';
import {
  assertEventsConform,
  assertSpanEventsConform,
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
const ANONYMOUS_ID = '2f1c6b8e-3d4a-4b5c-9e7f-0a1b2c3d4e5f';
const SESSION_ID = 1760342400123;
// The cookies the browser SDK sets: encrypted with its own encoder, then URL-encoded.
const cookie = (name: string, value: string | Record<string, unknown>) =>
  `${name}=${encodeURIComponent(getEncryptedValueBrowser(value as never)!)}`;
const COOKIES = [
  cookie('rl_anonymous_id', ANONYMOUS_ID),
  cookie('rl_session', {
    id: SESSION_ID,
    expiresAt: Date.now() + 1_800_000, // a live session: expired ones are ignored
    timeout: 1_800_000,
    autoTrack: true,
  }),
].join('; ');
let llm: MockLlmServer;
let dataPlane: MockDataPlane;
beforeAll(async () => {
  [llm, dataPlane] = await Promise.all([startMockLlmServer(), startMockDataPlane()]);
});
afterAll(() => Promise.all([llm.close(), dataPlane.close()]));

const start = (env: Record<string, string | undefined> = {}) =>
  runExample('src/server.ts', {
    cwd,
    env: {
      ...mockEnv(llm, dataPlane),
      RUDDERSTACK_JS_WRITE_KEY: 'test-js-write-key',
      PORT: '0',
      ...env,
    },
  });
const post = (base: string, path: string, body: unknown) =>
  fetch(`${base}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-user-id': 'demo_user_1',
      cookie: COOKIES,
    },
    body: JSON.stringify(body),
  });

it('serves the page and config, streams an answer and records feedback, all stitched to the browser identity and session from its cookies', async () => {
  dataPlane.events.length = 0;
  const run = start({ RUDDERSTACK_CONFIG_URL: 'https://api.example.com' });
  let interactionId: string;
  try {
    const [, port] = await run.waitForOutput(/listening on http:\/\/localhost:(\d+)/);
    const base = `http://127.0.0.1:${port}`;

    expect(await (await fetch(`${base}/`)).text()).toContain(
      '<script type="module" src="/app.js">',
    );
    expect((await fetch(`${base}/app.js`)).status).toBe(200);
    expect(await (await fetch(`${base}/config`)).json()).toEqual({
      writeKey: 'test-js-write-key',
      dataPlaneUrl: dataPlane.url,
      configUrl: 'https://api.example.com',
    });

    const chat = await post(base, '/api/chat', { message: 'Where is my order 1234?' });
    expect(chat.status).toBe(200);
    expect(await chat.text()).toContain('shipped');
    interactionId = chat.headers.get('x-interaction-id')!;
    const conversationId = chat.headers.get('x-conversation-id')!;
    expect(interactionId).toBeTruthy();

    const feedback = await post(base, '/api/feedback', {
      interaction_id: interactionId,
      conversation_id: conversationId,
      helpful: true,
    });
    expect(feedback.status).toBe(204);
    expect((await post(base, '/api/chat', {})).status).toBe(400);
    expect(
      (
        await post(base, '/api/feedback', {
          interaction_id: interactionId,
          conversation_id: conversationId,
        })
      ).status,
    ).toBe(400);
  } finally {
    expect(await run.stop(), run.output()).toBe(0);
  }

  const all = await dataPlane.waitFor((e) => e.length >= 5);
  assertEventsConform(all, packageJson.version);
  // The classification is labelled in the background, so it may land after the feedback.
  const classified = all.find((e) => e.event === 'ai_interaction_classified')!;
  const events = all.filter((e) => e !== classified);
  expect(events.map((e) => e.event)).toEqual([
    'ai_user_prompt_created',
    'order_looked_up',
    'ai_response_received',
    'ai_user_action',
  ]);
  for (const e of all) {
    expect(e.userId).toBe('demo_user_1');
    expect(e.anonymousId).toBe(ANONYMOUS_ID);
    expect(e.context!.sessionId).toBe(SESSION_ID);
  }
  const [prompt, toolEvent, response, action] = events.map((e) => e.properties!);
  expect(toolEvent).toMatchObject({
    interaction_id: interactionId,
    tool_name: 'lookup_order',
    tool_status: 'success',
    order_id: '1234',
  });
  expect(classified.properties).toMatchObject({
    interaction_id: interactionId,
    intent: 'order_status',
    outcome: 'resolved',
    intent_summary: 'The user asked about an order.',
    classifier: 'model',
    classifier_model: 'claude-haiku-4-5',
  });
  // the classifier's own call is never counted in the answer
  expect(prompt!.prompt_text).toBe('Where is my order 1234?');
  expect(response).toMatchObject({
    interaction_id: interactionId,
    response_status: 'success',
    llm_call_count: 2,
    tool_call_count: 1,
    primary_provider: 'anthropic',
    feature: 'chat',
  });
  expect(response!.response_text).toContain('shipped');
  expect(response!.total_cost_usd).toBeGreaterThan(0);
  expect(action).toMatchObject({
    interaction_id: interactionId,
    action_type: 'feedback_given',
    action_details: { feedback_type: 'thumbs', feedback_value: true },
  });
  expect(events[1]!.context!.wrapperLibrary).toMatchObject({
    integration: 'vercel-ai-sdk',
    specVersion: '0.4.0',
  });
});

it('with RUDDERSTACK_TRACING=1 also sends spans joined to the AI events', async () => {
  dataPlane.events.length = 0;
  const run = start({ RUDDERSTACK_TRACING: '1' });
  let interactionId: string;
  try {
    const [, port] = await run.waitForOutput(/listening on http:\/\/localhost:(\d+)/);
    const chat = await post(`http://127.0.0.1:${port}`, '/api/chat', {
      message: 'Where is my order 1234?',
    });
    expect(await chat.text()).toContain('shipped');
    interactionId = chat.headers.get('x-interaction-id')!;
  } finally {
    expect(await run.stop(), run.output()).toBe(0);
  }
  const events = await dataPlane.waitFor(
    (e) =>
      e.some((x) => x.event === 'ai_response_received') &&
      e.some((x) => String(x.properties?.span_name).startsWith('invoke_agent')),
  );
  const spans = events.filter((e) => e.event === 'ai_otel_span');
  const aiEvents = events.filter((e) => e.event !== 'ai_otel_span');
  assertEventsConform(aiEvents, packageJson.version);
  assertSpanEventsConform(spans);
  expect(spans.map((e) => e.properties!.span_name)).toEqual(
    expect.arrayContaining(['invoke_agent claude-haiku-4-5', 'execute_tool lookup_order']),
  );
  const response = aiEvents.find((e) => e.event === 'ai_response_received')!.properties!;
  expect(response.interaction_id).toBe(interactionId);
  expect(response.trace_id).toMatch(/^[0-9a-f]{32}$/);
  for (const span of spans) {
    expect(span).toMatchObject({
      userId: 'demo_user_1',
      anonymousId: ANONYMOUS_ID,
      context: {
        wrapperLibrary: { name: '@rudderstack/ai', integration: 'tracing/vercel-ai-sdk' },
      },
      properties: {
        trace_id: response.trace_id,
        interaction_id: interactionId,
        conversation_id: response.conversation_id,
      },
    });
  }
});

it('shows a failing model call (429) in the chat and records it as an error answer', async () => {
  dataPlane.events.length = 0;
  const run = start({ ANTHROPIC_MODEL: 'claude-insufficient-quota' });
  try {
    const [, port] = await run.waitForOutput(/listening on http:\/\/localhost:(\d+)/);
    const chat = await post(`http://127.0.0.1:${port}`, '/api/chat', { message: 'hello' });
    expect(chat.status).toBe(200);
    expect(await chat.text()).toContain('[The model provider failed');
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

it('exits without a JavaScript source write key instead of serving the server key', async () => {
  const run = start({ RUDDERSTACK_JS_WRITE_KEY: undefined });
  expect(await run.exited, run.output()).toBe(1);
  expect(run.output()).toContain('Missing RUDDERSTACK_JS_WRITE_KEY');
});
