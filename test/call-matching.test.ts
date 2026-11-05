import { describe, expect, it } from 'vitest';
import { aiInteraction, startInteraction, type LlmCall } from '../src/index.ts';
import { setup } from './helpers.ts';

const span: LlmCall = {
  provider: 'openai',
  model: 'gpt-4.1',
  integration: 'tracing',
  startedAt: 100,
  endedAt: 110,
};

describe('call matching', () => {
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
          ).toBe(false);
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
      expect(i.recordCall(wrapper)).toBe(false);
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
          expect(i.recordCall(spanFirst ? wrapper : tracing)).toBe(false);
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
