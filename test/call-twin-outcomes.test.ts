import { expect, it } from 'vitest';
import { registerPrice, startInteraction } from '../src/index.ts';
import { setup } from './helpers.ts';

it.each([false, true])('dated twin amounts follow kept usage, span first %s', (spanFirst) => {
  for (const pricedWrapper of [false, true]) {
    const a = setup({ emitLlmCalls: true, credits: (c) => c.inputTokens });
    registerPrice('gpt-4o-2024-08-06', { inputPerMtok: 1000000, outputPerMtok: 0 });
    if (pricedWrapper) registerPrice('gpt-4o', { inputPerMtok: 2000000, outputPerMtok: 0 });
    const i = startInteraction({ userId: 'u' });
    const s = {
      provider: 'openai',
      model: 'gpt-4o-2024-08-06',
      integration: 'tracing' as const,
      inputTokens: 10,
      startedAt: 100,
      endedAt: 110,
    };
    const w = { ...s, model: 'gpt-4o', integration: 'openai' as const, inputTokens: 100 };
    for (const c of spanFirst ? [s, w] : [w, s]) i.recordCall(c);
    i.end();
    const response = a.response();
    const call = a.one('ai_llm_response_received').properties;
    expect(response.total_input_tokens).toBe(100);
    expect(response.total_credits).toBe(100);
    expect(call.credits).toBe(100);
    if (pricedWrapper) {
      expect(response.total_cost_usd).toBe(200);
      expect(call.cost_usd).toBe(200);
    } else {
      expect(response).not.toHaveProperty('total_cost_usd');
      expect(call).not.toHaveProperty('cost_usd');
    }
  }
});

it.each(['cancelled', 'timeout', 'api_error'])(
  'unset span preserves wrapper failure %s',
  (terminal) => {
    const a = setup({ emitLlmCalls: true });
    const i = startInteraction({ userId: 'u' });
    const w = {
      provider: 'openai',
      model: 'gpt-4o',
      responseId: 'unset',
      integration: 'openai' as const,
      inputTokens: 10,
      startedAt: 100,
      endedAt: 110,
    };
    i.recordCall({ ...w, errorType: terminal });
    i.recordCall({ ...w, integration: 'tracing' });
    i.end();
    expect(a.response().error_type).toBe(terminal);
    expect(a.one('ai_llm_response_received').properties.error_type).toBe(terminal);
    expect(a.response().usage_breakdown).toMatchObject([{ error_count: 1 }]);
  },
);
