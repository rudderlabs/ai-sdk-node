// Spec v0.4 core behaviour: statuses, pause reasons, surface, attachments, cost detail, scores.
import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import {
  aiContext,
  aiInteraction,
  aiTask,
  configure,
  estimateCost,
  flush,
  registerPrice,
  SPEC_VERSION,
  statusForError,
  trackAction,
  trackScore,
  type ActionType,
  type Surface,
} from '../src/index.ts';
import { normalizeServiceTier } from '../src/core/provider-normalization.ts';
import { aiContextMiddleware, withAiContext } from '../src/middleware/index.ts';
import { activeTraceparent, mcpMeta } from '../src/internal/mcp-meta.ts';
import { fitProperties, MAX_PROPERTIES_BYTES } from '../src/core/emit.ts';
import { captureWarnings, setup } from './helpers.ts';

describe('spec version', () => {
  it('sends specVersion 0.4.0', async () => {
    const analytics = setup();
    await aiInteraction({ userId: 'u' }, () => undefined);
    expect(SPEC_VERSION).toBe('0.4.0');
    expect(analytics.one('ai_response_received').context.wrapperLibrary).toMatchObject({
      specVersion: '0.4.0',
    });
  });
});

describe('response status', () => {
  const call = (finishReason: string) => ({
    provider: 'openai',
    model: 'gpt-4o-mini',
    inputTokens: 5,
    outputTokens: 5,
    finishReason,
  });

  it.each(['length', 'max_tokens'])(
    'is incomplete with error_type length when the last answer hit the output-token limit (%s)',
    async (finishReason) => {
      const analytics = setup();
      await aiInteraction({ userId: 'u' }, (i) => {
        i.recordCall(call(finishReason));
      });
      expect(analytics.response()).toMatchObject({
        response_status: 'incomplete',
        error_type: 'length',
        finish_reason: finishReason,
      });
    },
  );

  it('is an error with error_type content_filter when the last answer was filtered', async () => {
    const analytics = setup();
    await aiInteraction({ userId: 'u' }, (i) => {
      i.recordCall(call('content_filter'));
    });
    expect(analytics.response()).toMatchObject({
      response_status: 'error',
      error_type: 'content_filter',
    });
  });

  it('succeeds when a later call finished normally', async () => {
    const analytics = setup();
    await aiInteraction({ userId: 'u' }, (i) => {
      i.recordCall(call('length'));
      i.recordCall(call('stop'));
    });
    expect(analytics.response().response_status).toBe('success');
    expect(analytics.response()).not.toHaveProperty('error_type');
  });

  it('maps caps to incomplete', () => {
    expect(statusForError({ name: 'MaxTurnsExceededError' })).toBe('incomplete');
    expect(statusForError({ name: 'LengthFinishReasonError' })).toBe('incomplete');
    expect(statusForError({ name: 'ContentFilterFinishReasonError' })).toBe('error');
  });

  it('accepts incomplete from end()', async () => {
    const analytics = setup();
    await aiInteraction({ userId: 'u' }, (i) => {
      i.end({ status: 'incomplete', errorType: 'max_budget_usd' });
    });
    expect(analytics.response()).toMatchObject({
      response_status: 'incomplete',
      error_type: 'max_budget_usd',
    });
  });
});

describe('pause_reason', () => {
  it('is sent with paused', async () => {
    const analytics = setup();
    await aiInteraction({ userId: 'u' }, (i) => {
      i.end({ status: 'paused', pauseReason: 'approval' });
    });
    expect(analytics.response()).toMatchObject({
      response_status: 'paused',
      pause_reason: 'approval',
    });
  });

  it('defaults to other, and an invalid one becomes other with a warning', async () => {
    const analytics = setup();
    await aiInteraction({ userId: 'u' }, (i) => {
      i.end({ status: 'paused' });
    });
    const warnings = await captureWarnings(() =>
      aiInteraction({ userId: 'u' }, (i) => {
        i.end({ status: 'paused', pauseReason: 'lunch' as never });
      }),
    );
    expect(analytics.named('ai_response_received').map((e) => e.properties.pause_reason)).toEqual([
      'other',
      'other',
    ]);
    expect(warnings.join('\n')).toContain('invalid pause reason');
  });

  it('comes from a hint, and is never sent without paused', async () => {
    const analytics = setup();
    await aiInteraction({ userId: 'u' }, (i) => {
      i.hintOutcome('paused', undefined, 'human_input');
    });
    await aiInteraction({ userId: 'u' }, (i) => {
      i.end({ status: 'success', pauseReason: 'approval' });
    });
    const [paused, ok] = analytics.named('ai_response_received');
    expect(paused!.properties).toMatchObject({
      response_status: 'paused',
      pause_reason: 'human_input',
    });
    expect(ok!.properties).not.toHaveProperty('pause_reason');
  });

  it('drops a customer pause_reason, surface or source', async () => {
    const analytics = setup();
    await aiInteraction({ userId: 'u' }, (i) => {
      i.end({
        extraProperties: {
          pause_reason: 'approval',
          surface: 'web',
          source: 'client',
          client_disconnected: true,
          attachment_count: 3,
          attachment_types: ['image'],
          trigger_event_id: 'e',
          plan: 'pro',
        },
      });
    });
    expect(analytics.response()).toMatchObject({ plan: 'pro' });
    for (const key of [
      'pause_reason',
      'surface',
      'source',
      'client_disconnected',
      'attachment_count',
      'attachment_types',
      'trigger_event_id',
    ])
      expect(analytics.response()).not.toHaveProperty(key);
  });
});

describe('surface', () => {
  it('is on every ai_* event of the interaction, from options or the context', async () => {
    const analytics = setup({
      emitLlmCalls: true,
      eventRules: { tools: { create_ticket: 'ticket_created' } },
      classifier: { classify: () => ({ intent: 'x', outcome: 'resolved' }) },
    });
    await aiContext({ surface: 'slack' }, () =>
      aiInteraction({ userId: 'u', promptText: 'hi' }, (i) => {
        i.recordCall({ provider: 'openai', model: 'm', inputTokens: 1, outputTokens: 1 });
        i.recordToolCall(1, [{ id: 't1', name: 'create_ticket', error: false }]);
        i.end({ responseText: 'done' });
        trackAction({
          actionType: 'copied_response',
          interactionId: i.id,
          conversationId: i.conversationId,
        });
        trackScore({
          interactionId: i.id,
          conversationId: i.conversationId,
          evaluationName: 'helpfulness',
          scoreValue: 1,
          evaluator: 'human',
        });
      }),
    );
    await flush();
    expect(analytics.names()).toEqual([
      'ai_user_prompt_created',
      'ai_llm_response_received',
      'ticket_created',
      'ai_response_received',
      'ai_user_action',
      'ai_interaction_scored',
      'ai_interaction_classified',
    ]);
    for (const e of analytics.events) expect(e.properties.surface, e.event).toBe('slack');
  });

  it('prefers the interaction option and drops an invalid value with a warning', async () => {
    const analytics = setup();
    await aiContext({ surface: 'web' }, () =>
      aiInteraction({ userId: 'u', surface: 'ide' }, () => undefined),
    );
    const warnings = await captureWarnings(() =>
      aiInteraction({ userId: 'u', surface: 'fax' as Surface }, () => undefined),
    );
    const [ide, none] = analytics.named('ai_response_received');
    expect(ide!.properties.surface).toBe('ide');
    expect(none!.properties).not.toHaveProperty('surface');
    expect(warnings.join('\n')).toContain('invalid surface');
  });
});

describe('prompt attachments and trigger_event_id', () => {
  it('sends the attachment count and deduped kinds, unknown kinds as file', async () => {
    const analytics = setup();
    await aiInteraction(
      {
        userId: 'u',
        attachmentCount: 4,
        attachmentTypes: ['image', 'PDF', 'image', 'spreadsheet', 'docx'],
      },
      () => undefined,
    );
    expect(analytics.one('ai_user_prompt_created').properties).toMatchObject({
      attachment_count: 4,
      attachment_types: ['image', 'pdf', 'file'],
    });
    expect(analytics.response()).not.toHaveProperty('attachment_count');
  });

  it('keeps a zero count and leaves out invalid ones', async () => {
    const analytics = setup();
    await aiInteraction({ userId: 'u', attachmentCount: 0 }, () => undefined);
    await aiInteraction({ userId: 'u', attachmentCount: -2, attachmentTypes: [] }, () => undefined);
    const [zero, invalid] = analytics.named('ai_user_prompt_created');
    expect(zero!.properties.attachment_count).toBe(0);
    expect(invalid!.properties).not.toHaveProperty('attachment_count');
    expect(invalid!.properties).not.toHaveProperty('attachment_types');
  });

  it('sends trigger_event_id on a task started by an MCP event', async () => {
    const analytics = setup();
    await aiTask(
      'triage',
      { triggerSource: 'mcp_event', triggerEventId: 'evt_1', flush: false },
      () => undefined,
    );
    expect(analytics.response()).toMatchObject({
      trigger_source: 'mcp_event',
      trigger_event_id: 'evt_1',
    });
  });
});

describe('client_disconnected', () => {
  it('is true when a bound stream is cancelled before it finishes', async () => {
    const analytics = setup();
    let body: ReadableStream<string> | undefined;
    await aiInteraction({ userId: 'u' }, (i) => {
      body = i.bind(
        new ReadableStream<string>({
          pull: (c) => {
            c.enqueue('chunk');
          },
        }),
      );
    });
    const reader = body!.getReader();
    await reader.read();
    await reader.cancel();
    expect(analytics.response()).toMatchObject({
      response_status: 'cancelled',
      client_disconnected: true,
    });
  });

  it('is true when the consumer stops iterating a bound iterable early', async () => {
    const analytics = setup();
    let stream: AsyncGenerator<number> | undefined;
    await aiInteraction({ userId: 'u' }, (i) => {
      stream = i.bind(
        (async function* () {
          yield 1;
          yield 2;
        })(),
      );
    });
    for await (const _ of stream!) break;
    expect(analytics.response().client_disconnected).toBe(true);
  });

  it('is absent when the answer finished, and can be set from end()', async () => {
    const analytics = setup();
    await aiInteraction({ userId: 'u' }, () => undefined);
    await aiInteraction({ userId: 'u' }, (i) => {
      i.end({ clientDisconnected: true });
    });
    const [done, gone] = analytics.named('ai_response_received');
    expect(done!.properties).not.toHaveProperty('client_disconnected');
    expect(gone!.properties.client_disconnected).toBe(true);
  });

  it('comes from the Express middleware when the response closed unfinished', async () => {
    const analytics = setup();
    const res = Object.assign(new EventEmitter(), { writableFinished: false });
    const req = { headers: {} };
    let done!: Promise<unknown>;
    aiContextMiddleware()(req, res, () => {
      done = aiInteraction({ userId: 'u' }, async () => {
        res.emit('close');
        await Promise.resolve();
      });
    });
    await done;
    expect(analytics.response().client_disconnected).toBe(true);
  });

  it('comes from withAiContext when the request signal aborted', async () => {
    const analytics = setup();
    const controller = new AbortController();
    const handler = withAiContext((_request: Request) =>
      aiInteraction({ userId: 'u' }, () => {
        controller.abort();
      }),
    );
    await handler(new Request('http://localhost/', { signal: controller.signal }));
    expect(analytics.response().client_disconnected).toBe(true);
  });
});

describe('ai_user_action', () => {
  it.each(['accepted', 'rejected', 'edited', 'clicked_through'] as ActionType[])(
    'accepts %s without a warning',
    async (actionType) => {
      const analytics = setup();
      const warnings = await captureWarnings(() =>
        trackAction({ actionType, interactionId: 'i', conversationId: 'c', surface: 'web' }),
      );
      expect(warnings).toEqual([]);
      expect(analytics.one('ai_user_action').properties).toEqual({
        conversation_id: 'c',
        interaction_id: 'i',
        surface: 'web',
        action_type: actionType,
      });
    },
  );

  it('keeps card_kind and target_type strings, drops invalid ones', async () => {
    const analytics = setup();
    await captureWarnings(() => {
      trackAction({
        actionType: 'clicked_through',
        interactionId: 'i',
        conversationId: 'c',
        actionDetails: { card_kind: 'source_card', target_type: 'doc' },
      });
      trackAction({
        actionType: 'clicked_through',
        interactionId: 'i',
        conversationId: 'c',
        actionDetails: { card_kind: '', target_type: 7 },
      });
    });
    const [ok, bad] = analytics.named('ai_user_action');
    expect(ok!.properties.action_details).toEqual({ card_kind: 'source_card', target_type: 'doc' });
    expect(bad!.properties).not.toHaveProperty('action_details');
  });

  it('sends nothing with serverFeedback off, and never a source', async () => {
    const analytics = setup({ serverFeedback: false });
    trackAction({ actionType: 'feedback_given', interactionId: 'i', conversationId: 'c' });
    expect(analytics.events).toEqual([]);
    configure({ serverFeedback: true });
    trackAction({ actionType: 'feedback_given', interactionId: 'i', conversationId: 'c' });
    expect(analytics.one('ai_user_action').properties).not.toHaveProperty('source');
  });
});

describe('declared tool rules', () => {
  it('reject mcp_ event names like ai_ ones', () => {
    expect(() => configure({ eventRules: { tools: { t: 'mcp_tool_called' } } })).toThrow(
      /ai_ or mcp_ are reserved/,
    );
  });
});

describe('outcomes', () => {
  it('include escalated by default', async () => {
    const analytics = setup({
      classifier: { classify: () => ({ intent: 'refund', outcome: 'escalated' }) },
    });
    await aiInteraction({ userId: 'u', promptText: 'refund' }, (i) => {
      i.end({ responseText: 'passing you to a person' });
    });
    await flush();
    expect(analytics.one('ai_interaction_classified').properties.outcome).toBe('escalated');
  });
});

describe('trackScore', () => {
  it('sends ai_interaction_scored with the score fields', async () => {
    const analytics = setup();
    aiContext({ accountId: 'acme', feature: 'support_bot' }, () =>
      trackScore({
        interactionId: 'i',
        conversationId: 'c',
        evaluationName: 'groundedness',
        scoreValue: 0.82,
        scoreLabel: 'pass',
        evaluator: 'model',
        sampled: true,
        trigger: 'user',
        userId: 'u',
      }),
    );
    expect(analytics.one('ai_interaction_scored')).toMatchObject({
      userId: 'u',
      properties: {
        conversation_id: 'c',
        interaction_id: 'i',
        feature: 'support_bot',
        account_id: 'acme',
        trigger: 'user',
        evaluation_name: 'groundedness',
        score_value: 0.82,
        score_label: 'pass',
        evaluator: 'model',
        sampled: true,
      },
    });
  });

  it('drops a score without ids, name, evaluator or value, with a warning', async () => {
    const analytics = setup();
    const base = { interactionId: 'i', conversationId: 'c', evaluator: 'code' as const };
    const warnings = await captureWarnings(() => {
      trackScore({ ...base, interactionId: '', evaluationName: 'x', scoreValue: 1 });
      trackScore({ ...base, evaluationName: '', scoreValue: 1 });
      trackScore({ ...base, evaluator: 'robot' as never, evaluationName: 'x', scoreValue: 1 });
      trackScore({ ...base, evaluationName: 'x', scoreValue: Number.NaN });
    });
    expect(analytics.events).toEqual([]);
    expect(warnings).toHaveLength(4);
  });

  it('sends the explanation only with content capture, masked and capped at 280', async () => {
    const off = setup();
    const score = {
      interactionId: 'i',
      conversationId: 'c',
      evaluationName: 'policy',
      scoreLabel: 'fail',
      evaluator: 'model' as const,
      explanation: `Mentions jane@example.com ${'x'.repeat(400)}`,
    };
    trackScore(score);
    expect(off.one('ai_interaction_scored').properties).not.toHaveProperty('explanation');
    const on = setup({ captureContent: true });
    trackScore(score);
    const explanation = on.one('ai_interaction_scored').properties.explanation as string;
    expect(explanation.startsWith('Mentions [email] ')).toBe(true);
    expect(Array.from(explanation)).toHaveLength(280);
  });
});

describe('evaluator', () => {
  it('scores successful answers after the answer, with the interaction ids and trigger', async () => {
    const turns: unknown[] = [];
    const analytics = setup({
      evaluator: (turn) => {
        turns.push(turn);
        return [
          { evaluationName: 'groundedness', scoreValue: 0.9, evaluator: 'model' },
          { evaluationName: 'format', scoreLabel: 'pass', evaluator: 'code', sampled: false },
          { evaluationName: '', scoreValue: 1, evaluator: 'code' },
        ];
      },
    });
    const warnings = await captureWarnings(async () => {
      await aiInteraction({ userId: 'u', promptText: 'q', surface: 'web' }, (i) => {
        i.recordToolCall(1, [{ id: 't', name: 'lookup' }]);
        i.end({ responseText: 'a' });
      });
      await aiInteraction({ userId: 'u' }, (i) => {
        i.end({ status: 'error', errorType: 'api_error' });
      });
      await flush();
    });
    expect(turns).toEqual([
      expect.objectContaining({ prompt: 'q', answer: 'a', toolNames: ['lookup'], history: [] }),
    ]);
    const scores = analytics.named('ai_interaction_scored').map((e) => e.properties);
    expect(scores).toEqual([
      expect.objectContaining({
        surface: 'web',
        trigger: 'user',
        evaluation_name: 'groundedness',
        score_value: 0.9,
        evaluator: 'model',
      }),
      expect.objectContaining({ evaluation_name: 'format', score_label: 'pass', sampled: false }),
    ]);
    expect(warnings.join('\n')).toContain('evaluationName is required');
  });

  it('never fails the answer when it throws, and scores tasks too', async () => {
    const analytics = setup({
      evaluator: () => {
        throw new Error('judge down');
      },
    });
    const warnings = await captureWarnings(async () => {
      await aiTask('job', { flush: false }, () => undefined);
      await flush();
    });
    expect(analytics.names()).toEqual(['ai_response_received']);
    expect(warnings.join('\n')).toContain('evaluation failed');
    const scored = setup({
      evaluator: async () => ({ evaluationName: 'ok', scoreValue: 1, evaluator: 'code' }),
    });
    await aiTask('job', {}, () => undefined);
    expect(scored.one('ai_interaction_scored').properties.trigger).toBe('system');
  });

  it('rejects a non-function', () => {
    expect(() => configure({ evaluator: 'judge' as never })).toThrow(
      /evaluator must be a function/,
    );
  });
});

describe('service tier and cost detail', () => {
  it('normalises provider tiers', () => {
    expect(normalizeServiceTier('openai', 'default')).toBe('standard');
    expect(normalizeServiceTier('openai', 'auto')).toBe('standard');
    expect(normalizeServiceTier('openai', 'flex')).toBe('flex');
    expect(normalizeServiceTier('openai', 'priority')).toBe('fast');
    expect(normalizeServiceTier('openai', 'scale')).toBe('other');
    expect(normalizeServiceTier('anthropic', 'priority')).toBe('other');
    expect(normalizeServiceTier('anthropic', 'batch')).toBe('batch');
    expect(normalizeServiceTier('anthropic', 'FAST')).toBe('fast');
    expect(normalizeServiceTier('openai', '')).toBeUndefined();
    expect(normalizeServiceTier('openai', null)).toBeUndefined();
  });

  it('applies tier multipliers, long-context rates and server-tool fees', () => {
    registerPrice('m', {
      inputPerMtok: 2,
      outputPerMtok: 10,
      tierMultipliers: { flex: 0.5, fast: 2 },
      longContext: { thresholdTokens: 200_000, inputPerMtok: 4, outputPerMtok: 20 },
      serverToolPerCall: { web_search: 0.01 },
    });
    expect(estimateCost('openai', 'm', 100_000, 0)).toBe(0.2);
    expect(estimateCost('openai', 'm', 100_000, 0, 0, 0, 0, { serviceTier: 'flex' })).toBe(0.1);
    expect(estimateCost('openai', 'm', 100_000, 0, 0, 0, 0, { serviceTier: 'fast' })).toBe(0.4);
    expect(estimateCost('openai', 'm', 100_000, 0, 0, 0, 0, { serviceTier: 'batch' })).toBe(0.2);
    // Above the threshold every token uses the long-context rates.
    expect(estimateCost('openai', 'm', 300_000, 1_000)).toBe(1.22);
    expect(estimateCost('openai', 'm', 0, 0, 0, 0, 0, { serverToolCalls: { web_search: 3 } })).toBe(
      0.03,
    );
    // A kind without a fee leaves the fees out.
    expect(
      estimateCost('openai', 'm', 0, 0, 0, 0, 0, {
        serverToolCalls: { web_search: 3, web_fetch: 1 },
      }),
    ).toBe(0);
  });

  it('rejects invalid pricing detail', () => {
    expect(() =>
      registerPrice('m', {
        inputPerMtok: 1,
        outputPerMtok: 1,
        tierMultipliers: { turbo: 2 } as never,
      }),
    ).toThrow(/unknown service tier/);
    expect(() =>
      registerPrice('m', {
        inputPerMtok: 1,
        outputPerMtok: 1,
        longContext: { thresholdTokens: -1, inputPerMtok: 1, outputPerMtok: 1 },
      }),
    ).toThrow(/thresholdTokens/);
    expect(() =>
      registerPrice('m', {
        inputPerMtok: 1,
        outputPerMtok: 1,
        serverToolPerCall: { web_search: -1 },
      }),
    ).toThrow(/serverToolPerCall/);
  });

  it('reports tier, 1-hour cache writes and server tools per call and per breakdown entry', async () => {
    const analytics = setup({
      emitLlmCalls: true,
      prices: {
        'claude-x': {
          inputPerMtok: 3,
          outputPerMtok: 15,
          cacheWritePerMtok: 3.75,
          cacheWrite1hPerMtok: 6,
          provider: 'anthropic',
          tierMultipliers: { batch: 0.5 },
          serverToolPerCall: { web_search: 0.01 },
        },
      },
    });
    await aiInteraction({ userId: 'u' }, (i) => {
      const base = {
        provider: 'anthropic',
        model: 'claude-x',
        inputTokens: 1_000,
        outputTokens: 100,
      };
      i.recordCall({
        ...base,
        serviceTier: 'standard',
        cacheWriteTokens: 500,
        cacheWrite1hTokens: 200,
        serverToolCalls: { web_search: 2 },
      });
      i.recordCall({ ...base, serviceTier: 'standard' });
      i.recordCall({ ...base, serviceTier: 'batch' });
    });
    const [first] = analytics.named('ai_llm_response_received');
    expect(first!.properties).toMatchObject({
      service_tier: 'standard',
      cache_write_1h_tokens: 200,
      server_tool_call_count: 2,
      server_tool_cost_usd: 0.02,
      // 500 uncached at 3, 300 5-minute writes at 3.75, 200 1-hour writes at 6, 100 out at 15.
      cost_usd: 0.025325,
    });
    expect(analytics.response().usage_breakdown).toEqual([
      expect.objectContaining({
        call_count: 2,
        service_tier: 'standard',
        cache_write_1h_tokens: 200,
        server_tool_call_count: 2,
        server_tool_cost_usd: 0.02,
      }),
      expect.objectContaining({ call_count: 1, service_tier: 'batch', cost_usd: 0.00225 }),
    ]);
    const batch = (analytics.response().usage_breakdown as Array<Record<string, unknown>>)[1]!;
    expect(batch).not.toHaveProperty('cache_write_1h_tokens');
    expect(batch).not.toHaveProperty('server_tool_call_count');
  });

  it('adds no fee and no server_tool_cost_usd to a provider-reported cost', async () => {
    const analytics = setup({
      emitLlmCalls: true,
      prices: { m: { inputPerMtok: 1, outputPerMtok: 1, serverToolPerCall: { web_search: 1 } } },
    });
    await aiInteraction({ userId: 'u' }, (i) => {
      i.recordCall({
        provider: 'openai',
        model: 'm',
        inputTokens: 1,
        outputTokens: 1,
        costUsd: 0.5,
        serverToolCalls: { web_search: 1 },
      });
    });
    const p = analytics.one('ai_llm_response_received').properties;
    expect(p).toMatchObject({ cost_usd: 0.5, server_tool_call_count: 1 });
    expect(p).not.toHaveProperty('server_tool_cost_usd');
  });
});

describe('outbound MCP _meta', () => {
  it('carries the interaction id, keeps caller keys and has no traceparent without a span', async () => {
    setup();
    await aiInteraction({ userId: 'u' }, (i) => {
      expect(mcpMeta(i, { 'com.rudderstack/interaction_id': 'mine', other: 1 })).toEqual({
        'com.rudderstack/interaction_id': 'mine',
        other: 1,
      });
      expect(mcpMeta(i)).toEqual({ 'com.rudderstack/interaction_id': i.id });
    });
    expect(activeTraceparent()).toBeUndefined();
    expect(mcpMeta(undefined)).toBeUndefined();
  });
});

describe('event size budget', () => {
  const size = (p: Record<string, unknown>) => Buffer.byteLength(JSON.stringify(p));

  it('leaves an event within the budget unchanged', () => {
    const p = { response_text: 'short', total_tokens: 3 };
    expect(fitProperties('ai_response_received', p)).toBe(p);
  });

  it('drops captured text first, then breakdown entries from the end, and keeps the metrics', () => {
    setup();
    const entry = (i: number) => ({ tool_name: String(i).padEnd(200, 'x'), call_count: 1 });
    const p = {
      response_status: 'success',
      total_tokens: 42,
      response_text: 'a'.repeat(20_000),
      tool_breakdown: Array.from({ length: 200 }, (_, i) => entry(i)),
      usage_breakdown: [{ provider: 'openai', model: 'gpt-4.1-mini', call_count: 1 }],
    };
    const fitted = fitProperties('ai_response_received', p);
    expect(size(fitted)).toBeLessThanOrEqual(MAX_PROPERTIES_BYTES);
    expect(fitted).not.toHaveProperty('response_text');
    expect(fitted).toMatchObject({ response_status: 'success', total_tokens: 42 });
    const tools = fitted.tool_breakdown as unknown[];
    expect(tools.length).toBeGreaterThan(0);
    expect(tools.length).toBeLessThan(200);
    expect(tools[0]).toEqual(entry(0));
    expect(fitted.usage_breakdown).toEqual(p.usage_breakdown);
    expect(p.tool_breakdown).toHaveLength(200); // the caller's object is not changed
  });

  it('drops requested_fields that need too much escaping, and keeps the elicitation', () => {
    setup();
    const p = {
      elicitation_action: 'decline',
      requested_fields: Array.from({ length: 100 }, (_, i) => String(i).padEnd(64, '\u0001')),
    };
    expect(fitProperties('mcp_elicitation_completed', p)).toEqual({
      elicitation_action: 'decline',
    });
  });

  it('keeps a custom requested_fields property on other events', () => {
    setup();
    const p = {
      requested_fields: ['kept'],
      action_details: { feedback_text: 'x'.repeat(40_000) },
    };
    expect(fitProperties('ai_user_action', p)).toEqual({
      requested_fields: ['kept'],
      action_details: {},
    });
  });

  it('drops feedback_text from action_details', () => {
    setup();
    const p = {
      action_type: 'feedback_given',
      action_details: { feedback_type: 'text', feedback_text: 'b'.repeat(31_000) },
    };
    expect(fitProperties('ai_user_action', p)).toEqual({
      action_type: 'feedback_given',
      action_details: { feedback_type: 'text' },
    });
  });
});
