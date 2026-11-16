import { readFileSync } from 'node:fs';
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
it('SDK-6942 aggregate pending snapshots rank reports independently of call counts', () => {
  const fixture = JSON.parse(
    readFileSync(
      new URL('../spec/fixtures/pause-pending-usage-v0.1.json', import.meta.url),
      'utf8',
    ),
  ).cross_sdk.aggregate_report_order;
  for (const entry of fixture.snapshots) {
    const a = setup({ emitLlmCalls: true });
    const i = startInteraction({ resume: entry.snapshot });
    i.recordCall({
      ...call,
      integration: 'openai',
      model: 'gpt-4.1',
      responseId: 'second',
      inputTokens: 10,
      startedAt: 200,
      endedAt: 210,
    });
    i.recordCall({
      ...call,
      integration: 'openai',
      model: 'gpt-4o-mini',
      responseId: 'third',
      inputTokens: 20,
      startedAt: 300,
      endedAt: 310,
    });
    i.end();
    expect(a.one('ai_response_received').properties).toMatchObject(fixture.expected);
  }
});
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

