import { expect, it, vi } from 'vitest';
import { startInteraction, type InteractionUsage, type LlmCall } from '../src/index.ts';
import type { CreditCall } from '../src/core/pricing.ts';
import { setup } from './helpers.ts';

const cases = (['S first', 'W first'] as const).flatMap((order) =>
  (['ok', 'raises', 'slow'] as const).flatMap((outcome) =>
    (['none', 'end', 'pause'] as const).flatMap((interrupt) =>
      (['none', 'S', 'W', '0 on W', 'both: 7 on S, 0 on W'] as const).map((explicit) => {
        const earlyWrapper =
          order === 'W first' &&
          (outcome !== 'slow' || explicit === 'W' || explicit.includes('0 on W'));
        return {
          order,
          outcome,
          interrupt,
          explicit,
          callEventLimit: earlyWrapper
            ? '(call event assertion omitted: pre-existing early wrapper call event cannot include the later span)'
            : '',
        };
      }),
    ),
  ),
);

it.for(cases)('$order / $outcome / $interrupt / explicit $explicit $callEventLimit', (cell) => {
  const base = { provider: 'openai', model: 'matrix-test-model', responseId: 'twin' };
  const span: LlmCall = {
    ...base,
    integration: 'tracing',
    inputTokens: 10,
    costUsd: 0.5,
    startedAt: 100,
    endedAt: 110,
    credits: cell.explicit === 'S' || cell.explicit.startsWith('both:') ? 7 : undefined,
  };
  const wrapper: LlmCall = {
    ...base,
    integration: 'openai',
    inputTokens: 100,
    credits: cell.explicit === 'W' ? 5 : cell.explicit.includes('0 on W') ? 0 : undefined,
  };
  const [first, second] = cell.order === 'S first' ? [span, wrapper] : [wrapper, span];
  let recordingFirst = true;
  let deliveredTwin = false;
  let pauseResult: unknown;
  const onError = vi.fn();
  const credits = vi.fn(({ inputTokens, costUsd }: CreditCall) => {
    if (inputTokens === 100 && costUsd === 0.5) {
      if (cell.interrupt === 'end') interaction.end();
      if (cell.interrupt === 'pause') pauseResult = interaction.pause();
      if (cell.outcome === 'raises') throw new Error('merged pricing failed');
    } else if (recordingFirst && cell.outcome === 'slow' && !deliveredTwin) {
      deliveredTwin = true;
      interaction.recordCall(second);
    }
    return inputTokens;
  });
  const analytics = setup({ emitLlmCalls: true, credits, onError });
  const interaction = startInteraction({ userId: 'u' });
  interaction.recordCall(first);
  recordingFirst = false;
  if (!deliveredTwin) interaction.recordCall(second);
  interaction.end();

  const expectedCredits =
    wrapper.credits ??
    span.credits ??
    (cell.outcome === 'raises' || cell.interrupt === 'end' ? undefined : 100);
  const usage = { input_tokens: 100, cost_usd: 0.5, cost_source: 'reported' };
  const response = analytics.response();
  expect(response).toMatchObject({
    llm_call_count: 1,
    total_input_tokens: 100,
    total_cost_usd: 0.5,
    total_cost_source: 'reported',
    usage_breakdown: [usage],
  });
  expect(response.total_credits).toBe(expectedCredits);
  expect((response.usage_breakdown as Record<string, unknown>[])[0]?.credits).toBe(expectedCredits);
  expect(credits).toHaveBeenCalledTimes(
    Number(first.credits === undefined) + Number(cell.explicit === 'none'),
  );
  if (cell.explicit === 'none' && cell.interrupt === 'pause') {
    expect(pauseResult).toBeUndefined();
    expect(onError).toHaveBeenCalledWith(expect.any(Error), {
      kind: 'pause_refused',
      where: 'pause',
      reason: 'in_callback',
    });
  }
  if (cell.callEventLimit) return;
  const event = analytics.one('ai_llm_response_received').properties;
  expect(event).toMatchObject(usage);
  expect(event.credits).toBe(expectedCredits);
});

it('keeps explicit wrapper zero when its later span reports cost and seven credits', () => {
  const credits = vi.fn(() => 100);
  const analytics = setup({ emitLlmCalls: true, credits });
  const interaction = startInteraction({ userId: 'u' });
  const wrapper = {
    provider: 'openai',
    model: 'matrix-test-model',
    responseId: 'twin',
    inputTokens: 100,
  };
  interaction.recordCall({ ...wrapper, integration: 'openai', credits: 0 });
  interaction.recordCall({
    ...wrapper,
    integration: 'tracing',
    inputTokens: 10,
    costUsd: 0.5,
    credits: 7,
  });
  interaction.end();

  expect(credits).not.toHaveBeenCalled();
  expect(analytics.one('ai_llm_response_received').properties).toMatchObject({ credits: 0 });
  expect(analytics.response()).toMatchObject({
    total_credits: 0,
    total_cost_usd: 0.5,
    usage_breakdown: [{ credits: 0, cost_usd: 0.5 }],
  });
});

it.each(['span first', 'wrapper first'])('prices conflicting manual tiers: %s', (order) => {
  const credits = vi.fn(({ inputTokens, serviceTier }: CreditCall) =>
    serviceTier === 'fast' ? inputTokens * 2 : inputTokens,
  );
  const analytics = setup({ credits });
  const interaction = startInteraction({ userId: 'u' });
  const base = { provider: 'openai', responseId: 'tier-twin' };
  const span: LlmCall = {
    ...base,
    integration: 'tracing',
    model: 'span-model',
    serviceTier: 'priority',
    inputTokens: 10,
  };
  const wrapper: LlmCall = {
    ...base,
    integration: 'openai',
    model: 'wrapper-model',
    serviceTier: 'default',
    inputTokens: 100,
  };
  for (const call of order === 'span first' ? [span, wrapper] : [wrapper, span])
    interaction.recordCall(call);
  interaction.end();

  expect(credits).toHaveBeenLastCalledWith(
    expect.objectContaining({ model: 'wrapper-model', serviceTier: 'standard', inputTokens: 100 }),
  );
  expect(analytics.response().total_credits).toBe(100);
});

it.each([7, undefined])(
  'folds the merged call when a span credits hook records its wrapper at the limit (explicit %s)',
  (explicitCredits) => {
    const base = { provider: 'openai', model: 'overflow-model', responseId: 'overflow-twin' };
    let midHook: InteractionUsage | undefined;
    const analytics = setup({
      limits: { maxCallsPerInteraction: 1 },
      emitLlmCalls: true,
      credits: ({ inputTokens }) => {
        if (inputTokens === 10) {
          interaction.recordCall({
            ...base,
            integration: 'openai',
            inputTokens: 100,
            costUsd: 0.5,
            credits: explicitCredits,
          });
          midHook = interaction.usage();
        }
        return inputTokens;
      },
    });
    const interaction = startInteraction({ userId: 'u' });
    interaction.recordCall({ provider: 'openai', model: 'filler', costUsd: 0, credits: 0 });
    interaction.recordCall({ ...base, integration: 'tracing', inputTokens: 10 });
    interaction.end();

    expect(midHook).toMatchObject({ callCount: 2, inputTokens: 100, costUsd: 0.5 });
    const credits = explicitCredits ?? 100;
    expect(analytics.response()).toMatchObject({
      llm_call_count: 2,
      total_input_tokens: 100,
      total_cost_usd: 0.5,
      total_credits: credits,
    });
    expect(
      analytics.named('ai_llm_response_received').map(({ properties }) => properties),
    ).toMatchObject([
      { model: 'filler' },
      { model: base.model, input_tokens: 100, cost_usd: 0.5, credits },
    ]);
  },
);
