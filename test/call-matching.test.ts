import { describe, expect, it } from 'vitest';
import { aiInteraction, configure, startInteraction, type LlmCall } from '../src/index.ts';
import { setup } from './helpers.ts';

const span: LlmCall = {
  provider: 'openai',
  model: 'gpt-4.1',
  integration: 'tracing',
  startedAt: 100,
  endedAt: 110,
};

describe('call matching', () => {
  it.each([false, true])(
    'keeps overlapping reports from different agents separate (span first: %s)',
    (spanFirst) => {
      const analytics = setup({ emitLlmCalls: true });
      const i = startInteraction({ userId: 'u' });
      const tracing = { ...span, agentName: 'a', inputTokens: 10, outputTokens: 2 };
      const wrapper: LlmCall = {
        ...span,
        integration: 'openai',
        agentName: 'b',
        inputTokens: 20,
        outputTokens: 3,
      };
      i.recordCall(spanFirst ? tracing : wrapper);
      i.recordCall(spanFirst ? wrapper : tracing);
      i.end();
      expect(analytics.response()).toMatchObject({
        llm_call_count: 2,
        total_input_tokens: 30,
        total_output_tokens: 5,
        usage_breakdown: expect.arrayContaining([
          expect.objectContaining({ agent_name: 'a', call_count: 1 }),
          expect.objectContaining({ agent_name: 'b', call_count: 1 }),
        ]),
      });
      expect(analytics.named('ai_llm_response_received')).toHaveLength(2);
    },
  );

  it('merge_outcome_follows_report_order', async () => {
    for (const appError of [false, true]) {
      const analytics = setup();
      await aiInteraction({ userId: 'u' }, (i) => {
        i.recordCall({ ...span, integration: 'openai' });
        i.recordCall({
          ...span,
          integration: 'openai',
          startedAt: 200,
          endedAt: 210,
          errorType: 'timeout',
        });
        i.recordCall(span);
        i.end(appError ? { status: 'error', errorType: 'app_error' } : {});
      });
      expect(analytics.response()).toMatchObject({
        llm_call_count: 2,
        response_status: 'timeout',
        error_type: 'timeout',
      });
    }
    const analytics = setup();
    await aiInteraction({ userId: 'u' }, (i) => {
      i.recordCall({ ...span, integration: 'openai', errorType: 'timeout' });
      i.recordCall({
        ...span,
        integration: 'openai',
        model: 'gpt-4o-mini',
        startedAt: 200,
        endedAt: 210,
      });
      i.recordCall(span);
    });
    expect(analytics.response()).toMatchObject({
      response_status: 'success',
      primary_model: 'gpt-4o-mini',
    });
  });

  it('merge_keeps_aggregate_call_count', async () => {
    for (const spanFirst of [false, true]) {
      for (const responseId of [undefined, 'aggregate']) {
        for (const spanCount of [1, 5]) {
          const analytics = setup({ credits: (call) => call.callCount * 2 });
          await aiInteraction({ userId: 'u' }, (i) => {
            const tracing = { ...span, responseId, callCount: spanCount, inputTokens: 10 };
            const wrapper: LlmCall = {
              ...span,
              responseId,
              integration: 'openai',
              callCount: 3,
              inputTokens: 300,
              outputTokens: 30,
            };
            i.recordCall(spanFirst ? tracing : wrapper);
            i.recordCall(spanFirst ? wrapper : tracing);
          });
          const callCount = Math.max(spanCount, 3);
          expect(analytics.response()).toMatchObject({
            llm_call_count: callCount,
            total_input_tokens: 300,
            total_output_tokens: 30,
            total_credits: callCount * 2,
            usage_breakdown: [
              expect.objectContaining({ call_count: callCount, credits: callCount * 2 }),
            ],
          });
        }
      }
    }
  });

  const deployedModel = 'us.anthropic.claude-opus-5-20261101-v1:0';
  const deployedPricingScenarios = [
    ['option off', false, true, true, 0.00072, 'registered'],
    ['both rates', true, true, true, 0.00072, 'registered'],
    ['deployed rate only', true, true, false, 0.00072, 'registered'],
    ['family rate only', true, false, true, 0.0072, 'registered'],
  ] as const;

  it.each(
    [false, true].flatMap((spanFirst) =>
      deployedPricingScenarios.map((scenario) => [spanFirst, ...scenario] as const),
    ),
  )(
    'prices merged usage with the deployed wrapper model (span first: %s, %s)',
    async (spanFirst, _, preferRegisteredPrices, deployedRate, familyRate, cost, source) => {
      for (const responseId of [undefined, 'deployed-aggregate']) {
        const analytics = setup({
          emitLlmCalls: true,
          preferRegisteredPrices,
          prices: {
            ...(deployedRate && { [deployedModel]: { inputPerMtok: 2, outputPerMtok: 4 } }),
            ...(familyRate && { 'claude-opus-5': { inputPerMtok: 20, outputPerMtok: 40 } }),
          },
          credits: (call) => (call.model === deployedModel ? 7 * call.callCount : 0),
        });
        await aiInteraction({ userId: 'u' }, (i) => {
          const tracing: LlmCall = {
            ...span,
            provider: 'aws.bedrock',
            model: 'claude-opus-5',
            responseId,
            callCount: 3,
            inputTokens: 10,
          };
          const wrapper: LlmCall = {
            ...tracing,
            integration: 'bedrock',
            model: deployedModel,
            callCount: 1,
            inputTokens: 300,
            outputTokens: 30,
            costUsd: preferRegisteredPrices ? 0.5 : undefined,
          };
          i.recordCall(spanFirst ? tracing : wrapper);
          i.recordCall(spanFirst ? wrapper : tracing);
        });
        expect(analytics.response()).toMatchObject({
          primary_model: 'claude-opus-5',
          llm_call_count: 3,
          total_input_tokens: 300,
          total_output_tokens: 30,
          total_cost_usd: cost,
          total_cost_source: source,
          total_credits: 21,
          usage_breakdown: [
            expect.objectContaining({
              model: 'claude-opus-5',
              call_count: 3,
              cost_usd: cost,
              cost_source: source,
              credits: 21,
            }),
          ],
        });
        expect(analytics.one('ai_llm_response_received').properties).toMatchObject({
          model: 'claude-opus-5',
          ...(!preferRegisteredPrices && { cost_usd: cost }),
        });
      }
    },
  );

  it.each([false, true])(
    'keeps the deployed wrapper model for credits after enrichment (span first: %s)',
    async (spanFirst) => {
      const analytics = setup({
        preferRegisteredPrices: false,
        credits: (call) => (call.model === deployedModel ? 7 * call.callCount : 0),
      });
      await aiInteraction({ userId: 'u' }, (i) => {
        const tracing: LlmCall = {
          ...span,
          provider: 'aws.bedrock',
          model: 'claude-opus-5',
          responseId: 'enriched-aggregate',
          callCount: 3,
          inputTokens: 10,
        };
        const wrapper: LlmCall = {
          ...tracing,
          integration: 'bedrock',
          model: deployedModel,
          callCount: 1,
          inputTokens: 300,
        };
        i.recordCall(spanFirst ? tracing : wrapper);
        i.recordCall(spanFirst ? wrapper : tracing);
        i.recordCall({ ...tracing, callPurpose: 'answer' });
      });
      expect(analytics.response()).toMatchObject({
        primary_model: 'claude-opus-5',
        llm_call_count: 3,
        total_credits: 21,
      });
    },
  );

  it('merge_keeps_known_finish_reason', async () => {
    for (const spanFirst of [false, true]) {
      for (const known of ['max_tokens', 'length', 'content_filter', 'stop']) {
        for (const missing of [undefined, '', 'stop']) {
          if (known === 'stop' && missing === 'stop') continue;
          const analytics = setup();
          await aiInteraction({ userId: 'u' }, (i) => {
            const tracing = { ...span, finishReason: spanFirst ? known : missing };
            const wrapper: LlmCall = {
              ...span,
              integration: 'openai',
              finishReason: spanFirst ? missing : known,
            };
            i.recordCall(spanFirst ? tracing : wrapper);
            i.recordCall(spanFirst ? wrapper : tracing);
          });
          expect(analytics.response()).toMatchObject({
            finish_reason: known,
            response_status:
              known === 'stop' ? 'success' : known === 'content_filter' ? 'error' : 'incomplete',
          });
          expect(analytics.response().error_type).toBe(
            known === 'stop' ? undefined : known === 'content_filter' ? known : 'length',
          );
        }
      }
    }
  });

  it('overflow_waits_for_pending_calls', () => {
    for (const flush of ['merge', 'end', 'pause']) {
      const analytics = setup({ emitLlmCalls: true, limits: { maxCallsPerInteraction: 1 } });
      const i = startInteraction({ userId: 'u' });
      i.recordCall({ ...span, inputTokens: 10 });
      for (const [startedAt, inputTokens] of [
        [200, 20],
        [300, 30],
      ] as const) {
        i.recordCall({
          ...span,
          integration: 'openai',
          startedAt,
          endedAt: startedAt + 10,
          inputTokens,
        });
        expect(analytics.named('ai_llm_response_received')).toHaveLength(0);
      }
      if (flush === 'merge') i.recordCall({ ...span, integration: 'openai', inputTokens: 100 });
      else if (flush === 'pause') i.pause();
      else i.end();
      expect(
        analytics.named('ai_llm_response_received').map((e) => e.properties.input_tokens),
      ).toEqual([flush === 'merge' ? 100 : 10, 50]);
      i.end();
      expect(analytics.named('ai_llm_response_received')).toHaveLength(2);
    }
    configure({ limits: null });
  });

  it.each([
    ['api_error', 'timeout', undefined, 'timeout', 'timeout'],
    ['timeout', 'rate_limit', undefined, 'error', 'rate_limit'],
    ['timeout', undefined, 'stop', 'success', undefined],
    [undefined, 'timeout', undefined, 'timeout', 'timeout'],
    ['timeout', undefined, 'length', 'incomplete', 'length'],
  ] as const)(
    'latest outcome wins (%s, %s, %s)',
    async (firstError, laterError, finishReason, status, errorType) => {
      for (const { appError, responseId } of [false, true].flatMap((appError) =>
        [undefined, 'response-1'].map((responseId) => ({ appError, responseId })),
      )) {
        const analytics = setup();
        await aiInteraction({ userId: 'u' }, (i) => {
          i.recordCall({ ...span, responseId, errorType: firstError });
          expect(
            i.recordCall({
              ...span,
              responseId,
              integration: 'openai',
              errorType: laterError,
              finishReason,
            }),
          ).toBe(true);
          i.end(appError ? { status: 'error', errorType: 'app_error' } : {});
        });
        const response = analytics.response();
        expect(response).toMatchObject({
          llm_call_count: 1,
          response_status: appError && !errorType ? 'error' : status,
        });
        expect(response.error_type).toBe(appError && !errorType ? 'app_error' : errorType);
      }
    },
  );

  it.each([false, true])(
    'updates the last successful call when a twin changes its outcome (success: %s)',
    async (success) => {
      const analytics = setup();
      await aiInteraction({ userId: 'u' }, (i) => {
        i.recordCall({ provider: 'openai', model: 'gpt-4o-mini', startedAt: 50, endedAt: 60 });
        i.recordCall({ ...span, errorType: success ? 'timeout' : undefined });
        i.recordCall({
          ...span,
          integration: 'openai',
          errorType: success ? undefined : 'timeout',
        });
      });
      expect(analytics.response()).toMatchObject({
        llm_call_count: 2,
        response_status: success ? 'success' : 'timeout',
        primary_model: success ? 'gpt-4.1' : 'gpt-4o-mini',
      });
    },
  );

  it('registers the response ID learned from a merged wrapper', async () => {
    const analytics = setup({ emitLlmCalls: true });
    await aiInteraction({ userId: 'u' }, (i) => {
      i.recordCall({ ...span, inputTokens: 10, usageKnown: false });
      const wrapper: LlmCall = {
        ...span,
        integration: 'openai',
        responseId: 'response-1',
        inputTokens: 1000,
        costUsd: 0.004,
        credits: 7,
      };
      expect(i.recordCall(wrapper)).toBe(true);
      expect(i.recordCall(wrapper)).toBe(false);
    });
    expect(analytics.response()).toMatchObject({
      llm_call_count: 1,
      total_input_tokens: 1000,
      total_cost_usd: 0.004,
      total_credits: 7,
    });
    expect(analytics.named('ai_llm_response_received')).toHaveLength(1);
  });

  it.each([true, false])(
    'wrapper usage wins in both orders (span first: %s)',
    async (spanFirst) => {
      for (const responseId of [undefined, 'response-1']) {
        const analytics = setup({ emitLlmCalls: true });
        await aiInteraction({ userId: 'u' }, (i) => {
          const tracing = { ...span, responseId, inputTokens: 10, usageKnown: false };
          const wrapper: LlmCall = {
            ...span,
            responseId,
            integration: 'openai',
            inputTokens: 1000,
            outputTokens: 500,
            costUsd: 0.004,
            credits: 7,
          };
          i.recordCall(spanFirst ? tracing : wrapper);
          if (!spanFirst) expect(analytics.named('ai_llm_response_received')).toHaveLength(1);
          expect(i.recordCall(spanFirst ? wrapper : tracing)).toBe(spanFirst);
        });
        expect(analytics.response()).toMatchObject({
          llm_call_count: 1,
          total_input_tokens: 1000,
          total_output_tokens: 500,
          total_cost_usd: 0.004,
          total_credits: 7,
        });
        expect(analytics.one('ai_llm_response_received').properties).toMatchObject({
          input_tokens: 1000,
          output_tokens: 500,
          cost_usd: 0.004,
          credits: 7,
        });
      }
    },
  );

  it.each([false, true])(
    'specific hint supersedes an intervening generic app error (finish: %s)',
    async (finish) => {
      const analytics = setup();
      await aiInteraction({ userId: 'u' }, (i) => {
        i.recordCall(span);
        i.hintOutcome('error', 'app_error');
        i.recordCall({
          ...span,
          integration: 'openai',
          ...(finish ? { finishReason: 'length' } : { errorType: 'timeout' }),
        });
      });
      expect(analytics.response()).toMatchObject({
        response_status: finish ? 'incomplete' : 'timeout',
        error_type: finish ? 'length' : 'timeout',
      });
    },
  );

  it.each([false, true])('unmatched events flush once at segment end (pause: %s)', (pause) => {
    const analytics = setup({ emitLlmCalls: true });
    const i = startInteraction({ userId: 'u' });
    i.recordCall({ ...span, inputTokens: 10, costUsd: 0.004 });
    expect(analytics.named('ai_llm_response_received')).toHaveLength(0);
    if (pause) expect(i.pause()).toBeDefined();
    else i.end();
    expect(analytics.one('ai_llm_response_received').properties).toMatchObject({
      input_tokens: 10,
      cost_usd: 0.004,
    });
    i.end();
    expect(analytics.named('ai_llm_response_received')).toHaveLength(1);
  });

  it('keeps later events behind a provisional report until it merges', () => {
    const analytics = setup({ emitLlmCalls: true });
    const i = startInteraction({ userId: 'u' });
    i.recordCall({ ...span, inputTokens: 10, usageKnown: false });
    i.recordCall({
      ...span,
      integration: 'openai',
      responseId: 'second',
      startedAt: 200,
      endedAt: 210,
      inputTokens: 20,
    });
    expect(analytics.named('ai_llm_response_received')).toHaveLength(0);
    i.recordCall({ ...span, integration: 'openai', inputTokens: 1000 });
    expect(
      analytics.named('ai_llm_response_received').map((e) => e.properties.input_tokens),
    ).toEqual([1000, 20]);
    i.end();
    expect(analytics.named('ai_llm_response_received')).toHaveLength(2);
  });
});
