// Spec v0.4 server fields: blocked answers, confidence, credits, per-call detail, versions,
// MCP client tool calls and compaction.
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  aiContext,
  aiInteraction,
  aiTask,
  errorTypeForError,
  registerPrice,
  startInteraction,
  statusForError,
  trackAction,
  trackLimitReached,
  trackScore,
  type Confidence,
} from '../src/index.ts';
import { DEFAULT_OUTCOMES } from '../src/core/classify.ts';
import { withCallDetails } from '../src/core/interaction.ts';
import { captureWarnings, setup } from './helpers.ts';

const call = {
  provider: 'openai',
  model: 'gpt-4o-mini',
  inputTokens: 1_000_000,
  outputTokens: 1_000_000,
};

describe('blocked answers', () => {
  it('sends response_status blocked with block_reason', async () => {
    const analytics = setup();
    await aiInteraction({ userId: 'u' }, (i) => {
      i.end({ status: 'blocked', blockReason: 'guardrail' });
    });
    expect(analytics.response()).toMatchObject({
      response_status: 'blocked',
      block_reason: 'guardrail',
    });
    expect(analytics.response()).not.toHaveProperty('error_type');
  });

  it('defaults block_reason to other, and an invalid one becomes other with a warning', async () => {
    const analytics = setup();
    await aiInteraction({ userId: 'u' }, (i) => {
      i.end({ status: 'blocked' });
    });
    const warnings = await captureWarnings(() =>
      aiInteraction({ userId: 'u' }, (i) => {
        i.end({ status: 'blocked', blockReason: 'lunch' as never });
      }),
    );
    expect(analytics.named('ai_response_received').map((e) => e.properties.block_reason)).toEqual([
      'other',
      'other',
    ]);
    expect(warnings.join('\n')).toContain('invalid block reason');
  });

  it('drops block_reason without status blocked', async () => {
    const analytics = setup();
    await aiInteraction({ userId: 'u' }, (i) => {
      i.end({ blockReason: 'policy' });
    });
    expect(analytics.response().response_status).toBe('success');
    expect(analytics.response()).not.toHaveProperty('block_reason');
  });

  it('lists unsupported in the default outcomes', () => {
    expect(DEFAULT_OUTCOMES).toEqual([
      'resolved',
      'partial',
      'unresolved',
      'escalated',
      'unsupported',
      'unclear',
    ]);
  });
});

describe('confidence', () => {
  it('sends the app-set confidence', async () => {
    const analytics = setup();
    await aiInteraction({ userId: 'u' }, (i) => {
      i.setConfidence('high');
    });
    expect(analytics.response().confidence).toBe('high');
  });

  it('drops an invalid confidence with a warning', async () => {
    const analytics = setup();
    const warnings = await captureWarnings(() =>
      aiInteraction({ userId: 'u' }, (i) => {
        i.setConfidence('sure' as Confidence);
      }),
    );
    expect(analytics.response()).not.toHaveProperty('confidence');
    expect(warnings.join('\n')).toContain('invalid confidence');
  });
});

describe('credits', () => {
  it('prices calls with the credits hook, next to USD', async () => {
    const seen: unknown[] = [];
    const analytics = setup({
      emitLlmCalls: true,
      credits: (c) => {
        seen.push(c);
        return c.costUsd === undefined ? undefined : c.costUsd * 100;
      },
    });
    registerPrice('gpt-4o-mini', { inputPerMtok: 1, outputPerMtok: 2 });
    await aiInteraction({ userId: 'u' }, (i) => {
      i.recordCall({ ...call, callPurpose: 'planning' });
    });
    expect(seen).toEqual([
      expect.objectContaining({
        provider: 'openai',
        model: 'gpt-4o-mini',
        inputTokens: 1_000_000,
        outputTokens: 1_000_000,
        costUsd: 3,
        callPurpose: 'planning',
      }),
    ]);
    expect(analytics.one('ai_llm_response_received').properties.credits).toBe(300);
    expect(analytics.response()).toMatchObject({ total_cost_usd: 3, total_credits: 300 });
    expect((analytics.response().usage_breakdown as unknown[])[0]).toMatchObject({
      cost_usd: 3,
      credits: 300,
    });
  });

  it('uses credits set on the call over the hook', async () => {
    const analytics = setup({ credits: () => 1 });
    await aiInteraction({ userId: 'u' }, (i) => {
      i.recordCall({ ...call, credits: 7 });
      i.recordCall({ ...call });
    });
    expect(analytics.response().total_credits).toBe(8);
  });

  it('omits total_credits when a successful call has none', async () => {
    const analytics = setup({ credits: (c) => (c.model === 'a' ? 2 : undefined) });
    await aiInteraction({ userId: 'u' }, (i) => {
      i.recordCall({ ...call, model: 'a' });
      i.recordCall({ ...call, model: 'b' });
    });
    expect(analytics.response()).not.toHaveProperty('total_credits');
    const breakdown = analytics.response().usage_breakdown as Array<Record<string, unknown>>;
    expect(breakdown.map((e) => e.credits)).toEqual([2, undefined]);
  });

  it('never asks the hook for failed or cancelled calls', async () => {
    const analytics = setup({ credits: () => 5 });
    await aiInteraction({ userId: 'u' }, (i) => {
      i.recordCall({ ...call });
      i.recordCall({ ...call, errorType: 'rate_limit' });
      i.recordCall({ ...call, errorType: 'cancelled', credits: 9 });
    });
    expect(analytics.response().total_credits).toBe(14);
  });

  it('reports a throwing or invalid hook and sends no credits', async () => {
    const errors: string[] = [];
    const analytics = setup({
      credits: (c) => {
        if (c.model === 'boom') throw new Error('hook failed');
        return -1;
      },
      onError: (_err, info) => errors.push(info.kind),
    });
    await aiInteraction({ userId: 'u' }, (i) => {
      i.recordCall({ ...call, model: 'boom' });
      i.recordCall({ ...call });
    });
    expect(analytics.response()).not.toHaveProperty('total_credits');
    expect(errors).toContain('user_callback');
  });
});

describe('ai_limit_reached', () => {
  it('is sent by the app with limit_type and the context scope', () => {
    const analytics = setup();
    aiContext({ userId: 'u', accountId: 'acme', agentVersion: 'v7' }, () => {
      trackLimitReached({ limitType: 'credits', feature: 'support_bot' });
    });
    const event = analytics.one('ai_limit_reached');
    expect(event.userId).toBe('u');
    expect(event.properties).toEqual({
      limit_type: 'credits',
      feature: 'support_bot',
      account_id: 'acme',
      agent_version: 'v7',
    });
    expect(event.context.wrapperLibrary).toMatchObject({ integration: 'manual' });
  });

  it('carries the interaction it stopped', () => {
    const analytics = setup();
    trackLimitReached({
      limitType: 'messages',
      userId: 'u',
      interactionId: 'i1',
      conversationId: 'c1',
      surface: 'web',
      variant: 'b',
    });
    expect(analytics.one('ai_limit_reached').properties).toEqual({
      limit_type: 'messages',
      interaction_id: 'i1',
      conversation_id: 'c1',
      surface: 'web',
      variant: 'b',
    });
  });

  it('is dropped with a warning without limit_type', async () => {
    const analytics = setup();
    const warnings = await captureWarnings(() => {
      trackLimitReached({ limitType: '', userId: 'u' });
      trackLimitReached({} as never);
    });
    expect(analytics.named('ai_limit_reached')).toHaveLength(0);
    expect(warnings.join('\n')).toContain('ai_limit_reached dropped');
  });
});

describe('per-call detail', () => {
  it('sends latency, time to first token and the app-set call fields', async () => {
    const analytics = setup({ emitLlmCalls: true });
    const now = Date.now();
    await aiInteraction({ userId: 'u' }, (i) => {
      i.recordCall({
        ...call,
        startedAt: now - 500,
        firstTokenAt: now - 400,
        endedAt: now,
        callPurpose: 'summarize',
        fallbackUsed: true,
        byok: false,
      });
      i.recordCall({ ...call });
    });
    const [first, second] = analytics.named('ai_llm_response_received').map((e) => e.properties);
    expect(first).toMatchObject({
      latency_ms: 500,
      time_to_first_token_ms: 100,
      call_purpose: 'summarize',
      fallback_used: true,
      byok: false,
    });
    // No start time: no latency.
    expect(second).not.toHaveProperty('latency_ms');
    expect(second).not.toHaveProperty('call_purpose');
  });

  describe('first token as the answer TTFT', () => {
    afterEach(() => {
      vi.useRealTimers();
      vi.restoreAllMocks();
    });
    const atStart = () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(1_000_000);
    };

    it('takes the earliest successful call, measured from the interaction start', async () => {
      atStart();
      const analytics = setup();
      await aiInteraction({ userId: 'u' }, (i) => {
        i.recordCall({
          ...call,
          startedAt: 1_000_200,
          firstTokenAt: 1_000_300,
          endedAt: 1_000_400,
        });
        i.recordCall({
          ...call,
          startedAt: 1_000_050,
          firstTokenAt: 1_000_100,
          endedAt: 1_000_150,
        });
      });
      expect(analytics.response().time_to_first_token_ms).toBe(100);
    });

    it.each([
      [
        'before the interaction start',
        { startedAt: 999_800, firstTokenAt: 999_900, endedAt: 999_950 },
      ],
      [
        'of a failed call',
        {
          startedAt: 1_000_000,
          firstTokenAt: 1_000_100,
          endedAt: 1_000_150,
          errorType: 'rate_limit',
        },
      ],
    ])('ignores a first token %s', async (_, timing) => {
      atStart();
      const analytics = setup({ emitLlmCalls: true });
      await aiInteraction({ userId: 'u' }, (i) => {
        i.recordCall({ ...call, ...timing });
      });
      expect(analytics.one('ai_llm_response_received').properties.time_to_first_token_ms).toBe(100);
      expect(analytics.response()).not.toHaveProperty('time_to_first_token_ms');
    });

    it('ignores a call recorded while paused, even with its first token at the resume', () => {
      atStart();
      const analytics = setup();
      const i = startInteraction({ userId: 'u' });
      i.pause();
      vi.setSystemTime(1_001_000);
      i.recordCall({ ...call, startedAt: 1_000_900, firstTokenAt: 1_001_000, endedAt: 1_001_000 });
      i.end();
      expect(analytics.named('ai_response_received').at(-1)?.properties).not.toHaveProperty(
        'time_to_first_token_ms',
      );
    });

    it("keeps a wrapper's own mark when it records the same token in whole milliseconds", () => {
      let now = 1_000_000.25;
      vi.spyOn(Date, 'now').mockImplementation(() => Math.floor(now));
      vi.spyOn(performance, 'now').mockImplementation(() => now - 999_000);
      const analytics = setup();
      const i = startInteraction({ userId: 'u' });
      const startedAt = Date.now();
      now = 1_000_100.75;
      // What a stream observer does on its first chunk, then on finish.
      const firstTokenAt = Date.now();
      i.firstTokenAt();
      now = 1_000_200.75;
      withCallDetails({ firstTokenAt }, () => i.recordCall({ ...call, startedAt }));
      i.end();
      expect(analytics.response().time_to_first_token_ms).toBe(101);
    });

    it('keeps the strictly earliest first token of separate recorded calls', async () => {
      atStart();
      const analytics = setup();
      await aiInteraction({ userId: 'u' }, (i) => {
        for (const [responseId, firstTokenAt] of [
          ['R1', 1_000_100],
          ['R2', 1_000_099],
        ] as const)
          i.recordCall({
            ...call,
            responseId,
            startedAt: 1_000_000,
            firstTokenAt,
            endedAt: 1_000_200,
          });
      });
      expect(analytics.response().time_to_first_token_ms).toBe(99);
    });

    it("drops a call's first token when a tracing report of it fails, leaving the retry's", async () => {
      atStart();
      const analytics = setup();
      await aiInteraction({ userId: 'u' }, (i) => {
        const first = { ...call, responseId: 'R1', startedAt: 1_000_000, endedAt: 1_000_010 };
        i.recordCall({ ...first, firstTokenAt: 1_000_005 });
        i.recordCall({ ...first, integration: 'tracing', errorType: 'timeout' });
        i.recordCall({
          ...call,
          responseId: 'R2',
          startedAt: 1_000_020,
          firstTokenAt: 1_000_030,
          endedAt: 1_000_040,
        });
      });
      // One failed call (the merged twin) and the retry.
      expect(analytics.response()).toMatchObject({
        response_status: 'success',
        llm_call_count: 2,
        usage_breakdown: [{ call_count: 2, error_count: 1 }],
        time_to_first_token_ms: 30,
      });
    });

    it('ignores the first token of a call that ends before it starts', async () => {
      atStart();
      const analytics = setup();
      await aiInteraction({ userId: 'u' }, (i) => {
        i.recordCall({
          ...call,
          startedAt: 1_000_090,
          firstTokenAt: 1_000_030,
          endedAt: 1_000_030,
        });
      });
      expect(analytics.response()).not.toHaveProperty('time_to_first_token_ms');
    });

    it('ignores the first token of a tracing report whose call stays failed', async () => {
      atStart();
      const analytics = setup();
      await aiInteraction({ userId: 'u' }, (i) => {
        const failed = { ...call, responseId: 'R2', startedAt: 1_000_000, endedAt: 1_000_010 };
        i.recordCall({ ...failed, errorType: 'rate_limit' });
        i.recordCall({ ...failed, integration: 'tracing', firstTokenAt: 1_000_005 });
      });
      expect(analytics.response()).toMatchObject({
        response_status: 'error',
        error_type: 'rate_limit',
        llm_call_count: 1,
        usage_breakdown: [{ call_count: 1, error_count: 1 }],
      });
      expect(analytics.response()).not.toHaveProperty('time_to_first_token_ms');
    });

    it('keeps the earlier first token of two reports of one successful call', async () => {
      atStart();
      const analytics = setup();
      await aiInteraction({ userId: 'u' }, (i) => {
        const one = { ...call, responseId: 'R3', startedAt: 1_000_000, endedAt: 1_000_050 };
        i.recordCall({ ...one, integration: 'tracing', firstTokenAt: 1_000_020 });
        i.recordCall({ ...one, firstTokenAt: 1_000_008 });
      });
      expect(analytics.response()).toMatchObject({
        llm_call_count: 1,
        time_to_first_token_ms: 8,
      });
    });
  });

  it('groups usage_breakdown by call_purpose', async () => {
    const analytics = setup();
    await aiInteraction({ userId: 'u' }, (i) => {
      i.recordCall({ ...call, callPurpose: 'planning' });
      i.recordCall({ ...call, callPurpose: 'planning' });
      i.recordCall({ ...call });
    });
    const breakdown = analytics.response().usage_breakdown as Array<Record<string, unknown>>;
    expect(breakdown.map((e) => [e.call_purpose, e.call_count])).toEqual([
      ['planning', 2],
      [undefined, 1],
    ]);
  });
});

describe('agent_version and variant', () => {
  it('scope every event of an interaction, from options or aiContext', async () => {
    const analytics = setup({ emitLlmCalls: true });
    await aiContext({ variant: 'treatment' }, () =>
      aiInteraction({ userId: 'u', agentVersion: '2026-10-29' }, (i) => {
        i.recordCall(call);
      }),
    );
    for (const e of analytics.events)
      expect(e.properties).toMatchObject({ agent_version: '2026-10-29', variant: 'treatment' });
    expect(analytics.events).toHaveLength(3);
  });

  it('scope tasks, actions and scores', async () => {
    const analytics = setup();
    await aiTask('triage', { agentVersion: 'v1', variant: 'a' }, () => undefined);
    trackAction({
      actionType: 'copied_response',
      interactionId: 'i',
      conversationId: 'c',
      userId: 'u',
      agentVersion: 'v1',
      variant: 'a',
    });
    trackScore({
      interactionId: 'i',
      conversationId: 'c',
      userId: 'u',
      evaluationName: 'groundedness',
      scoreValue: 1,
      evaluator: 'human',
      agentVersion: 'v1',
      variant: 'a',
    });
    for (const e of analytics.events)
      expect(e.properties).toMatchObject({ agent_version: 'v1', variant: 'a' });
    expect(analytics.events).toHaveLength(3);
  });
});

describe('declared tool events from MCP client calls', () => {
  it('send mcp_server, result_size_bytes and tool_status denied', async () => {
    const analytics = setup({ eventRules: { tools: { lookup: 'Lookup Done', wipe: 'Wipe' } } });
    await aiInteraction({ userId: 'u' }, (i) => {
      i.recordToolCall(2, [
        { id: 't1', name: 'lookup', mcpServer: 'crm', error: false, result: { rows: ['é'] } },
        { id: 't2', name: 'wipe', error: true, errorType: 'denied' },
      ]);
    });
    expect(analytics.one('Lookup Done').properties).toMatchObject({
      tool_name: 'lookup',
      mcp_server: 'crm',
      tool_status: 'success',
      // {"rows":["é"]}: é is two bytes in UTF-8.
      result_size_bytes: 15,
    });
    const wipe = analytics.one('Wipe').properties;
    expect(wipe.tool_status).toBe('denied');
    expect(wipe).not.toHaveProperty('result_size_bytes');
    expect(wipe).not.toHaveProperty('mcp_server');
  });

  it('measure a string result as its own UTF-8 bytes', async () => {
    const analytics = setup({ eventRules: { tools: { search: 'Searched' } } });
    await aiInteraction({ userId: 'u' }, (i) => {
      i.recordToolCall(1, [{ id: 't1', name: 'search', result: 'héllo' }]);
    });
    expect(analytics.one('Searched').properties.result_size_bytes).toBe(6);
  });
});

describe('compaction', () => {
  it('counts recorded compactions on the answer', async () => {
    const analytics = setup();
    await aiInteraction({ userId: 'u' }, (i) => {
      i.recordCompaction();
      i.recordCompaction(2);
    });
    expect(analytics.response().compaction_count).toBe(3);
    await aiInteraction({ userId: 'u' }, () => undefined);
    expect(analytics.named('ai_response_received')[1]!.properties).not.toHaveProperty(
      'compaction_count',
    );
  });

  it('maps context window errors to context_limit', () => {
    const openai = Object.assign(new Error('too long'), {
      status: 400,
      code: 'context_length_exceeded',
    });
    const anthropic = Object.assign(new Error('400 prompt is too long: 210000 tokens > 200000'), {
      status: 400,
    });
    const bedrock = Object.assign(new Error('Input is too long for requested model.'), {
      name: 'ValidationException',
      $metadata: { httpStatusCode: 400 },
    });
    const google = Object.assign(
      new Error('The input token count (1200000) exceeds the maximum number of tokens allowed'),
      { status: 400 },
    );
    for (const err of [openai, anthropic, bedrock, google]) {
      expect(errorTypeForError(err)).toBe('context_limit');
      expect(statusForError(err)).toBe('error');
    }
    expect(errorTypeForError(Object.assign(new Error('bad'), { status: 400 }))).toBe(
      'invalid_request',
    );
  });
});

const twinCredits = JSON.parse(
  readFileSync(new URL('../spec/fixtures/twin-credits-v0.1.json', import.meta.url), 'utf8'),
) as {
  cases: Array<{
    name: string;
    reports: Array<{
      from_span: boolean;
      input_tokens: number;
      usage_known?: boolean;
      credits?: number;
    }>;
    hook: Record<string, number>;
    input_tokens: number;
    credits?: number;
  }>;
};
it.each(twinCredits.cases)('merges shared twin credits: $name', async (fixture) => {
  const analytics = setup({ credits: (call) => fixture.hook[String(call.inputTokens)] });
  await aiInteraction({ userId: 'u' }, (i) => {
    const now = Date.now();
    for (const report of fixture.reports)
      i.recordCall({
        provider: 'openai',
        model: 'm',
        startedAt: now,
        endedAt: now,
        integration: report.from_span ? 'tracing' : 'openai',
        inputTokens: report.input_tokens,
        usageKnown: report.usage_known,
        credits: report.credits,
      });
  });
  const response = analytics.response();
  expect(response.llm_call_count).toBe(1);
  expect(response.total_input_tokens).toBe(fixture.input_tokens);
  const group = (response.usage_breakdown as Array<Record<string, unknown>>)[0]!;
  if (fixture.credits === undefined) {
    expect(response).not.toHaveProperty('total_credits');
    expect(group).not.toHaveProperty('credits');
  } else {
    expect(response.total_credits).toBe(fixture.credits);
    expect(group.credits).toBe(fixture.credits);
  }
});

it('drops an in-flight call when its credit hook ends the interaction', async () => {
  const analytics = setup({
    credits: () => {
      active!.end();
      return 2;
    },
  });
  let active: Parameters<Parameters<typeof aiInteraction>[1]>[0] | undefined;
  await aiInteraction({ userId: 'u' }, (i) => {
    active = i;
    expect(i.recordCall({ provider: 'openai', model: 'm' })).toBe(false);
    expect(i.callCount).toBe(0);
  });
  expect(analytics.response().llm_call_count).toBe(0);
});

const contextErrors = JSON.parse(
  readFileSync(new URL('../spec/fixtures/context-errors-v0.1.json', import.meta.url), 'utf8'),
) as {
  cases: Array<{ name: string; status: number; code?: string; message: string; expected: string }>;
};
it.each(contextErrors.cases)('classifies shared context signal: $name', (fixture) => {
  const error = Object.assign(new Error(fixture.message), {
    status: fixture.status,
    code: fixture.code,
  });
  expect(errorTypeForError(error)).toBe(fixture.expected);
});

it('deduplicates a response recorded reentrantly by the credit hook and keeps its agent', async () => {
  let active: Parameters<Parameters<typeof aiInteraction>[1]>[0] | undefined;
  const analytics = setup({
    credits: () => {
      active!.recordCall({ provider: 'openai', model: 'm', responseId: 'same', credits: 0 });
      return 2;
    },
  });
  await aiInteraction({ userId: 'u' }, (i) => {
    active = i;
    expect(
      i.recordCall({ provider: 'openai', model: 'm', responseId: 'same', agentName: 'planner' }),
    ).toBe(false);
  });
  expect(analytics.response()).toMatchObject({
    llm_call_count: 1,
    total_credits: 0,
    usage_breakdown: [expect.objectContaining({ agent_name: 'planner' })],
  });
});

it.each(['openai', 'tracing'] as const)(
  'deduplicates a twin recorded reentrantly by the credit hook: outer %s',
  async (integration) => {
    let active: Parameters<Parameters<typeof aiInteraction>[1]>[0] | undefined;
    let hookCalls = 0;
    const startedAt = Date.now();
    const analytics = setup({
      emitLlmCalls: true,
      credits: (call) => {
        hookCalls++;
        const inner = integration === 'openai' ? 'tracing' : 'openai';
        const inputTokens = inner === 'openai' ? 10 : 1;
        expect(
          active!.recordCall({
            provider: 'openai',
            model: 'm',
            integration: inner,
            startedAt,
            endedAt: startedAt,
            inputTokens,
            credits: inputTokens / 5,
          }),
        ).toBe(true);
        return call.inputTokens / 5;
      },
    });
    await aiInteraction({ userId: 'u' }, (i) => {
      active = i;
      expect(
        i.recordCall({
          provider: 'openai',
          model: 'm',
          integration,
          startedAt,
          endedAt: startedAt,
          inputTokens: integration === 'openai' ? 10 : 1,
        }),
      ).toBe(integration === 'openai');
    });
    expect(hookCalls).toBe(1);
    expect(analytics.named('ai_llm_response_received')).toHaveLength(1);
    const explicitCredits = integration === 'openai' ? 0.2 : 2;
    expect(analytics.response()).toMatchObject({
      llm_call_count: 1,
      total_input_tokens: 10,
      total_tokens: 10,
      total_credits: explicitCredits,
      usage_breakdown: [
        expect.objectContaining({ call_count: 1, input_tokens: 10, credits: explicitCredits }),
      ],
    });
  },
);

describe('review regressions', () => {
  it('classifies statusless context codes and preserves HTTP precedence', () => {
    expect(errorTypeForError({ code: 'context_window_exceeded' })).toBe('context_limit');
    expect(errorTypeForError({ code: 'context_window_exceeded', status: 500 })).toBe('api_error');
    expect(errorTypeForError({ code: 'context_window_exceeded', status: 401 })).toBe('auth_error');
  });
  it.each([-1, NaN, Infinity])('reports invalid credits %s', async (value) => {
    const errors: unknown[] = [];
    const analytics = setup({
      credits: () => value,
      onError: (e) => {
        errors.push(e);
      },
    });
    await aiInteraction({ userId: 'u' }, (i) => {
      i.recordCall(call);
    });
    expect(errors).toHaveLength(1);
    expect(analytics.response()).not.toHaveProperty('total_credits');
  });
  it('retains rule fields unless observed tool metadata overrides them', async () => {
    const analytics = setup({
      eventRules: {
        tools: {
          lookup: {
            event: 'Lookup',
            properties: () => ({ mcp_server: 'custom', result_size_bytes: 99 }),
          },
        },
      },
    });
    await aiInteraction({ userId: 'u' }, (i) => {
      i.recordToolCall(1, [{ name: 'lookup', error: false }]);
      i.recordToolCall(1, [{ name: 'lookup', error: false, mcpServer: 'sdk', result: null }]);
    });
    expect(analytics.named('Lookup').map((e) => e.properties)).toMatchObject([
      { mcp_server: 'custom', result_size_bytes: 99 },
      { mcp_server: 'sdk', result_size_bytes: 4 },
    ]);
  });
  it('keeps finite huge credits and omits overflowing totals', async () => {
    const analytics = setup();
    await aiInteraction({ userId: 'u' }, (i) => {
      i.recordCall({ ...call, credits: 1e308 });
    });
    expect(analytics.response().total_credits).toBe(1e308);
    const overflow = setup();
    await aiInteraction({ userId: 'u' }, (i) => {
      i.recordCall({ ...call, credits: 1e308 });
      i.recordCall({ ...call, credits: 1e308 });
    });
    expect(overflow.response()).not.toHaveProperty('total_credits');
  });
});

describe('second review regressions', () => {
  it.each([
    [NaN, 100],
    [Infinity, 100],
    [-Infinity, 100],
    [0, NaN],
    [0, Infinity],
    [0, -Infinity],
    [-1e308, 1e308],
  ])('omits non-finite call timing (%s, %s)', async (startedAt, endedAt) => {
    const analytics = setup({ emitLlmCalls: true });
    await aiInteraction({ userId: 'u' }, (i) => {
      i.recordCall({ ...call, startedAt, endedAt, firstTokenAt: 0 });
    });
    const detail = analytics.one('ai_llm_response_received').properties;
    expect(detail).not.toHaveProperty('latency_ms');
    expect(detail).not.toHaveProperty('time_to_first_token_ms');
  });

  it('merges a wrapper into a span with the same response ID', async () => {
    const analytics = setup({
      emitLlmCalls: true,
      credits: (c) => (c.callPurpose === 'planning' ? 7 : undefined),
    });
    await aiInteraction({ userId: 'u' }, (i) => {
      expect(i.recordCall({ ...call, integration: 'tracing', responseId: 'shared' })).toBe(true);
      expect(
        i.recordCall({
          ...call,
          integration: 'openai',
          responseId: 'shared',
          callPurpose: 'planning',
          byok: true,
        }),
      ).toBe(true);
      expect(
        i.recordCall({
          ...call,
          integration: 'openai',
          responseId: 'shared',
          callPurpose: 'planning',
        }),
      ).toBe(false);
    });
    expect(analytics.named('ai_llm_response_received')).toHaveLength(1);
    expect(analytics.response()).toMatchObject({
      llm_call_count: 1,
      total_credits: 7,
      usage_breakdown: [expect.objectContaining({ call_purpose: 'planning', credits: 7 })],
    });
  });

  it('retains metadata from an outer report of a nested wrapper', async () => {
    const analytics = setup({ credits: (c) => (c.callPurpose === 'answer' ? 3 : undefined) });
    await aiInteraction({ userId: 'u' }, (i) => {
      i.recordCall({ ...call, integration: 'openai', responseId: 'nested' });
      i.recordCall({
        ...call,
        integration: 'openai',
        responseId: 'nested',
        callPurpose: 'answer',
        byok: true,
      });
    });
    expect(analytics.response()).toMatchObject({
      llm_call_count: 1,
      total_credits: 3,
      usage_breakdown: [expect.objectContaining({ call_purpose: 'answer', credits: 3 })],
    });
  });
});

it('drops stale credits when duplicate enrichment reprices the retained report', async () => {
  const analytics = setup({ credits: (c) => (c.callPurpose ? undefined : 7) });
  await aiInteraction({ userId: 'u' }, (i) => {
    i.recordCall({ ...call, responseId: 'same' });
    i.recordCall({ ...call, responseId: 'same', callPurpose: 'answer' });
  });
  expect(analytics.response()).not.toHaveProperty('total_credits');
});

it('keeps a context limit wrapped in an HTTP 500 body as api_error', () => {
  expect(
    errorTypeForError({ status: 500, body: { error: { message: 'prompt is too long' } } }),
  ).toBe('api_error');
});

describe('same-response enrichment', () => {
  const same = { ...call, inputTokens: 10, outputTokens: 10, responseId: 'r1' };

  it('reprices when a duplicate supplies the agent name', async () => {
    const analytics = setup({ credits: (c) => (c.agentName === 'planner' ? 4 : undefined) });
    await aiInteraction({ userId: 'u' }, (i) => {
      i.recordCall(same);
      i.recordCall({ ...same, agentName: 'planner' });
    });
    expect(analytics.response()).toMatchObject({ llm_call_count: 1, total_credits: 4 });
  });

  it('prices from the merged metadata of the retained report', async () => {
    const analytics = setup({
      credits: (c) => (c.callPurpose === 'answer' ? (c.byok ? 0 : 7) : undefined),
    });
    await aiInteraction({ userId: 'u' }, (i) => {
      i.recordCall({ ...same, callPurpose: 'answer' });
      i.recordCall({ ...same, byok: true });
    });
    expect(analytics.response()).toMatchObject({ llm_call_count: 1, total_credits: 0 });
  });

  it.each([undefined, 1])(
    'keeps explicit credits when metadata enriches (hook %s)',
    async (hook) => {
      const analytics = setup(hook === undefined ? {} : { credits: () => 1 });
      await aiInteraction({ userId: 'u' }, (i) => {
        i.recordCall({ ...same, credits: 7 });
        i.recordCall({ ...same, callPurpose: 'answer' });
      });
      expect(analytics.response()).toMatchObject({ llm_call_count: 1, total_credits: 7 });
    },
  );
});

describe('same-response twins and enrichment', () => {
  it('keeps the retained usage when pricing a metadata-only repeat', async () => {
    const analytics = setup({ credits: (c) => c.inputTokens });
    await aiInteraction({ userId: 'u' }, (i) => {
      i.recordCall({ provider: 'openai', model: 'm', responseId: 'r', inputTokens: 100 });
      i.recordCall({ provider: 'openai', model: 'm', responseId: 'r', agentName: 'planner' });
    });
    expect(analytics.response()).toMatchObject({ llm_call_count: 1, total_credits: 100 });
  });

  it('keeps the credits when a repeat enriching the call reports unknown usage', async () => {
    const analytics = setup({ credits: (c) => c.inputTokens });
    await aiInteraction({ userId: 'u' }, (i) => {
      i.recordCall({ provider: 'openai', model: 'm', responseId: 'r', inputTokens: 100 });
      i.recordCall({
        provider: 'openai',
        model: 'm',
        responseId: 'r',
        agentName: 'planner',
        usageKnown: false,
      });
    });
    expect(analytics.response()).toMatchObject({ total_credits: 100 });
  });

  it.each([true, false])(
    'keeps explicit credits adopted from a wrapper through a later enrichment (span first: %s)',
    async (spanFirst) => {
      const analytics = setup({ credits: (c) => c.inputTokens });
      await aiInteraction({ userId: 'u' }, (i) => {
        const base = { provider: 'openai', model: 'm', responseId: 'r', inputTokens: 10 };
        const span = { ...base, integration: 'tracing' as const };
        const wrapper = { ...base, integration: 'openai' as const, credits: 7 };
        i.recordCall(spanFirst ? span : wrapper);
        i.recordCall(spanFirst ? wrapper : span);
        i.recordCall({ ...base, agentName: 'planner' });
      });
      expect(analytics.response()).toMatchObject({ llm_call_count: 1, total_credits: 7 });
    },
  );

  it.each([
    ['1-token span, wrapper 10 tokens', { inputTokens: 1 }, { inputTokens: 10 }, 10],
    ['unknown-usage span', { usageKnown: false }, { inputTokens: 10 }, 10],
    ['explicit-credit span', { inputTokens: 1, credits: 99 }, { inputTokens: 10 }, 99],
  ])(
    'prices a span-first twin using wrapper usage unless credits are explicit (%s)',
    async (_n, span, wrapper, credits) => {
      const analytics = setup({ credits: (c) => c.inputTokens });
      await aiInteraction({ userId: 'u' }, (i) => {
        const base = { provider: 'openai', model: 'm', responseId: 'r' };
        i.recordCall({ ...base, integration: 'tracing', ...span });
        i.recordCall({ ...base, integration: 'openai', ...wrapper });
      });
      expect(analytics.response()).toMatchObject({ llm_call_count: 1, total_credits: credits });
    },
  );

  it.each(['span first', 'wrapper first'])(
    'lets the wrapper own the usage of a response-ID twin (%s)',
    async (order) => {
      const analytics = setup();
      await aiInteraction({ userId: 'u' }, (i) => {
        const base = { provider: 'openai', model: 'm', responseId: 'r' };
        const span = { ...base, integration: 'tracing' as const, inputTokens: 62 };
        const wrapper = { ...base, integration: 'openai' as const, inputTokens: 61 };
        if (order === 'span first') {
          i.recordCall(span);
          i.recordCall(wrapper);
        } else {
          i.recordCall(wrapper);
          i.recordCall(span);
        }
      });
      expect(analytics.response()).toMatchObject({ llm_call_count: 1, total_input_tokens: 61 });
    },
  );
});
