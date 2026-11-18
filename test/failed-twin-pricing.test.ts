import { describe, expect, it, vi } from 'vitest';
import { registerPrice, startInteraction, type LlmCall } from '../src/index.ts';
import { setup } from './helpers.ts';

describe.each(['api_error', 'timeout', 'rate_limit', 'cancelled'])(
  'failed twin pricing: %s',
  (errorType) => {
    for (const spanFirst of [false, true])
      for (const usageKnown of [false, true])
        for (const responseId of [undefined, 'shared-response']) {
          it.each(['neither', 'wrapper', 'span'] as const)(
            `reported amounts from %s, spanFirst=${spanFirst}, usageKnown=${usageKnown}, responseId=${responseId}`,
            (reportedBy) => {
              const hook = vi.fn(() => 7);
              const a = setup({ emitLlmCalls: true, credits: hook });
              registerPrice('gpt-4o', { inputPerMtok: 1_000_000, outputPerMtok: 0 });
              const i = startInteraction({ userId: 'u' });
              const common = {
                provider: 'openai',
                model: 'gpt-4o',
                startedAt: 100,
                endedAt: 110,
                responseId,
              };
              const amounts = { costUsd: 0.25, credits: 3 };
              const span: LlmCall = {
                ...common,
                integration: 'tracing',
                inputTokens: 10,
                outputTokens: 2,
                ...(reportedBy === 'span' ? amounts : {}),
              };
              const wrapper: LlmCall = {
                ...common,
                integration: 'openai',
                errorType,
                usageKnown,
                ...(usageKnown ? { inputTokens: 10, outputTokens: 2 } : {}),
                ...(reportedBy === 'wrapper' ? amounts : {}),
              };
              i.recordCall(spanFirst ? span : wrapper);
              i.recordCall(spanFirst ? wrapper : span);
              i.end();
              const response = a.response();
              const call = a.one('ai_llm_response_received').properties;
              expect(response).toMatchObject({ llm_call_count: 1, error_type: errorType });
              expect(call.error_type).toBe(errorType);
              if (reportedBy === 'neither') {
                expect(call).not.toHaveProperty('cost_usd');
                expect(call).not.toHaveProperty('credits');
                expect(response).not.toHaveProperty('total_cost_usd');
                expect(response).not.toHaveProperty('total_credits');
              } else {
                // A wrapper with known usage emits before a later span supplies reported amounts.
                if (spanFirst || !usageKnown || reportedBy === 'wrapper')
                  expect(call).toMatchObject({ cost_usd: 0.25, credits: 3 });
                expect(response).toMatchObject({ total_cost_usd: 0.25, total_credits: 3 });
              }
              if (!spanFirst) expect(hook).not.toHaveBeenCalled();
            },
          );
        }
  },
);

// A call reported while pause is delivering its segment is carried in pending_calls.
describe.each(['api_error', 'timeout', 'rate_limit', 'cancelled'])(
  'restored failed twin pricing: %s',
  (errorType) => {
    for (const spanFirst of [false, true])
      it.each([false, true])(`reported=%s, spanFirst=${spanFirst}`, (reported) => {
        const a = setup({ emitLlmCalls: true, credits: () => 7 });
        registerPrice('gpt-4o', { inputPerMtok: 1_000_000, outputPerMtok: 0 });
        const original = startInteraction({ userId: 'u' });
        const common = {
          provider: 'openai',
          model: 'gpt-4o',
          startedAt: 100,
          endedAt: 110,
          responseId: 'pending',
        };
        const span: LlmCall = {
          ...common,
          integration: 'tracing',
          inputTokens: 10,
          outputTokens: 2,
          ...(reported ? { costUsd: 0.25, credits: 3 } : {}),
        };
        const wrapper: LlmCall = {
          ...common,
          integration: 'openai',
          errorType,
          usageKnown: false,
          ...(reported ? { costUsd: 0.25, credits: 3 } : {}),
        };
        const track = a.track.bind(a);
        a.track = (message) => {
          track(message);
          if (message.properties?.response_status === 'paused')
            original.recordCall(spanFirst ? span : wrapper);
        };
        const snapshot = original.pause();
        a.track = track;
        const i = startInteraction({ resume: JSON.parse(JSON.stringify(snapshot)) });
        i.recordCall(spanFirst ? wrapper : span);
        i.end();
        const response = a.named('ai_response_received').at(-1)!.properties;
        const call = a.one('ai_llm_response_received').properties;
        expect(response).toMatchObject({ llm_call_count: 1, error_type: errorType });
        if (reported) {
          expect(response).toMatchObject({ total_cost_usd: 0.25, total_credits: 3 });
          expect(call).toMatchObject({ cost_usd: 0.25, credits: 3 });
        } else {
          expect(response).not.toHaveProperty('total_cost_usd');
          expect(response).not.toHaveProperty('total_credits');
          expect(call).not.toHaveProperty('cost_usd');
          expect(call).not.toHaveProperty('credits');
        }
      });
  },
);
