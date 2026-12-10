// A model call cancelled when its interaction ends is recorded with only its own details. The end
// can run inside another call's details: here a client wrapped twice, whose inner wrapper's start
// reaches the open-interaction cap and sweeps a stale interaction inside the outer wrapper's scope.
import { startMockLlmServer, type MockLlmServer } from '@internal/testkit';
import OpenAI from 'openai';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { configure, startInteraction } from '../src/index.ts';
import { RudderStackCallbackHandler } from '../src/langchain/index.ts';
import { wrapOpenAI } from '../src/openai/index.ts';
import { setup } from './helpers.ts';

const PROMPT = "the wrapped call's prompt";

let llm: MockLlmServer;
beforeAll(async () => {
  llm = await startMockLlmServer();
});
afterAll(() => llm.close());
afterEach(() => {
  vi.useRealTimers();
  configure({ limits: null });
});

it('a call cancelled inside another call’s details keeps only its own', async () => {
  const analytics = setup({
    emitLlmCalls: true,
    captureContent: true,
    limits: { interactionTtlMs: 1000, maxOpenInteractions: 2 },
  });
  vi.useFakeTimers({ toFake: ['Date'] });
  const handler = new RudderStackCallbackHandler();
  handler.handleChatModelStart({} as never, [], 'run', undefined, {}, [], { user_id: 'u1' });
  // A start sweeps while the run's interaction is still fresh, so the next unforced sweep waits 1 s.
  vi.advanceTimersByTime(1000);
  startInteraction({ userId: 'u2' }).end();
  vi.advanceTimersByTime(100);

  const client = wrapOpenAI(
    wrapOpenAI(new OpenAI({ apiKey: 'test', baseURL: llm.openaiBaseUrl, maxRetries: 0 })),
    { callPurpose: 'summary', fallbackUsed: true, byok: true },
  );
  // The outer wrapper's interaction fills the cap, so the inner one's start forces the sweep.
  await client.chat.completions.create({
    model: 'gpt-4o-mini',
    messages: [{ role: 'user', content: PROMPT }],
  });

  const calls = analytics.named('ai_llm_response_received').map((e) => e.properties);
  const cancelled = calls.find((p) => p.error_type === 'cancelled');
  expect(cancelled).toBeDefined();
  const taken = [
    'call_purpose',
    'fallback_used',
    'byok',
    'time_to_first_token_ms',
    'input_messages',
  ];
  expect(
    Object.fromEntries(taken.filter((k) => k in cancelled!).map((k) => [k, cancelled![k]])),
  ).toEqual({});
  const own = calls.find((p) => p.interaction_id !== cancelled!.interaction_id);
  expect([own?.call_purpose, own?.fallback_used, own?.byok]).toEqual(['summary', true, true]);
});
