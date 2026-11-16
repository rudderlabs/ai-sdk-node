import { expect, it } from 'vitest';
import { startInteraction, type LlmCall } from '../src/index.ts';
import { setup } from './helpers.ts';
const call: LlmCall = {
  provider: 'openai',
  model: 'gpt-4o',
  responseId: 'r',
  startedAt: 100,
  endedAt: 110,
  integration: 'tracing',
  inputTokens: 10,
};
it.each(['', 'r'])(
  'SDK-6942 authoritative twins reprice shared-ID and window matches (%s)',
  (responseId) => {
    const priced: number[] = [];
    const a = setup({
      credits: (c) => {
        priced.push(c.inputTokens);
        return c.inputTokens;
      },
    });
    const i = startInteraction({ userId: 'u' });
    i.recordCall({ ...call, responseId, inputTokens: 3, credits: 7 });
    i.recordCall({ ...call, responseId, integration: 'openai', inputTokens: 10 });
    i.end();
    expect(a.one('ai_response_received').properties.total_credits).toBe(10);
    expect(priced).toEqual([10]);
  },
);

it('SDK-6942 credit callback scalar changes cannot mutate retained usage or flags', () => {
  const a = setup({
    emitLlmCalls: true,
    credits: (c) => {
      c.costUsd = 900;
      c.reasoningTokens = 900;
      c.byok = true;
      c.fallbackUsed = true;
      return null;
    },
  });
  const i = startInteraction({ userId: 'u' });
  i.recordCall({
    ...call,
    outputTokens: 10,
    reasoningTokens: 2,
    costUsd: 0.01,
    byok: false,
    fallbackUsed: false,
  });
  i.recordCall({ ...call, callPurpose: 'answer' });
  i.end();
  expect(a.one('ai_response_received').properties).toMatchObject({
    total_cost_usd: 0.01,
    total_reasoning_tokens: 2,
  });
  expect(a.one('ai_llm_response_received').properties).toMatchObject({
    byok: false,
    fallback_used: false,
  });
});

