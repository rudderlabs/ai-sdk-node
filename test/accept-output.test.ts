import { describe, expect, it } from 'vitest';
import { aiInteraction, aiTask } from '../src/index.ts';
import { setup } from './helpers.ts';
import type { LlmCall } from '../src/index.ts';

const capped: LlmCall = { provider: 'anthropic', model: 'm', finishReason: 'max_tokens' };
const appError = { status: 'error', errorType: 'app_error' } as const;

describe('acceptOutput', () => {
  const cases: {
    name: string;
    before: LlmCall[];
    accept: boolean;
    after?: LlmCall[];
    end?: typeof appError;
    status: string;
    errorType?: string;
  }[] = [
    {
      name: 'unaccepted cap then app error',
      before: [capped],
      accept: false,
      end: appError,
      status: 'incomplete',
      errorType: 'length',
    },
    {
      name: 'unaccepted cap derived',
      before: [capped],
      accept: false,
      status: 'incomplete',
      errorType: 'length',
    },
    {
      name: 'accepted cap then app error',
      before: [capped],
      accept: true,
      end: appError,
      status: 'error',
      errorType: 'app_error',
    },
    { name: 'accepted cap derived', before: [capped], accept: true, status: 'success' },
    {
      name: 'later cap counts again',
      before: [capped],
      accept: true,
      after: [capped],
      end: appError,
      status: 'incomplete',
      errorType: 'length',
    },
    {
      name: 'later success stays success',
      before: [capped],
      accept: true,
      after: [{ provider: 'anthropic', model: 'm', finishReason: 'end_turn' }],
      status: 'success',
    },
    {
      name: 'content filter is not a cap',
      before: [{ provider: 'openai', model: 'm', finishReason: 'content_filter' }],
      accept: true,
      status: 'error',
      errorType: 'content_filter',
    },
    {
      name: 'provider error is kept',
      before: [{ provider: 'openai', model: 'm', errorType: 'rate_limit', finishReason: 'length' }],
      accept: true,
      end: appError,
      status: 'error',
      errorType: 'rate_limit',
    },
    {
      name: 'accept before any call',
      before: [],
      accept: true,
      after: [capped],
      status: 'incomplete',
      errorType: 'length',
    },
  ];

  it.each(cases)('$name', async (tc) => {
    const analytics = setup();
    await aiInteraction({ userId: 'u' }, (interaction) => {
      for (const c of tc.before) interaction.recordCall(c);
      if (tc.accept) interaction.acceptOutput();
      for (const c of tc.after ?? []) interaction.recordCall(c);
      if (tc.end) interaction.end(tc.end);
    });
    const p = analytics.response();
    expect(p.response_status).toBe(tc.status);
    expect(p.error_type).toBe(tc.errorType);
  });

  it('keeps the call finish_reason', async () => {
    const analytics = setup({ emitLlmCalls: true });
    await aiInteraction({ userId: 'u' }, (interaction) => {
      interaction.recordCall(capped);
      interaction.acceptOutput();
    });
    expect(analytics.named('ai_llm_response_received')[0]!.properties).toMatchObject({
      finish_reason: 'max_tokens',
    });
  });

  it('task that accepts a capped call then throws is an app_error', async () => {
    const analytics = setup();
    await expect(
      aiTask('job', {}, (task) => {
        task.recordCall(capped);
        task.acceptOutput();
        throw new Error('downstream lookup failed');
      }),
    ).rejects.toThrow('downstream lookup failed');
    expect(analytics.response()).toMatchObject({
      response_status: 'error',
      error_type: 'app_error',
    });
  });
});
