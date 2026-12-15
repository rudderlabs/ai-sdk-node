import { expect, it, vi } from 'vitest';
import { startInteraction, type LlmCall } from '../src/index.ts';
import { setup } from './helpers.ts';

const wrapper: LlmCall = {
  provider: 'openai',
  model: 'capture-reentry-model',
  responseId: 'capture-reentry',
  integration: 'openai',
  inputTokens: 100,
};

it('keeps explicit zero when capture re-enters with the same enrichment', () => {
  const credits = vi.fn(({ byok }) => (byok ? 200 : 100));
  const analytics = setup({
    captureContent: true,
    credits,
    redact: (text) => {
      if (text === 'enrichment') interaction.recordCall({ ...wrapper, byok: true });
      return text;
    },
  });
  const interaction = startInteraction({ userId: 'u' });
  interaction.recordCall({ ...wrapper, byok: false });
  interaction.recordCall({ ...wrapper, byok: true, credits: 0, outputText: 'enrichment' });
  interaction.end();

  expect(credits.mock.calls.map(([basis]) => basis.byok)).toEqual([false, true]);
  expect(analytics.response()).toMatchObject({
    total_credits: 0,
    usage_breakdown: [{ credits: 0 }],
  });
});

it('prices the outer report and classifies its answer after capture re-entry', async () => {
  const credits = vi.fn(({ inputTokens }) => inputTokens);
  const classify = vi.fn(() => ({ intent: 'test', outcome: 'resolved' as const }));
  const analytics = setup({
    emitLlmCalls: true,
    credits,
    classifier: { classify },
    redact: (text) => {
      if (text === 'outer answer')
        interaction.recordCall({ ...wrapper, inputTokens: 20, outputText: 'nested answer' });
      return text;
    },
  });
  const interaction = startInteraction({ userId: 'u', promptText: 'question', classify: true });
  interaction.recordCall({ ...wrapper, outputText: 'outer answer' });
  interaction.end();
  await interaction.classification();

  expect(credits.mock.calls.map(([basis]) => basis.inputTokens)).toEqual([20, 100]);
  expect(analytics.one('ai_llm_response_received').properties).toMatchObject({
    input_tokens: 20,
    credits: 20,
  });
  expect(analytics.response()).toMatchObject({ llm_call_count: 1, total_credits: 20 });
  expect(classify).toHaveBeenCalledWith(expect.objectContaining({ answer: 'outer answer' }));
});

it('starts a fresh pricing episode after three settled enrichments and again for the twin', () => {
  const credits = vi.fn(({ inputTokens, byok }) => inputTokens * (byok ? 2 : 1));
  const onError = vi.fn();
  const analytics = setup({ credits, onError });
  const interaction = startInteraction({ userId: 'u' });
  const span: LlmCall = { ...wrapper, integration: 'tracing', inputTokens: 10, costUsd: 0.5 };
  for (const byok of [false, true, false, true]) interaction.recordCall({ ...span, byok });
  interaction.recordCall(wrapper);
  interaction.end();

  expect(credits.mock.calls.map(([basis]) => [basis.inputTokens, basis.byok])).toEqual([
    [10, false],
    [10, true],
    [10, false],
    [10, true],
    [100, true],
  ]);
  expect(onError).not.toHaveBeenCalled();
  expect(analytics.response()).toMatchObject({
    llm_call_count: 1,
    total_credits: 200,
    usage_breakdown: [{ credits: 200 }],
  });
});

it.each(
  (['byok', 'fallbackUsed'] as const).flatMap((flag) =>
    ['redactor', 'getter'].map((source) => ({ flag, source })),
  ),
)('settles capture before pricing the twin: $flag/$source', ({ flag, source }) => {
  let armed = false;
  const attempts: Array<{ tokens: number; value: boolean | undefined }> = [];
  const errors: string[] = [];
  const call = {
    provider: 'openai',
    model: 'gpt-4o',
    responseId: 'budget',
    inputTokens: 10,
    startedAt: 100,
    endedAt: 110,
    integration: 'tracing' as const,
    [flag]: false,
  };
  const enrich = () => {
    if (armed) i.recordCall({ ...call, [flag]: true });
  };
  const a = setup({
    emitLlmCalls: true,
    captureContent: true,
    onError: (_error, info) => errors.push(info.kind),
    credits: (basis) => {
      attempts.push({ tokens: basis.inputTokens, value: basis[flag] });
      if (armed && basis.inputTokens === 100) i.recordCall({ ...call, [flag]: !basis[flag] });
      return basis.inputTokens * (basis[flag] ? 2 : 1);
    },
    redact: (text) => {
      if (source === 'redactor' && text === 'late-change') enrich();
      return text;
    },
  });
  const i = startInteraction({ userId: 'u' });
  i.recordCall(call);
  armed = true;
  const message = {
    role: 'user',
    get parts() {
      if (source === 'getter') enrich();
      return [{ type: 'text', content: 'prompt' }];
    },
  };
  i.recordCall({
    ...call,
    integration: 'openai',
    inputTokens: 100,
    inputMessages: [message],
    outputText: 'late-change',
  });
  armed = false;
  i.end();
  expect(attempts).toEqual([
    { tokens: 10, value: false },
    { tokens: 10, value: true },
    { tokens: 100, value: true },
    { tokens: 100, value: false },
    { tokens: 100, value: true },
  ]);
  expect(errors).toEqual(['credits_unstable']);
  const event = a.one('ai_llm_response_received').properties;
  expect(event).toMatchObject({
    input_tokens: 100,
    [flag === 'byok' ? 'byok' : 'fallback_used']: false,
  });
  expect(event).not.toHaveProperty('credits');
  expect(a.response()).not.toHaveProperty('total_credits');
  expect(a.response()).not.toHaveProperty('usage_breakdown.0.credits');
});
