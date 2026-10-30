/* eslint-disable @typescript-eslint/no-deprecated -- the 0.2.0 APIs keep working until 1.0 */
import { describe, expect, it, vi } from 'vitest';
import {
  aiContext,
  aiInteraction,
  aiTask,
  clearPrices,
  configure,
  currentContext,
  currentInteraction,
  errorTypeForError,
  estimateCost,
  Interaction,
  isCaptureContentEnabled,
  registerPrice,
  resolveInteractionForCall,
  startInteraction,
  statusForError,
  trackAction,
  VERSION,
} from '../src/index.ts';
import { captureWarnings, checkedClient, FakeAnalytics, setup } from './helpers.ts';
import packageJson from '../package.json' with { type: 'json' };
import { markRecorded, normalizeToolErrorType, wasRecorded } from '../src/core/errors.ts';
import { state } from '../src/core/state.ts';

const PRICES = {
  'gpt-4o-mini': { inputPerMtok: 0.15, outputPerMtok: 0.6, cachedInputPerMtok: 0.075 },
  'claude-sonnet-4-5': {
    inputPerMtok: 3,
    outputPerMtok: 15,
    cachedInputPerMtok: 0.3,
    provider: 'anthropic',
  },
};

describe('interaction totals', () => {
  it('reports reasoning tokens as an optional subset of output tokens', async () => {
    const analytics = setup({ emitLlmCalls: true });
    await aiInteraction({ userId: 'u' }, (interaction) => {
      interaction.recordCall({
        provider: 'openai',
        model: 'reasoner',
        inputTokens: 4,
        outputTokens: 10,
        reasoningTokens: 6,
      });
      interaction.recordCall({
        provider: 'anthropic',
        model: 'claude',
        inputTokens: 2,
        outputTokens: 3,
      });
    });
    expect(analytics.response()).toMatchObject({
      total_output_tokens: 13,
      total_reasoning_tokens: 6,
    });
    expect(analytics.response().usage_breakdown).toEqual([
      expect.objectContaining({ reasoning_tokens: 6 }),
      expect.not.objectContaining({ reasoning_tokens: expect.anything() }),
    ]);
    expect(analytics.named('ai_llm_response_received')[0]!.properties).toHaveProperty(
      'reasoning_tokens',
      6,
    );
    expect(analytics.named('ai_llm_response_received')[1]!.properties).not.toHaveProperty(
      'reasoning_tokens',
    );
  });

  it('emits one ai_response_received with flat totals and a per-model breakdown', async () => {
    const analytics = setup({ prices: PRICES });
    await aiContext({ userId: 'user_42', conversationId: 'conv_1', feature: 'support_bot' }, () =>
      aiInteraction({ inputMethod: 'text' }, async (interaction) => {
        interaction.recordCall({
          provider: 'openai',
          model: 'gpt-4o-mini',
          inputTokens: 1000,
          outputTokens: 100,
          agentName: 'planner',
        });
        interaction.recordCall({
          provider: 'openai',
          model: 'gpt-4o-mini',
          inputTokens: 900,
          outputTokens: 110,
          agentName: 'planner',
        });
        interaction.recordCall({
          provider: 'anthropic',
          model: 'claude-sonnet-4-5-20250929',
          inputTokens: 3580,
          outputTokens: 430,
          cachedInputTokens: 3200,
          agentName: 'writer',
          finishReason: 'end_turn',
        });
        interaction.recordToolCall(2);
      }),
    );
    const prompt = analytics.one('ai_user_prompt_created');
    expect(prompt.properties.input_method).toBe('text');
    const p = analytics.response();
    expect(p.interaction_id).toBe(prompt.properties.interaction_id);
    expect(p).toMatchObject({
      conversation_id: 'conv_1',
      feature: 'support_bot',
      response_status: 'success',
      trigger: 'user',
      llm_call_count: 3,
      tool_call_count: 2,
      primary_model: 'claude-sonnet-4-5-20250929',
      primary_provider: 'anthropic',
      total_input_tokens: 5480,
      total_output_tokens: 640,
      total_tokens: 6120,
      total_cached_input_tokens: 3200,
      finish_reason: 'end_turn',
    });
    const breakdown = p.usage_breakdown as Array<Record<string, number>>;
    expect(breakdown.map((e) => e.call_count)).toEqual([2, 1]);
    expect(breakdown.map((e) => e.total_tokens)).toEqual([2110, 4010]);
    expect(p).not.toHaveProperty('spec_version');
    expect(prompt.context.wrapperLibrary).toMatchObject({ specVersion: '0.4.0' });
    const sum = breakdown.reduce((a, e) => a + (e.cost_usd ?? 0), 0);
    expect(Math.round(sum * 1e8) / 1e8).toBe(p.total_cost_usd);
    expect(breakdown[1]!.cost_usd).toBeCloseTo((380 * 3 + 3200 * 0.3 + 430 * 15) / 1e6, 10);
  });

  it('matches Bedrock, inference profile, Vertex and explicit Azure deployment model IDs', () => {
    setup({
      prices: {
        'claude-sonnet-4-5': { inputPerMtok: 3, outputPerMtok: 15 },
        'gpt-4o': { inputPerMtok: 2.5, outputPerMtok: 10 },
      },
      azureDeploymentModels: { 'support-production': 'gpt-4o' },
    });
    expect(estimateCost('aws.bedrock', 'anthropic.claude-sonnet-4-5-20250929-v1:0', 1e6, 0)).toBe(
      3,
    );
    expect(
      estimateCost('aws.bedrock', 'eu.anthropic.claude-sonnet-4-5-20250929-v1:0', 0, 1e6),
    ).toBe(15);
    expect(estimateCost('gcp.vertex_ai', 'claude-sonnet-4-5@20250929', 1e6, 0)).toBe(3);
    expect(estimateCost('azure.ai.openai', 'support-production', 1e6, 0)).toBe(2.5);
    expect(estimateCost('azure.ai.openai', 'unmapped-production', 1e6, 0)).toBeUndefined();
    expect(
      estimateCost('aws.bedrock', 'anthropic.claude-sonnet-4-5-mini-v1:0', 1e6, 0),
    ).toBeUndefined();
    configure({ azureDeploymentModels: {} });
    expect(estimateCost('azure.ai.openai', 'support-production', 1e6, 0)).toBeUndefined();
  });

  it.each(['', 'us.', 'us-gov.', 'eu.', 'apac.', 'jp.', 'au.', 'in.', 'global.'])(
    'prices the Bedrock model ID with inference profile prefix %j',
    (prefix) => {
      setup({ prices: { 'claude-sonnet-4-5': { inputPerMtok: 3, outputPerMtok: 15 } } });
      const model = `${prefix}anthropic.claude-sonnet-4-5-20250929-v1:0`;
      expect(estimateCost('aws.bedrock', model, 1e6, 0)).toBe(3);
      expect(estimateCost('AWS.Bedrock', model.toUpperCase(), 1e6, 0)).toBe(3);
      // Prefixes are only stripped for aws.bedrock.
      expect(estimateCost('anthropic', model, 1e6, 0)).toBeUndefined();
    },
  );

  it('prefers a literal Bedrock ID price, then the stripped forms; never strips mid-name', () => {
    setup({
      prices: {
        'nova-pro': { inputPerMtok: 0.8, outputPerMtok: 3.2 },
        'claude-sonnet-4-5': { inputPerMtok: 3, outputPerMtok: 15 },
        'anthropic.claude-sonnet-4-5': { inputPerMtok: 4, outputPerMtok: 15 },
        'us.anthropic.claude-sonnet-4-5': { inputPerMtok: 5, outputPerMtok: 15 },
      },
    });
    expect(estimateCost('aws.bedrock', 'amazon.nova-pro-v1:0', 1e6, 0)).toBe(0.8);
    expect(estimateCost('aws.bedrock', 'us.amazon.nova-pro-v1:0', 1e6, 0)).toBe(0.8);
    // Longest registered name wins first; on equal names the earlier (more literal) candidate.
    expect(
      estimateCost('aws.bedrock', 'us.anthropic.claude-sonnet-4-5-20250929-v1:0', 1e6, 0),
    ).toBe(5);
    expect(
      estimateCost('aws.bedrock', 'eu.anthropic.claude-sonnet-4-5-20250929-v1:0', 1e6, 0),
    ).toBe(4);
    expect(estimateCost('aws.bedrock', 'claude-sonnet-4-5-20250929-v1:0', 1e6, 0)).toBe(3);
    expect(
      estimateCost('aws.bedrock', 'xx.anthropic.us.claude-sonnet-4-5', 1e6, 0),
    ).toBeUndefined();
  });

  it('validates azureDeploymentModels before any other configure change', () => {
    const analytics = setup({ azureDeploymentModels: { 'Support-Prod': 'GPT-4o' } });
    registerPrice('gpt-4o', { inputPerMtok: 2.5, outputPerMtok: 10 });
    for (const bad of [{ '': 'gpt-4o' }, { dep: '' }, { dep: 1 }])
      expect(() =>
        configure({ captureContent: true, azureDeploymentModels: bad as Record<string, string> }),
      ).toThrow(TypeError);
    expect(estimateCost('azure.ai.openai', 'support-prod', 1e6, 0)).toBe(2.5);
    // Only for Azure OpenAI; clearPrices keeps the mapping.
    expect(estimateCost('openai', 'support-prod', 1e6, 0)).toBeUndefined();
    clearPrices();
    registerPrice('gpt-4o', { inputPerMtok: 2.5, outputPerMtok: 10 });
    expect(estimateCost('azure.ai.openai', 'SUPPORT-PROD', 1e6, 0)).toBe(2.5);
    // Replaces the previous mapping; undefined clears it.
    configure({ azureDeploymentModels: { other: 'gpt-4o' } });
    expect(estimateCost('azure.ai.openai', 'support-prod', 1e6, 0)).toBeUndefined();
    configure({ azureDeploymentModels: undefined });
    expect(estimateCost('azure.ai.openai', 'other', 1e6, 0)).toBeUndefined();
    expect(analytics.events).toEqual([]);
  });

  it('ships no prices: tokens only, no total_cost_usd', async () => {
    const analytics = setup();
    await aiInteraction({ userId: 'u' }, (i) =>
      i.recordCall({ provider: 'openai', model: 'gpt-4o', inputTokens: 10, outputTokens: 5 }),
    );
    const p = analytics.response();
    expect(p.total_cost_usd).toBeUndefined();
    expect((p.usage_breakdown as Array<Record<string, unknown>>)[0]!.cost_usd).toBeUndefined();
    expect(p.total_tokens).toBe(15);
  });

  it('prices a router call by its bare model and reports the served vendor and requested model', async () => {
    const analytics = setup({
      prices: { 'gpt-4o': { inputPerMtok: 1, outputPerMtok: 2, provider: 'openai' } },
      emitLlmCalls: true,
    });
    await aiInteraction({ userId: 'u' }, (i) => {
      i.recordCall({
        provider: 'openrouter',
        model: 'openai/gpt-4o-2024-08-06',
        requestedModel: 'openai/auto',
        inputTokens: 1_000_000,
        outputTokens: 500_000,
      });
    });
    expect(analytics.response()).toMatchObject({
      primary_provider: 'openai',
      primary_model: 'openai/gpt-4o-2024-08-06',
      total_cost_usd: 2,
      usage_breakdown: [
        {
          provider: 'openai',
          model: 'openai/gpt-4o-2024-08-06',
          requested_model: 'openai/auto',
          cost_usd: 2,
        },
      ],
    });
    expect(analytics.one('ai_llm_response_received').properties).toMatchObject({
      provider: 'openai',
      model: 'openai/gpt-4o-2024-08-06',
      requested_model: 'openai/auto',
      cost_usd: 2,
    });
  });

  it('never broadens a bare price to another prefixed model family', async () => {
    expect(() => {
      setup({ prices: { 'gpt-4o': { inputPerMtok: 1, outputPerMtok: 2 } } });
    }).not.toThrow();
    expect(estimateCost('openrouter', 'openai/gpt-4o-mini', 1_000_000, 0)).toBeUndefined();
  });

  it('never sends an unknown cost: failed calls are unpriced, a known 0 is kept', async () => {
    const analytics = setup({ prices: PRICES, emitLlmCalls: true });
    await aiInteraction({ userId: 'u' }, (i) => {
      i.recordCall({ provider: 'openai', model: 'gpt-4o-mini', errorType: 'rate_limit' });
    });
    const failed = analytics.one('ai_llm_response_received').properties;
    expect(failed).not.toHaveProperty('cost_usd');
    const p = analytics.response();
    expect(p).not.toHaveProperty('total_cost_usd');
    expect((p.usage_breakdown as Array<Record<string, unknown>>)[0]).not.toHaveProperty('cost_usd');

    const a2 = setup({ prices: PRICES });
    await aiInteraction({ userId: 'u' }, (i) => {
      i.recordCall({ provider: 'openai', model: 'gpt-4o-mini', errorType: 'rate_limit' });
      i.recordCall({ provider: 'openai', model: 'gpt-4o-mini', inputTokens: 1e6, outputTokens: 0 });
    });
    const retried = a2.response();
    expect(retried.total_cost_usd).toBe(0.15);
    expect((retried.usage_breakdown as Array<Record<string, unknown>>)[0]!.cost_usd).toBe(0.15);

    const a3 = setup();
    await aiInteraction({ userId: 'u' }, (i) => {
      i.recordCall({ provider: 'acme', model: 'm', inputTokens: 1, outputTokens: 1, costUsd: 0 });
    });
    expect(a3.response().total_cost_usd).toBe(0);
  });

  it('omits total cost when any successful call is unpriced; failed calls add nothing', async () => {
    const analytics = setup({ prices: PRICES });
    await aiInteraction({ userId: 'u' }, (i) => {
      i.recordCall({ provider: 'openai', model: 'gpt-4o-mini', inputTokens: 10, outputTokens: 5 });
      i.recordCall({ provider: 'acme', model: 'in-house', inputTokens: 10, outputTokens: 5 });
    });
    expect(analytics.response().total_cost_usd).toBeUndefined();

    const a2 = setup({ prices: PRICES });
    await aiInteraction({ userId: 'u' }, (i) => {
      i.recordCall({ provider: 'openai', model: 'gpt-4o-mini', inputTokens: 1e6, outputTokens: 0 });
      i.recordCall({ provider: 'acme', model: 'in-house', errorType: 'rate_limit' });
    });
    expect(a2.response()).toMatchObject({
      total_cost_usd: 0.15,
      response_status: 'error',
      error_type: 'rate_limit',
    });
  });

  it('lets the last call decide the status: a retry that succeeded is a success', async () => {
    const analytics = setup();
    await aiInteraction({ userId: 'u' }, (i) => {
      i.recordCall({ provider: 'openai', model: 'm', errorType: 'rate_limit' });
      i.recordCall({ provider: 'openai', model: 'm', inputTokens: 1, outputTokens: 1 });
    });
    expect(analytics.response()).toMatchObject({ response_status: 'success' });
    expect(analytics.response().error_type).toBeUndefined();
  });

  it('fails the answer when the last call failed after earlier successes', async () => {
    const analytics = setup();
    await aiInteraction({ userId: 'u' }, (i) => {
      i.recordCall({
        provider: 'openai',
        model: 'm',
        inputTokens: 1,
        outputTokens: 1,
        finishReason: 'stop',
      });
      i.recordCall({ provider: 'openai', model: 'm', errorType: 'rate_limit' });
    });
    expect(analytics.response()).toMatchObject({
      response_status: 'error',
      error_type: 'rate_limit',
      llm_call_count: 2,
      primary_model: 'm',
      finish_reason: 'stop',
    });
  });

  it('names the last attempted model on a failed answer with no successful call', async () => {
    const analytics = setup();
    await aiInteraction({ userId: 'u' }, (i) => {
      i.recordCall({ provider: 'openai', model: 'first', errorType: 'rate_limit' });
      i.recordCall({ provider: 'anthropic', model: 'second', errorType: 'api_error' });
    });
    expect(analytics.response()).toMatchObject({
      response_status: 'error',
      primary_model: 'second',
      primary_provider: 'anthropic',
    });
  });

  it('records a cancelled call with its tokens, unpriced, and ends the answer as cancelled', async () => {
    const analytics = setup({ prices: PRICES });
    await aiInteraction({ userId: 'u' }, (i) => {
      i.recordCall({
        provider: 'openai',
        model: 'gpt-4o-mini',
        inputTokens: 10,
        outputTokens: 2,
        errorType: 'cancelled',
      });
    });
    const p = analytics.response();
    expect(p).toMatchObject({
      response_status: 'cancelled',
      error_type: 'cancelled',
      total_input_tokens: 10,
    });
    expect(p.total_cost_usd).toBeUndefined();
  });

  it('scopes response-ID deduplication by provider', async () => {
    const analytics = setup();
    await aiInteraction({ userId: 'u' }, (i) => {
      i.recordCall({
        provider: 'openai',
        model: 'm',
        inputTokens: 1,
        outputTokens: 1,
        responseId: 'same',
      });
      i.recordCall({
        provider: 'acme',
        model: 'm',
        inputTokens: 1,
        outputTokens: 1,
        responseId: 'same',
      });
      i.recordCall({
        provider: 'openai',
        model: 'm',
        inputTokens: 1,
        outputTokens: 1,
        responseId: 'same',
      });
    });
    expect(analytics.response().llm_call_count).toBe(2);
  });

  it('counts a router call once when a wrapper and a framework both report it', async () => {
    const analytics = setup();
    await aiInteraction({ userId: 'u' }, (i) => {
      i.recordCall({
        provider: 'openrouter',
        model: 'openai/gpt-4o',
        inputTokens: 1,
        outputTokens: 1,
        responseId: 'gen-1',
      });
      i.recordCall({
        provider: 'openai',
        model: 'openai/gpt-4o',
        inputTokens: 1,
        outputTokens: 1,
        responseId: 'gen-1',
      });
    });
    expect(analytics.response()).toMatchObject({
      llm_call_count: 1,
      primary_provider: 'openai',
      primary_model: 'openai/gpt-4o',
    });
  });

  it('omits requested_model when the served model is the requested one, or a version of it', async () => {
    const analytics = setup({ emitLlmCalls: true });
    await aiInteraction({ userId: 'u' }, (i) => {
      i.recordCall({ provider: 'openai', model: 'gpt-4o-2024-08-06', requestedModel: 'gpt-4o' });
      i.recordCall({ provider: 'openrouter', model: 'openai/gpt-4o', requestedModel: 'gpt-4o' });
      i.recordCall({ provider: 'litellm', model: 'qwen3:1.7b', requestedModel: 'fast' });
    });
    expect(
      analytics.named('ai_llm_response_received').map((e) => e.properties.requested_model),
    ).toEqual([undefined, undefined, 'fast']);
    expect(analytics.response().requested_model).toBeUndefined();
  });

  it('timestamps every message, including trackAction', () => {
    const analytics = setup();
    trackAction({ userId: 'u', conversationId: 'c', interactionId: 'i', actionType: 'shared' });
    expect(analytics.one('ai_user_action').timestamp).toBeInstanceOf(Date);
  });

  it('counts a tool call ID once across adapters; calls without IDs always count', async () => {
    const analytics = setup();
    await aiInteraction({ userId: 'u' }, (i) => {
      i.recordToolCall(2, ['call_1', 'call_2']);
      i.recordToolCall(1, ['call_1']);
      i.recordToolCall(1);
    });
    expect(analytics.response().tool_call_count).toBe(3);
  });

  it('adds a framework agent name to a call a provider wrapper reported first', async () => {
    const analytics = setup();
    await aiInteraction({ userId: 'u' }, (i) => {
      i.recordCall({
        provider: 'openai',
        model: 'm',
        inputTokens: 1,
        outputTokens: 1,
        responseId: 'r1',
      });
      expect(
        i.recordCall({
          provider: 'openai',
          model: 'm',
          inputTokens: 1,
          outputTokens: 1,
          responseId: 'r1',
          agentName: 'planner',
        }),
      ).toBe(false);
    });
    const breakdown = analytics.response().usage_breakdown as Array<Record<string, unknown>>;
    expect(breakdown).toHaveLength(1);
    expect(breakdown[0]!.agent_name).toBe('planner');
  });

  it('never prices a cancelled call, even with an explicit cost', async () => {
    const analytics = setup();
    await aiInteraction({ userId: 'u' }, (i) =>
      i.recordCall({
        model: 'm',
        inputTokens: 5,
        outputTokens: 1,
        costUsd: 0.5,
        errorType: 'cancelled',
      }),
    );
    expect(analytics.response().total_cost_usd).toBeUndefined();
  });

  it('noteOutcome sets the status unless a later call is recorded', async () => {
    const a1 = setup();
    await aiInteraction({ userId: 'u' }, (i) => {
      i.recordCall({ model: 'm', inputTokens: 1, outputTokens: 1 });
      i.noteOutcome('error', 'max_turns');
    });
    expect(a1.response()).toMatchObject({
      response_status: 'error',
      error_type: 'max_turns',
      llm_call_count: 1,
    });
    const a2 = setup();
    await aiInteraction({ userId: 'u' }, (i) => {
      i.noteOutcome('cancelled', 'cancelled');
      i.recordCall({ model: 'm', inputTokens: 1, outputTokens: 1 });
    });
    expect(a2.response().response_status).toBe('success');
  });

  it('marks a recorded error so a second observer can skip it', () => {
    const err = new Error('boom');
    expect(wasRecorded(err)).toBe(false);
    markRecorded(err);
    expect(wasRecorded(err)).toBe(true);
    expect(wasRecorded('not an object')).toBe(false);
  });

  it('counts a repeated provider response ID once', async () => {
    const analytics = setup();
    await aiInteraction({ userId: 'u' }, (i) => {
      expect(i.recordCall({ model: 'm', inputTokens: 1, outputTokens: 1, responseId: 'r1' })).toBe(
        true,
      );
      expect(i.recordCall({ model: 'm', inputTokens: 1, outputTokens: 1, responseId: 'r1' })).toBe(
        false,
      );
    });
    expect(analytics.response().llm_call_count).toBe(1);
  });

  it('ignores calls reported after the interaction ended', async () => {
    const analytics = setup();
    const interaction = startInteraction({ userId: 'u' });
    interaction.end();
    expect(interaction.recordCall({ model: 'm', inputTokens: 1, outputTokens: 1 })).toBe(false);
    expect(interaction.end()).toBeUndefined();
    expect(analytics.response().llm_call_count).toBe(0);
  });

  it('lets a later successful call replace an explicit primary model', async () => {
    const analytics = setup();
    await aiInteraction({ userId: 'u' }, (i) => {
      i.recordCall({ provider: 'anthropic', model: 'claude', inputTokens: 1, outputTokens: 1 });
      i.setPrimaryModel('claude', 'anthropic');
      i.recordCall({ provider: 'openai', model: 'gpt', inputTokens: 1, outputTokens: 1 });
    });
    expect(analytics.response()).toMatchObject({
      primary_model: 'gpt',
      primary_provider: 'openai',
    });
  });

  it('sanitises token counts and uses the explicit primary model', async () => {
    const analytics = setup();
    await aiInteraction({ userId: 'u' }, (i) => {
      i.recordCall({ model: 'a', inputTokens: -5, outputTokens: Number.NaN, callCount: 0 });
      i.setPrimaryModel('b', 'openai');
    });
    expect(analytics.response()).toMatchObject({
      total_input_tokens: 0,
      llm_call_count: 1,
      primary_model: 'b',
      primary_provider: 'openai',
    });
  });

  it('derives the status from failed calls', async () => {
    for (const [errorType, status] of [
      ['timeout', 'timeout'],
      ['rate_limit', 'error'],
      ['cancelled', 'cancelled'],
    ] as const) {
      const analytics = setup();
      await aiInteraction({ userId: 'u' }, (i) => i.recordCall({ model: 'm', errorType }));
      expect(analytics.response()).toMatchObject({ response_status: status });
    }
  });

  it('derives the status from the calls when end() gets an invalid one, with one warning', async () => {
    const analytics = setup();
    const warnings = await captureWarnings(() => {
      for (const status of ['weird', 'failed']) {
        const i = startInteraction({ userId: 'u', emitPrompt: false });
        i.recordCall({ model: 'm', inputTokens: 1, outputTokens: 1 });
        expect(i.end({ status: status as never, errorType: 'api_error' })).toMatchObject({
          response_status: 'success',
        });
      }
    });
    expect(analytics.named('ai_response_received')).toHaveLength(2);
    expect(analytics.named('ai_response_received')[0]!.properties).not.toHaveProperty('error_type');
    expect(warnings.filter((w) => w.includes('invalid status'))).toHaveLength(1);
  });

  it('merges extra properties and captures response text only when enabled', async () => {
    const off = setup();
    await aiInteraction({ userId: 'u', promptText: 'secret' }, (i) =>
      i.end({ responseText: 'answer', extraProperties: { custom: 1 } }),
    );
    expect(off.one('ai_user_prompt_created').properties.prompt_text).toBeUndefined();
    expect(off.response()).toMatchObject({ custom: 1 });
    expect(off.response().response_text).toBeUndefined();

    const on = setup({ captureContent: true });
    expect(isCaptureContentEnabled()).toBe(true);
    await aiInteraction({ userId: 'u', promptText: 'secret' }, (i) =>
      i.end({ responseText: 'answer' }),
    );
    expect(on.one('ai_user_prompt_created').properties.prompt_text).toBe('secret');
    expect(on.response().response_text).toBe('answer');

    const perInteraction = setup();
    await aiInteraction({ userId: 'u', promptText: 'secret', captureContent: true }, () => {});
    expect(perInteraction.one('ai_user_prompt_created').properties.prompt_text).toBe('secret');
  });
});

describe('intent, outcome, trace ID', () => {
  it('puts intent on both events and outcome and trace_id on the response', async () => {
    const analytics = setup();
    await aiInteraction(
      { userId: 'u', conversationId: 'c', intent: 'refund_request', traceId: 'trace_1' },
      (i) => {
        i.recordCall({ provider: 'openai', model: 'm', inputTokens: 1, outputTokens: 1 });
        i.setOutcome('resolved');
      },
    );
    expect(analytics.one('ai_user_prompt_created').properties.intent).toBe('refund_request');
    expect(analytics.response()).toMatchObject({
      intent: 'refund_request',
      outcome: 'resolved',
      trace_id: 'trace_1',
    });
  });

  it('puts intent set before the first model call on the held prompt event', async () => {
    const analytics = setup();
    await aiInteraction({ userId: 'u' }, (i) => {
      i.setIntent('order_status');
      i.setTraceId('trace_2');
      i.recordCall({ provider: 'openai', model: 'm', inputTokens: 1, outputTokens: 1 });
    });
    expect(analytics.one('ai_user_prompt_created').properties.intent).toBe('order_status');
    expect(analytics.response()).toMatchObject({ intent: 'order_status', trace_id: 'trace_2' });
  });

  it('lands intent set after the first model call on the response only', async () => {
    const analytics = setup();
    await aiInteraction({ userId: 'u', intent: 'early' }, (i) => {
      i.recordCall({ provider: 'openai', model: 'm', inputTokens: 1, outputTokens: 1 });
      i.setIntent('changed');
    });
    expect(analytics.one('ai_user_prompt_created').properties.intent).toBe('early');
    expect(analytics.response().intent).toBe('changed');
  });
});

describe('identity and context', () => {
  it('uses identity from aiInteraction and exposes it as context inside', async () => {
    const analytics = setup();
    await aiInteraction({ userId: 'user_7', conversationId: 'conv_7', feature: 'copilot' }, (i) => {
      expect(currentContext()).toMatchObject({ userId: 'user_7', conversationId: 'conv_7' });
      expect(currentInteraction()).toBe(i);
      expect(i.interactionId).toBe(i.id);
      trackAction({ actionType: 'copied_response', interactionId: i.id });
    });
    const response = analytics.one('ai_response_received');
    expect(response.userId).toBe('user_7');
    expect(response.properties).toMatchObject({ conversation_id: 'conv_7', feature: 'copilot' });
    const action = analytics.one('ai_user_action');
    expect(action.userId).toBe('user_7');
    expect(action.properties.conversation_id).toBe('conv_7');
  });

  it('nested aiContext inherits unset fields and ignores null values', async () => {
    setup();
    aiContext({ userId: 'outer', feature: 'f' }, () =>
      aiContext({ userId: undefined, anonymousId: 'anon' }, () => {
        expect(currentContext()).toEqual({ userId: 'outer', feature: 'f', anonymousId: 'anon' });
      }),
    );
  });

  it('resolves the client: explicit > context > adapter > global', async () => {
    const global = setup();
    const ctx = checkedClient();
    const explicit = checkedClient();
    const adapter = checkedClient();
    await aiContext({ analytics: ctx }, () =>
      aiInteraction({ userId: 'u', analytics: explicit }, () =>
        resolveInteractionForCall({ analytics: adapter }),
      ),
    );
    expect(explicit.events).toHaveLength(2);
    await aiContext({ analytics: ctx }, () =>
      aiInteraction({ userId: 'u' }, () => resolveInteractionForCall({ analytics: adapter })),
    );
    expect(ctx.events).toHaveLength(2);
    await aiInteraction({ userId: 'u' }, () => resolveInteractionForCall({ analytics: adapter }));
    expect(adapter.events).toHaveLength(2);
    await aiInteraction({ userId: 'u' }, () => {});
    expect(global.events).toHaveLength(2);
  });

  it('holds the prompt event for an adapter-only client and keeps event order', async () => {
    setup({ global: false });
    const adapter = checkedClient();
    await aiInteraction({ userId: 'u' }, () => {
      const [interaction] = resolveInteractionForCall({ analytics: adapter });
      interaction.recordCall({ provider: 'openai', model: 'm', inputTokens: 1, outputTokens: 1 });
    });
    expect(adapter.names()).toEqual(['ai_user_prompt_created', 'ai_response_received']);
    const [prompt, response] = adapter.events;
    expect(prompt!.timestamp!.getTime()).toBeLessThanOrEqual(response!.timestamp!.getTime());
  });

  it('drops events quietly when no client is configured anywhere', async () => {
    setup({ global: false });
    await expect(aiInteraction({ userId: 'u' }, () => 1)).resolves.toBe(1);
  });

  it('makes an orphan call without identity system-triggered', () => {
    const analytics = setup();
    const [interaction, ephemeral] = resolveInteractionForCall();
    expect(ephemeral).toBe(true);
    interaction.recordCall({
      provider: 'openai',
      model: 'gpt-4o-mini',
      inputTokens: 5,
      outputTokens: 5,
    });
    interaction.end();
    const event = analytics.one('ai_response_received');
    expect(event.properties.trigger).toBe('system');
    expect(event.anonymousId).toBe('ai_system');
    expect(String(event.properties.conversation_id)).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(String(event.properties.interaction_id)).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  });

  it('uses the interaction_id as conversation_id with oneShot', async () => {
    const analytics = setup();
    await aiInteraction({ userId: 'u', oneShot: true }, () => {});
    await aiInteraction({ userId: 'u', interactionId: 'turn_1', oneShot: true }, () => {});
    await aiTask('digest', { oneShot: true }, () => {});
    const [minted, own, task] = analytics.named('ai_response_received');
    expect(minted?.properties.conversation_id).toBe(minted?.properties.interaction_id);
    expect(own?.properties.conversation_id).toBe('turn_1');
    expect(task?.properties.conversation_id).toBe(task?.properties.interaction_id);
  });

  it('never invents an anonymousId when a userId is set', async () => {
    const analytics = setup();
    await aiInteraction({ userId: 'user_1' }, () => {});
    expect(
      analytics.events.every((e) => e.userId === 'user_1' && e.anonymousId === undefined),
    ).toBe(true);
  });

  it('makes an orphan call with identity in context user-triggered', () => {
    const analytics = setup();
    aiContext({ anonymousId: 'anon_1' }, () => {
      const [interaction] = resolveInteractionForCall();
      interaction.end();
    });
    expect(analytics.response().trigger).toBe('user');
    expect(analytics.one('ai_response_received').anonymousId).toBe('anon_1');
  });

  it('uses a caller-supplied interaction ID', async () => {
    const analytics = setup();
    await aiInteraction({ userId: 'u', interactionId: 'my_id' }, () => {});
    expect(analytics.response().interaction_id).toBe('my_id');
  });

  it('system-triggered interactions emit no prompt event', async () => {
    const analytics = setup();
    await aiInteraction({ trigger: 'system' }, () => {});
    expect(analytics.names()).toEqual(['ai_response_received']);
  });
});

describe('emitLlmCalls', () => {
  it('emits one ai_llm_response_received per call when enabled', async () => {
    const analytics = setup({ emitLlmCalls: true, prices: PRICES });
    await aiInteraction({ userId: 'u', conversationId: 'c' }, (i) => {
      i.recordCall({
        provider: 'openai',
        model: 'gpt-4o-mini',
        inputTokens: 100,
        outputTokens: 10,
        responseId: 'r1',
        finishReason: 'stop',
        agentName: 'planner',
      });
      i.recordCall({ provider: 'openai', model: 'gpt-4o-mini', responseId: 'r1' });
      i.recordCall({ provider: 'openai', model: 'gpt-4o-mini', errorType: 'rate_limit' });
    });
    const [first, failed] = analytics.named('ai_llm_response_received').map((c) => c.properties);
    expect(analytics.named('ai_llm_response_received')).toHaveLength(2);
    expect(first).toMatchObject({
      total_tokens: 110,
      response_id: 'r1',
      agent_name: 'planner',
      finish_reason: 'stop',
    });
    expect(first!.cost_usd).toBeGreaterThan(0);
    expect(failed).toMatchObject({ error_type: 'rate_limit' });
    expect(failed).not.toHaveProperty('cost_usd');
    expect(first!.interaction_id).toBe(analytics.response().interaction_id);
  });

  it('is off by default', async () => {
    const quiet = setup();
    await aiInteraction({ userId: 'u' }, (i) =>
      i.recordCall({ provider: 'openai', model: 'm', inputTokens: 1, outputTokens: 1 }),
    );
    expect(quiet.named('ai_llm_response_received')).toHaveLength(0);
  });
});

describe('usage_breakdown', () => {
  it('uses an explicit model error count for aggregated calls', async () => {
    const analytics = setup();
    await aiInteraction({ userId: 'u' }, (i) =>
      i.recordCall({
        provider: 'anthropic',
        model: 'm',
        callCount: 3,
        errorCount: 1,
        errorType: 'timeout',
      }),
    );
    expect(analytics.response().usage_breakdown).toEqual([
      {
        provider: 'anthropic',
        model: 'm',
        call_count: 3,
        input_tokens: 0,
        output_tokens: 0,
        total_tokens: 0,
        cached_input_tokens: 0,
        cache_write_tokens: 0,
        error_count: 1,
      },
    ]);
  });
});

describe('tool_breakdown', () => {
  const sum = (p: Record<string, unknown>) =>
    (p.tool_breakdown as Array<{ call_count: number }>).reduce((a, e) => a + e.call_count, 0);

  it('is off by default: nothing changes on the wire', async () => {
    const analytics = setup();
    await aiInteraction({ userId: 'u' }, (i) => {
      i.recordToolCall(1, [{ id: 'c1', name: 'search', error: true, durationMs: 5 }]);
    });
    const p = analytics.response();
    expect(p.tool_call_count).toBe(1);
    expect(p).not.toHaveProperty('tool_breakdown');
  });

  it('groups by tool name, sorted, from the same deduplicated calls as tool_call_count', async () => {
    const analytics = setup({ toolBreakdown: true });
    await aiInteraction({ userId: 'u' }, (i) => {
      i.recordToolCall(3, [
        { id: 'c1', name: 'search' },
        { id: 'c2', name: 'get_weather' },
        { id: 'c3', name: 'search' },
      ]);
      // a framework reporting the same IDs again (with outcomes) adds no calls
      i.recordToolCall(1, [{ id: 'c1', name: 'search', error: false, durationMs: 12.4 }]);
      i.recordToolCall(1, ['c2']);
      i.recordToolCall(2);
    });
    const p = analytics.response();
    expect(p.tool_call_count).toBe(5);
    expect(p.tool_breakdown).toEqual([
      { tool_name: 'get_weather', call_count: 1 },
      {
        tool_name: 'search',
        call_count: 2,
        error_count: 0,
        duration_ms: 12,
        measured_count: 1,
        max_duration_ms: 12,
      },
      { tool_name: 'unknown', call_count: 2 },
    ]);
    expect(sum(p)).toBe(p.tool_call_count);
  });

  it('fills a name a later source knows into a call first recorded by ID only', async () => {
    const analytics = setup({ toolBreakdown: true });
    await aiInteraction({ userId: 'u' }, (i) => {
      i.recordToolCall(1, ['c1']);
      i.recordToolCall(1, [{ id: 'c1', name: 'lookup' }]);
    });
    expect(analytics.response().tool_breakdown).toEqual([{ tool_name: 'lookup', call_count: 1 }]);
  });

  it('counts known failures only; error_count only when some outcome is known', async () => {
    const analytics = setup({ toolBreakdown: true });
    await aiInteraction({ userId: 'u' }, (i) => {
      i.recordToolCall(5, [
        { id: 'a1', name: 'a' },
        { id: 'a2', name: 'a' },
        { id: 'a3', name: 'a' },
        { id: 'b1', name: 'b' },
        { id: 'c1', name: 'c' },
      ]);
      i.recordToolResult('a1', { error: true });
      i.recordToolResult('a2', { error: false });
      // a failure from any source sticks
      i.recordToolResult('a1', { error: false });
      i.recordToolResult('c1', { error: false });
      // an ID from an earlier turn is ignored
      i.recordToolResult('old', { error: true });
    });
    expect(analytics.response().tool_breakdown).toEqual([
      {
        tool_name: 'a',
        call_count: 3,
        error_count: 1,
        error_types: { api_error: 1 },
      },
      { tool_name: 'b', call_count: 1 },
      { tool_name: 'c', call_count: 1, error_count: 0 },
    ]);
  });

  it('sums every measured duration and reports partial coverage and maximum', async () => {
    const analytics = setup({ toolBreakdown: true });
    await aiInteraction({ userId: 'u' }, (i) => {
      i.recordToolCall(1, [{ id: 'a1', name: 'a', durationMs: 10.4 }]);
      i.recordToolCall(1, [{ name: 'a', durationMs: 0.3 }]);
      i.recordToolCall(1, [{ id: 'b1', name: 'b', durationMs: 7 }]);
      i.recordToolCall(1, [{ id: 'b2', name: 'b' }]);
      i.recordToolCall(1, [{ id: 'c1', name: 'c', durationMs: Number.NaN }]);
      // the first measured duration wins
      i.recordToolResult('a1', { durationMs: 99 });
    });
    expect(analytics.response().tool_breakdown).toEqual([
      {
        tool_name: 'a',
        call_count: 2,
        duration_ms: 11,
        measured_count: 2,
        max_duration_ms: 10,
      },
      { tool_name: 'b', call_count: 2, duration_ms: 7, measured_count: 1, max_duration_ms: 7 },
      { tool_name: 'c', call_count: 1 },
    ]);
  });

  it('groups by agent, MCP server and parent tool, with only known error types', async () => {
    const analytics = setup({ toolBreakdown: true });
    await aiInteraction({ userId: 'u' }, (i) => {
      const call = (id: string, name: string, mcpServer?: string) => ({
        id,
        name,
        mcpServer,
        agentName: 'researcher',
        parentTool: 'task',
      });
      i.recordToolCall(3, [
        call('a', 'search', 'docs'),
        call('b', 'search', 'docs'),
        call('c', 'lookup'),
      ]);
      i.recordToolResult('a', { error: true, errorType: 'timeout', durationMs: 10 });
      i.recordToolResult('b', { error: true, errorType: 'provider said secret text' });
    });
    expect(analytics.response().tool_breakdown).toEqual([
      { tool_name: 'lookup', call_count: 1, agent_name: 'researcher', parent_tool: 'task' },
      {
        tool_name: 'search',
        call_count: 2,
        agent_name: 'researcher',
        mcp_server: 'docs',
        parent_tool: 'task',
        error_count: 2,
        error_types: { api_error: 1, timeout: 1 },
        duration_ms: 10,
        max_duration_ms: 10,
        measured_count: 1,
      },
    ]);
  });

  it('is omitted when no tool was called', async () => {
    const analytics = setup({ toolBreakdown: true });
    await aiInteraction({ userId: 'u' }, () => undefined);
    expect(analytics.response()).not.toHaveProperty('tool_breakdown');
  });

  it('per-interaction option overrides the global setting, also for aiTask', async () => {
    const analytics = setup({ toolBreakdown: true });
    await aiInteraction({ userId: 'u', toolBreakdown: false }, (i) => i.recordToolCall(1));
    configure({ toolBreakdown: false });
    await aiInteraction({ userId: 'u', toolBreakdown: true }, (i) => i.recordToolCall(1));
    await aiTask('job', { toolBreakdown: true }, (i) => i.recordToolCall(1));
    const [off, on, task] = analytics.named('ai_response_received').map((e) => e.properties);
    expect(off).not.toHaveProperty('tool_breakdown');
    expect(on!.tool_breakdown).toEqual([{ tool_name: 'unknown', call_count: 1 }]);
    expect(task!.tool_breakdown).toEqual([{ tool_name: 'unknown', call_count: 1 }]);
  });

  it('is SDK-owned: a custom tool_breakdown property is ignored', async () => {
    const analytics = setup();
    await aiInteraction({ userId: 'u' }, (i) => {
      i.end({ extraProperties: { tool_breakdown: [{ tool_name: 'x', call_count: 1 }] } });
    });
    expect(analytics.response()).not.toHaveProperty('tool_breakdown');
  });
});

describe('errors', () => {
  it('sets the status from an error thrown inside the interaction and rethrows it', async () => {
    const analytics = setup();
    class RateLimitError extends Error {}
    await expect(
      aiInteraction({ userId: 'u' }, () => {
        throw new RateLimitError('slow');
      }),
    ).rejects.toThrow('slow');
    expect(analytics.response()).toMatchObject({
      response_status: 'error',
      error_type: 'rate_limit',
    });
  });

  it('never throws when the analytics client is broken', async () => {
    setup({
      analytics: {
        track() {
          throw new Error('queue full');
        },
      },
    });
    await expect(aiInteraction({ userId: 'u' }, () => 42)).resolves.toBe(42);
    trackAction({ actionType: 'feedback_given', interactionId: 'int_x', conversationId: 'c' });
  });

  const errorCases = [
    [{ status: 429 }, 'rate_limit', 'error'],
    [{ statusCode: 429 }, 'rate_limit', 'error'],
    [{ name: 'APIConnectionTimeoutError' }, 'timeout', 'timeout'],
    [{ name: 'TimeoutError' }, 'timeout', 'timeout'],
    [{ name: 'AbortError' }, 'cancelled', 'cancelled'],
    [{ name: 'APIUserAbortError' }, 'cancelled', 'cancelled'],
    [{ status: 401 }, 'auth_error', 'error'],
    [{ name: 'PermissionDeniedError' }, 'auth_error', 'error'],
    [{ status: 400 }, 'invalid_request', 'error'],
    [{ status: 422 }, 'invalid_request', 'error'],
    [{ name: 'BadRequestError' }, 'invalid_request', 'error'],
    [{ name: 'UnprocessableEntityError' }, 'invalid_request', 'error'],
    [{ name: 'APIConnectionError' }, 'connection_error', 'error'],
    [{ status: 429, code: 'insufficient_quota' }, 'rate_limit', 'error'],
    [{ name: 'AI_RetryError', lastError: { statusCode: 429 } }, 'rate_limit', 'error'],
    [{ name: 'LengthFinishReasonError' }, 'length', 'incomplete'],
    [{ name: 'MaxTurnsExceededError' }, 'max_turns', 'incomplete'],
    [{ name: 'ContentFilterFinishReasonError' }, 'content_filter', 'error'],
    [{ status: 408 }, 'timeout', 'timeout'],
    [{ statusCode: 504 }, 'timeout', 'timeout'],
    [{ status: 500 }, 'api_error', 'error'],
    // AWS SDK v3 errors: modeled names, status in $metadata
    [{ name: 'ThrottlingException', $metadata: {} }, 'rate_limit', 'error'],
    [{ name: 'ValidationException', $metadata: {} }, 'invalid_request', 'error'],
    [{ name: 'AccessDeniedException', $metadata: {} }, 'auth_error', 'error'],
    [{ name: 'ModelTimeoutException', $metadata: {} }, 'timeout', 'timeout'],
    [
      { name: 'ServiceQuotaExceededException', $metadata: { httpStatusCode: 429 } },
      'rate_limit',
      'error',
    ],
    [{ name: 'InternalServerException', $metadata: { httpStatusCode: 500 } }, 'api_error', 'error'],
    [
      { name: 'ServiceUnavailableException', $metadata: { httpStatusCode: 401 } },
      'auth_error',
      'error',
    ],
    [undefined, 'api_error', 'error'],
  ] as const;

  it.each(errorCases)('maps %j to %s', (err, errorType, status) => {
    expect(errorTypeForError(err)).toBe(errorType);
    expect(statusForError(err)).toBe(status);
  });

  it('accepts every central model error category as a tool error category', () => {
    // length / content_filter / max_turns are run-level outcomes, never a tool's.
    for (const [, errorType] of errorCases.filter(
      ([, t]) => t !== 'length' && t !== 'content_filter' && t !== 'max_turns',
    ))
      expect(normalizeToolErrorType(errorType)).toBe(errorType);
    expect(normalizeToolErrorType('raw provider message')).toBe('api_error');
  });
});

describe('streaming lifetime', () => {
  it('ends a bound iterable when it is consumed, not when the handler returns', async () => {
    const analytics = setup();
    async function* tokens() {
      currentInteraction()!.recordCall({
        provider: 'openai',
        model: 'gpt-4o-mini',
        inputTokens: 50,
        outputTokens: 20,
      });
      yield 'hello ';
      yield 'world';
    }
    const stream = await aiInteraction({ userId: 'u' }, (i) => i.bind(tokens()));
    expect(analytics.named('ai_response_received')).toHaveLength(0);
    let text = '';
    for await (const t of stream) text += t;
    expect(text).toBe('hello world');
    expect(analytics.response().total_output_tokens).toBe(20);
  });

  it('keeps a returned Response open until its body is read', async () => {
    const analytics = setup();
    const body = new ReadableStream(
      {
        pull(controller) {
          // runs lazily in the reader's async context: must still see the interaction
          currentInteraction()?.recordCall({
            provider: 'openai',
            model: 'm',
            inputTokens: 3,
            outputTokens: 4,
          });
          controller.enqueue(new TextEncoder().encode('hi'));
          controller.close();
        },
      },
      { highWaterMark: 0 },
    );
    const response = await aiInteraction(
      { userId: 'u' },
      () => new Response(body, { headers: { 'x-a': '1' } }),
    );
    expect(response.headers.get('x-a')).toBe('1');
    expect(analytics.named('ai_response_received')).toHaveLength(0);
    expect(await response.text()).toBe('hi');
    expect(analytics.response()).toMatchObject({
      response_status: 'success',
      total_output_tokens: 4,
    });
  });

  it('ends at once for a returned Response without a body', async () => {
    const analytics = setup();
    const interaction = startInteraction({ userId: 'u' });
    interaction.bind(new Response(null, { status: 204 }));
    expect(analytics.response().response_status).toBe('success');
  });

  it('marks a Response cancelled by the client as cancelled', async () => {
    const analytics = setup();
    const body = new ReadableStream({
      pull(c) {
        c.enqueue(new Uint8Array([1]));
      },
    });
    const response = await aiInteraction({ userId: 'u' }, () => new Response(body));
    const reader = response.body!.getReader();
    await reader.read();
    await reader.cancel();
    expect(analytics.response().response_status).toBe('cancelled');
  });

  it('marks a failing readable stream as an error', async () => {
    const analytics = setup();
    const body = new ReadableStream({
      pull() {
        throw Object.assign(new Error('boom'), { status: 500 });
      },
    });
    const response = await aiInteraction({ userId: 'u' }, () => new Response(body));
    await expect(response.text()).rejects.toThrow('boom');
    expect(analytics.response()).toMatchObject({
      response_status: 'error',
      error_type: 'api_error',
    });
  });

  it('gives a cancelled answer error_type cancelled even when the status is explicit', async () => {
    const analytics = setup();
    const interaction = startInteraction({ userId: 'u' });
    interaction.end({ status: 'cancelled' });
    expect(analytics.response()).toMatchObject({
      response_status: 'cancelled',
      error_type: 'cancelled',
    });
  });

  it('marks a bound iterable abandoned early as cancelled', async () => {
    const analytics = setup();
    async function* tokens() {
      yield 'a';
      yield 'b';
    }
    const interaction = startInteraction({ userId: 'u' });
    for await (const _ of interaction.bind(tokens())) break;
    expect(analytics.response().response_status).toBe('cancelled');
  });

  it('marks a failing bound iterable with the error status', async () => {
    const analytics = setup();
    async function* tokens(): AsyncGenerator<string> {
      yield 'a';
      throw Object.assign(new Error('late'), { name: 'APIConnectionTimeoutError' });
    }
    const interaction = startInteraction({ userId: 'u' });
    await expect(async () => {
      for await (const _ of interaction.bind(tokens()));
    }).rejects.toThrow('late');
    expect(analytics.response()).toMatchObject({
      response_status: 'timeout',
      error_type: 'timeout',
    });
  });

  it('runs onBeforeEnd hooks once, before the response is built', async () => {
    const analytics = setup();
    const interaction = startInteraction({ userId: 'u' });
    interaction.onBeforeEnd(() =>
      interaction.recordCall({ model: 'late', inputTokens: 1, outputTokens: 1 }),
    );
    interaction.end();
    interaction.onBeforeEnd(() => {
      throw new Error('not called');
    });
    expect(analytics.response().llm_call_count).toBe(1);
  });
});

describe('trackAction', () => {
  it('drops free text unless content capture is on', async () => {
    const analytics = setup();
    aiContext({ userId: 'user_42', conversationId: 'conv_1' }, () =>
      trackAction({
        actionType: 'feedback_given',
        interactionId: 'int_1',
        actionDetails: { feedback_type: 'thumbs', feedback_value: false, feedback_text: 'wrong' },
      }),
    );
    expect(analytics.one('ai_user_action').properties.action_details).toEqual({
      feedback_type: 'thumbs',
      feedback_value: false,
    });

    const withContent = setup({ captureContent: true });
    trackAction({
      actionType: 'feedback_given',
      interactionId: 'int_1',
      conversationId: 'c',
      actionDetails: { feedback_text: 'wrong' },
    });
    expect(
      (withContent.one('ai_user_action').properties.action_details as Record<string, unknown>)
        .feedback_text,
    ).toBe('wrong');
  });

  it('warns and drops without conversationId, even for an interaction this process ran', async () => {
    const analytics = setup();
    const id = await aiInteraction({ userId: 'u', conversationId: 'conv_9' }, (i) => i.id);
    const warnings = await captureWarnings(() =>
      trackAction({ userId: 'u', interactionId: id, actionType: 'feedback_given' }),
    );
    expect(analytics.named('ai_user_action')).toHaveLength(0);
    expect(warnings.join('\n')).toMatch(/conversationId/);
  });

  it('warns and drops without interactionId', async () => {
    const analytics = setup();
    const warnings = await captureWarnings(() =>
      trackAction({ conversationId: 'c', actionType: 'shared' } as never),
    );
    expect(analytics.events).toHaveLength(0);
    expect(warnings).toHaveLength(1);
  });

  it('ignores SDK-owned names in extra properties, even ones the SDK omits', async () => {
    const analytics = setup();
    await aiInteraction({ userId: 'u' }, (i) =>
      i.end({
        extraProperties: {
          response_text: 'leak',
          total_cost_usd: 9,
          finish_reason: 'x',
          custom: 1,
        },
      }),
    );
    const p = analytics.response();
    expect(p).not.toHaveProperty('response_text');
    expect(p).not.toHaveProperty('prompt_text');
    expect(p).not.toHaveProperty('total_cost_usd');
    expect(p).not.toHaveProperty('finish_reason');
    expect(p.custom).toBe(1);
  });

  it('keeps SDK-computed properties authoritative over extra properties', async () => {
    const analytics = setup();
    await aiInteraction({ userId: 'u' }, (i) =>
      i.end({ extraProperties: { response_status: 'weird', llm_call_count: 99, custom: 'kept' } }),
    );
    expect(analytics.response()).toMatchObject({
      response_status: 'success',
      llm_call_count: 0,
      custom: 'kept',
    });
  });

  it('swallows a rejected promise from an async analytics client', async () => {
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown) => rejections.push(reason);
    process.on('unhandledRejection', onRejection);
    try {
      setup({ analytics: { track: () => Promise.reject(new Error('network down')) } });
      await aiInteraction({ userId: 'u' }, () => {});
      await new Promise((r) => setTimeout(r, 20));
    } finally {
      process.off('unhandledRejection', onRejection);
    }
    expect(rejections).toEqual([]);
  });

  it('warns about a non-standard action type and still sends it', async () => {
    const analytics = new FakeAnalytics();
    setup();
    const warnings = await captureWarnings(() =>
      trackAction({
        analytics,
        userId: 'u',
        conversationId: 'c',
        interactionId: 'i',
        actionType: 'liked' as never,
      }),
    );
    expect(warnings.join()).toMatch(/non-standard action_type liked/);
    expect(analytics.events).toHaveLength(1);
  });

  it.each(['feedback_dismissed', 'exported', 'reverted'] as const)(
    'accepts v0.4 action %s without warnings',
    async (actionType) => {
      const analytics = setup();
      const warnings = await captureWarnings(() =>
        trackAction({ userId: 'u', conversationId: 'c', interactionId: 'i', actionType }),
      );
      expect(warnings).toEqual([]);
      expect(analytics.one('ai_user_action').properties.action_type).toBe(actionType);
    },
  );

  it('sends a feedback retraction as a standard action, without a warning', async () => {
    const analytics = setup();
    const warnings = await captureWarnings(() =>
      trackAction({
        userId: 'u',
        conversationId: 'c',
        interactionId: 'i',
        actionType: 'feedback_retracted',
        actionDetails: { feedback_type: 'thumbs', feedback_value: 1 },
      }),
    );
    expect(warnings).toEqual([]);
    expect(analytics.one('ai_user_action').properties).toEqual({
      conversation_id: 'c',
      interaction_id: 'i',
      action_type: 'feedback_retracted',
      action_details: { feedback_type: 'thumbs', feedback_value: 1 },
    });
  });

  it('applies the active interaction capture setting to feedback text', async () => {
    const analytics = setup({ captureContent: true });
    await aiInteraction({ userId: 'u', conversationId: 'c', captureContent: false }, (i) =>
      trackAction({
        interactionId: i.id,
        actionType: 'feedback_given',
        actionDetails: { feedback_text: 'secret' },
      }),
    );
    expect(analytics.one('ai_user_action').properties).not.toHaveProperty('action_details');
  });

  it('drops reserved action_details fields with the wrong type', async () => {
    const analytics = setup({ captureContent: true });
    const warnings = await captureWarnings(() =>
      trackAction({
        userId: 'u',
        conversationId: 'c',
        interactionId: 'i',
        actionType: 'feedback_given',
        actionDetails: { feedback_type: 5, feedback_text: 7, feedback_value: 1 },
      }),
    );
    expect(analytics.one('ai_user_action').properties.action_details).toEqual({
      feedback_value: 1,
    });
    expect(warnings.join()).toMatch(/feedback_type/);
  });

  it('uses an explicit client, identity and context', () => {
    setup();
    const analytics = checkedClient();
    trackAction({
      analytics,
      anonymousId: 'anon',
      conversationId: 'c',
      interactionId: 'i',
      actionType: 'regenerated',
      context: { app: { build: '1' } },
    });
    const event = analytics.one('ai_user_action');
    expect(event.anonymousId).toBe('anon');
    expect(event.context.app).toEqual({ build: '1' });
  });
});

describe('configure and pricing', () => {
  it('changes only the keys passed', () => {
    const analytics = setup({ captureContent: true });
    configure({ emitLlmCalls: true });
    const i = startInteraction({ userId: 'u', emitPrompt: false });
    expect(i.captureContent).toBe(true);
    expect(i.analytics).toBe(analytics);
    configure({ emitLlmCalls: false });
    configure();
  });

  it('matches the longest prefix and requires the provider when given', async () => {
    const analytics = setup();
    registerPrice('gpt-4o', { inputPerMtok: 2.5, outputPerMtok: 10 });
    registerPrice('gpt-4o-mini', { inputPerMtok: 0.15, outputPerMtok: 0.6 });
    registerPrice('in-house', { inputPerMtok: 1, outputPerMtok: 1, provider: 'acme' });
    await aiInteraction({ userId: 'u' }, (i) => {
      i.recordCall({
        provider: 'openai',
        model: 'gpt-4o-mini-2024-07-18',
        inputTokens: 1e6,
        outputTokens: 0,
      });
      i.recordCall({ provider: 'other', model: 'in-house-v2', inputTokens: 10, outputTokens: 5 });
    });
    const [mini, other] = analytics.response().usage_breakdown as Array<Record<string, unknown>>;
    expect(mini!.cost_usd).toBe(0.15);
    expect(other!.cost_usd).toBeUndefined();
    expect(estimateCost('acme', 'in-house', 1e6, 1e6)).toBe(2);
    expect(estimateCost('x', undefined, 1, 1)).toBeUndefined();
  });

  it("prices the Gemini API and Vertex AI separately; each shares with LangChain's label", () => {
    setup();
    registerPrice('gemini-2.5-flash', { inputPerMtok: 1, outputPerMtok: 0, provider: 'google' });
    expect(estimateCost('google', 'gemini-2.5-flash-001', 1e6, 0)).toBe(1);
    expect(estimateCost('gcp.gemini', 'gemini-2.5-flash-001', 1e6, 0)).toBe(1);
    expect(estimateCost('google.vertex', 'gemini-2.5-flash-001', 1e6, 0)).toBeUndefined();
    expect(estimateCost('gcp.vertex_ai', 'gemini-2.5-flash-001', 1e6, 0)).toBeUndefined();
    expect(estimateCost('openai', 'gemini-2.5-flash', 1e6, 0)).toBeUndefined();
    registerPrice('gemini-2.5-flash', {
      inputPerMtok: 3,
      outputPerMtok: 0,
      provider: 'gcp.vertex_ai',
    });
    expect(estimateCost('google.vertex', 'gemini-2.5-flash', 1e6, 0)).toBe(3);
    expect(estimateCost('google', 'gemini-2.5-flash', 1e6, 0)).toBe(1);
    // The call's own provider beats its alias.
    registerPrice('gemini-2.5-flash', {
      inputPerMtok: 5,
      outputPerMtok: 0,
      provider: 'gcp.gemini',
    });
    expect(estimateCost('gcp.gemini', 'gemini-2.5-flash', 1e6, 0)).toBe(5);
    expect(estimateCost('google', 'gemini-2.5-flash', 1e6, 0)).toBe(1);
  });

  it('keeps a reported 0 and never more reasoning tokens than output tokens', async () => {
    const analytics = setup({ emitLlmCalls: true });
    await aiInteraction({ userId: 'u' }, (i) => {
      i.recordCall({ provider: 'openai', model: 'a', outputTokens: 5, reasoningTokens: 0 });
      i.recordCall({ provider: 'openai', model: 'b', outputTokens: 5, reasoningTokens: 9 });
    });
    expect(
      analytics.named('ai_llm_response_received').map((e) => e.properties.reasoning_tokens),
    ).toEqual([0, 5]);
    expect(analytics.response().total_reasoning_tokens).toBe(5);
  });

  it('prefers exact vendor-prefixed price registrations before bare-name fallback', () => {
    setup();
    registerPrice('gpt-4o', { inputPerMtok: 99, outputPerMtok: 99, provider: 'openai' });
    registerPrice('openai/gpt-4o', { inputPerMtok: 3, outputPerMtok: 7, provider: 'openai' });
    expect(estimateCost('openai', 'openai/gpt-4o', 1e6, 1e6)).toBe(10);
    expect(estimateCost('openai', 'openai/gpt-4o-2024-08-06', 1e6, 0)).toBe(3);
    expect(estimateCost('openai', 'openai/gpt-4o-mini', 1e6, 0)).toBeUndefined();
  });

  it('prices cache writes at cacheWritePerMtok, falling back to the input price', async () => {
    const analytics = setup();
    registerPrice('claude-sonnet-4-5', {
      inputPerMtok: 3,
      outputPerMtok: 15,
      cachedInputPerMtok: 0.3,
      cacheWritePerMtok: 3.75,
    });
    registerPrice('other-model', { inputPerMtok: 3, outputPerMtok: 15 });
    await aiInteraction({ userId: 'u' }, (i) => {
      // 1M input = 100k uncached + 400k cache read + 500k cache write
      i.recordCall({
        provider: 'anthropic',
        model: 'claude-sonnet-4-5',
        inputTokens: 1e6,
        cachedInputTokens: 4e5,
        cacheWriteTokens: 5e5,
        outputTokens: 0,
      });
      i.recordCall({
        provider: 'x',
        model: 'other-model',
        inputTokens: 1e6,
        cacheWriteTokens: 5e5,
        outputTokens: 0,
      });
    });
    const [withWrite, fallback] = analytics.response().usage_breakdown as Array<
      Record<string, unknown>
    >;
    expect(withWrite!.cost_usd).toBe(0.3 + 0.12 + 1.875);
    expect(fallback!.cost_usd).toBe(3);
  });

  it('prefers a provider-specific price over a generic one, whatever the order', async () => {
    for (const order of ['generic-first', 'specific-first']) {
      const analytics = setup();
      const generic = () =>
        registerPrice('claude-haiku-4-5', { inputPerMtok: 1, outputPerMtok: 5 });
      const specific = () =>
        registerPrice('claude-haiku-4-5', {
          inputPerMtok: 2,
          outputPerMtok: 10,
          provider: 'anthropic',
        });
      if (order === 'generic-first') {
        generic();
        specific();
      } else {
        specific();
        generic();
      }
      await aiInteraction({ userId: 'u' }, (i) => {
        i.recordCall({
          provider: 'anthropic',
          model: 'claude-haiku-4-5',
          inputTokens: 1e6,
          outputTokens: 0,
        });
        i.recordCall({
          provider: 'aws.bedrock',
          model: 'claude-haiku-4-5',
          inputTokens: 1e6,
          outputTokens: 0,
        });
      });
      const [anthropic, bedrock] = analytics.response().usage_breakdown as Array<
        Record<string, unknown>
      >;
      expect(anthropic!.cost_usd, order).toBe(2);
      expect(bedrock!.cost_usd, order).toBe(1);
    }
  });

  it('merges configure({ prices }) into registered prices; clearPrices() resets', async () => {
    const analytics = setup();
    registerPrice('gpt-4.1-mini', { inputPerMtok: 0.4, outputPerMtok: 1.6 });
    configure({ prices: { 'gpt-4.1': { inputPerMtok: 2, outputPerMtok: 8 } } });
    expect(estimateCost('openai', 'gpt-4.1-mini-2025-04-14', 1e6, 0)).toBe(0.4);
    expect(estimateCost('openai', 'gpt-4.1-2025-04-14', 1e6, 0)).toBe(2);
    clearPrices();
    expect(estimateCost('openai', 'gpt-4.1-mini', 1e6, 0)).toBeUndefined();
    expect(analytics.events).toEqual([]);
  });

  it('treats empty caller IDs as absent and ignores invalid framework costs and tool counts', async () => {
    const analytics = setup();
    registerPrice('m', { inputPerMtok: 1, outputPerMtok: 1 });
    await aiInteraction({ userId: 'u', conversationId: '', interactionId: '' }, (i) => {
      i.recordCall({ model: 'm', inputTokens: 1e6, outputTokens: 0, costUsd: -1 });
      i.recordCall({ model: 'm', inputTokens: 1e6, outputTokens: 0, costUsd: Number.NaN });
      i.recordToolCall(-3);
      i.recordToolCall(Number.NaN);
      i.recordToolCall(2);
    });
    const p = analytics.response();
    expect(String(p.conversation_id)).toMatch(/^[0-9a-f-]{36}$/);
    expect(String(p.interaction_id)).toMatch(/^[0-9a-f-]{36}$/);
    expect(p).toMatchObject({ total_cost_usd: 2, tool_call_count: 2 });
  });

  it('rejects negative, NaN and infinite prices', () => {
    for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => registerPrice('m', { inputPerMtok: bad, outputPerMtok: 1 })).toThrow(TypeError);
      expect(() => registerPrice('m', { inputPerMtok: 1, outputPerMtok: bad })).toThrow(TypeError);
      expect(() =>
        registerPrice('m', { inputPerMtok: 1, outputPerMtok: 1, cachedInputPerMtok: bad }),
      ).toThrow(TypeError);
      expect(() =>
        registerPrice('m', { inputPerMtok: 1, outputPerMtok: 1, cacheWritePerMtok: bad }),
      ).toThrow(TypeError);
    }
  });

  it('rejects invalid prices', () => {
    expect(() => registerPrice('', { inputPerMtok: 1, outputPerMtok: 1 })).toThrow(TypeError);
    expect(() => registerPrice('m', { inputPerMtok: 1 } as never)).toThrow(TypeError);
  });
});

describe('wrapperLibrary', () => {
  it('is manual for trackAction and for an interaction with no calls', async () => {
    const analytics = setup();
    await aiInteraction({ userId: 'u', conversationId: 'c' }, (i) =>
      trackAction({ interactionId: i.id, actionType: 'shared' }),
    );
    expect(analytics.integrations()).toEqual(['manual', 'manual', 'manual']);
    expect(analytics.events[0]!.context.wrapperLibrary).toEqual({
      name: '@rudderstack/ai',
      version: VERSION,
      specVersion: '0.4.0',
      integration: 'manual',
    });
  });

  it('uses the integration of the first recorded call on every event of the interaction', async () => {
    const analytics = setup({ emitLlmCalls: true });
    await aiInteraction({ userId: 'u', analytics }, (i) => {
      i.recordCall({
        provider: 'openai',
        model: 'm',
        inputTokens: 1,
        outputTokens: 1,
        integration: 'vercel-ai-sdk',
      });
      i.recordCall({
        provider: 'openai',
        model: 'm',
        inputTokens: 1,
        outputTokens: 1,
        integration: 'openai',
      });
    });
    expect(analytics.integrations()).toEqual([
      'vercel-ai-sdk',
      'vercel-ai-sdk',
      'vercel-ai-sdk',
      'vercel-ai-sdk',
    ]);
    expect(analytics.events[0]!.event).toBe('ai_user_prompt_created');
  });

  it('nests an existing wrapperLibrary and keeps other context', async () => {
    const analytics = setup();
    const outer = { name: 'acme-ai-kit', version: '2.0.0' };
    await aiContext({ context: { wrapperLibrary: outer, app: { build: '7' } } }, async () => {
      await aiInteraction({ userId: 'u', conversationId: 'c' }, () => {});
      trackAction({
        interactionId: 'int_1',
        conversationId: 'c',
        actionType: 'shared',
        context: { wrapperLibrary: { name: 'x', version: '1' } },
      });
    });
    const [prompt, , action] = analytics.events;
    expect(prompt!.context.wrapperLibrary).toEqual({
      name: '@rudderstack/ai',
      version: VERSION,
      specVersion: '0.4.0',
      integration: 'manual',
      wrapperLibrary: outer,
    });
    expect(prompt!.context.app).toEqual({ build: '7' });
    expect(
      (action!.context.wrapperLibrary as Record<string, Record<string, unknown>>).wrapperLibrary!
        .name,
    ).toBe('x');
    expect(outer).not.toHaveProperty('wrapperLibrary');
  });

  it('VERSION matches package.json', () => {
    expect(VERSION).toBe(packageJson.version);
  });

  it('shares state between module instances (dual package hazard)', () => {
    setup();
    const a = new Interaction({ userId: 'u' });
    expect(a.analytics).toBeInstanceOf(FakeAnalytics);
  });
});

describe('production fixes: core', () => {
  it('forgets interactions that are never ended once they are collected', async () => {
    const { setFlagsFromString } = await import('node:v8');
    const { runInNewContext } = await import('node:vm');
    setFlagsFromString('--expose_gc');
    const gc = runInNewContext('gc') as () => void;
    setup();
    const { state } = await import('../src/core/state.ts');
    const leaked = () => [...state.openInteractions.keys()].filter((k) => k.startsWith('leak_'));
    (() => {
      for (let i = 0; i < 200; i++)
        startInteraction({ userId: 'u', emitPrompt: false, interactionId: `leak_${i}` });
    })();
    expect(leaked()).toHaveLength(200);
    for (let i = 0; i < 10 && leaked().length; i++) {
      gc();
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(leaked()).toEqual([]);
  });

  it('warns once when no client is configured, and once when track() throws', async () => {
    const { rearmWarning } = await import('../src/core/debug.ts');
    rearmWarning('no-client');
    rearmWarning('track-failed');
    setup({ global: false });
    const missing = await captureWarnings(async () => {
      await aiInteraction({ userId: 'u' }, () => 1);
      await aiInteraction({ userId: 'u' }, () => 1);
    });
    expect(missing.filter((w) => w.includes('no RudderStack client'))).toHaveLength(1);
    setup({
      analytics: {
        track() {
          throw new TypeError('write_key must be a string');
        },
      },
    });
    const failing = await captureWarnings(async () => {
      await aiInteraction({ userId: 'u' }, () => 1);
      await aiInteraction({ userId: 'u' }, () => 1);
    });
    expect(failing.filter((w) => w.includes('track() failed (TypeError)'))).toHaveLength(1);
  });

  it('handles client rejections without logging their secret-bearing errors', async () => {
    const secret = 'WRITE_KEY_SENTINEL';
    const error = Object.assign(new Error(`request failed with Basic ${secret}`), {
      config: { auth: { username: secret }, headers: { Authorization: `Basic ${secret}` } },
    });
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => undefined);
    vi.stubEnv('RUDDERSTACK_AI_DEBUG', '1');
    setup({ analytics: { track: () => Promise.reject(error) } });

    await expect(aiInteraction({ userId: 'u' }, () => 1)).resolves.toBe(1);
    await new Promise((resolve) => setImmediate(resolve));

    const output = debug.mock.calls.flat().map(String).join(' ');
    expect(output).toContain('analytics client rejected (ignored) (Error)');
    expect(output).not.toContain(secret);
    expect(output).not.toContain('Authorization');
    expect(output).not.toContain('Basic');
    vi.unstubAllEnvs();
    debug.mockRestore();
  });

  it('guards structural flush clients against unhandled rejections and secret-bearing logs', async () => {
    const secret = 'WRITE_KEY_SENTINEL';
    const error = Object.assign(new Error(`request failed with Basic ${secret}`), {
      config: { auth: { username: secret }, headers: { Authorization: `Basic ${secret}` } },
    });
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => undefined);
    vi.stubEnv('RUDDERSTACK_AI_DEBUG', '1');
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    class BaseAnalytics {
      flush(): Promise<never> {
        return Promise.reject(error);
      }
    }
    class SubclassAnalytics extends BaseAnalytics {
      track(): void {
        void this.flush();
      }
    }
    const delegate = { flush: () => Promise.reject(error) };
    const clients = [
      new SubclassAnalytics(),
      {
        flush: () => Promise.reject(error),
        track() {
          void this.flush();
        },
      },
      {
        flush: () => delegate.flush(),
        track() {
          void this.flush();
        },
      },
    ];

    try {
      for (const analytics of clients) {
        setup({ analytics });
        await expect(aiInteraction({ userId: 'u' }, () => 1)).resolves.toBe(1);
      }
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
      const output = debug.mock.calls.flat().map(String).join(' ');
      expect(output.match(/analytics flush rejected \(ignored\) \(Error\)/g)).toHaveLength(6);
      expect(output).not.toContain(secret);
      expect(output).not.toContain('Authorization');
      expect(output).not.toContain('Basic');
    } finally {
      process.off('unhandledRejection', onUnhandled);
      vi.unstubAllEnvs();
      debug.mockRestore();
    }
  });

  it('drops an event sent while no client is known; only the held prompt waits for one', async () => {
    setup({ global: false });
    const late = checkedClient();
    await aiInteraction({ userId: 'u', emitPrompt: false }, (i) => {
      i.recordToolCall(1, [{ id: 't1', name: 'x', error: false }]);
      i.recordCall({ provider: 'openai', model: 'm', inputTokens: 1, outputTokens: 1 });
      i.adoptAnalytics(late);
    });
    expect(late.names()).toEqual(['ai_response_received']);
  });

  it('fills every field of a shared state an older copy of the package created', async () => {
    const { vi } = await import('vitest');
    const KEY = Symbol.for('@rudderstack/ai.state');
    const holder = globalThis as Record<symbol, unknown>;
    const current = holder[KEY];
    // The 0.2.0 shape: no untracked store, no classifier, toolRules, redact or cookies settings.
    holder[KEY] = {
      config: { analytics: null, captureContent: false, emitLlmCalls: false },
      contextStore: (current as { contextStore: unknown }).contextStore,
      interactionStore: (current as { interactionStore: unknown }).interactionStore,
      prices: new Map(),
      recordedErrors: new WeakSet(),
      openInteractions: new Map(),
    };
    try {
      vi.resetModules();
      const fresh = (await import('../src/core/state.ts')).state;
      // The older copy's WeakSet stays shared; error types live beside it.
      const errors = await import('../src/core/errors.ts');
      const err = new Error('slow down');
      errors.markRecorded(err, 'rate_limit');
      expect(fresh.recordedErrors).toBeInstanceOf(WeakSet);
      expect(errors.wasRecorded(err)).toBe(true);
      expect(errors.answerErrorType(new Error('app', { cause: err }))).toBe('rate_limit');
      expect(fresh.untracked.getStore()).toBeUndefined();
      expect(fresh.config).toMatchObject({
        redact: true,
        identityFromCookies: true,
        toolBreakdown: false,
        classifier: null,
      });
      expect(fresh.config.toolRules).toBeInstanceOf(Map);
      expect(fresh.clients).toBeInstanceOf(Set);
    } finally {
      holder[KEY] = current;
      vi.resetModules();
    }
  });

  it('flushes every client it sent through and says whether classifications finished', async () => {
    // flush() reaches every client the SDK has seen: forget earlier tests' failing ones.
    state.clients.clear();
    const flushed: string[] = [];
    const client = (name: string) =>
      Object.assign(checkedClient(), {
        flush: () => {
          flushed.push(name);
          return Promise.resolve();
        },
      });
    const global = client('global');
    setup({ analytics: global });
    const perInteraction = client('interaction');
    const viaContext = client('context');
    await aiInteraction({ userId: 'u', analytics: perInteraction }, () => 1);
    await aiContext({ analytics: viaContext }, () => aiInteraction({ userId: 'u' }, () => 1));
    const { flush } = await import('../src/index.ts');
    await expect(flush()).resolves.toBe(true);
    expect(flushed.sort()).toEqual(['context', 'global', 'interaction']);
  });

  it('does not flush a task that chains to the interaction it runs in', async () => {
    let flushes = 0;
    const analytics = Object.assign(setup(), {
      flush: () => {
        flushes++;
      },
    });
    configure({ analytics });
    await aiInteraction({ userId: 'u' }, () =>
      aiTask('sub-agent', {}, (t) => t.recordCall({ model: 'm', inputTokens: 1, outputTokens: 1 })),
    );
    expect(flushes).toBe(0);
    await aiInteraction({ userId: 'u' }, () =>
      aiTask('handoff', { parentInteractionId: 'int_other' }, () => 1),
    );
    expect(flushes).toBe(1);
    await aiTask('cron', {}, () => 1);
    expect(flushes).toBe(2);
  });

  it('matches one call reported by a wrapper and a span only when the models agree', async () => {
    const analytics = setup();
    await aiInteraction({ userId: 'u' }, (i) => {
      const t = Date.now();
      i.recordCall({
        provider: 'openai',
        model: 'gpt-mock',
        inputTokens: 5,
        outputTokens: 1,
        startedAt: t,
        endedAt: t + 5,
      });
      // A span of another, overlapping call: not the same call.
      i.recordCall({
        provider: 'openai',
        model: 'other-model',
        inputTokens: 7,
        outputTokens: 2,
        startedAt: t,
        endedAt: t + 4,
        integration: 'tracing',
      });
      // The span of the wrapper's call (response model): the same call.
      i.recordCall({
        provider: 'openai',
        model: 'gpt-mock-2026-01-01',
        inputTokens: 5,
        outputTokens: 1,
        startedAt: t + 1,
        endedAt: t + 4,
        integration: 'tracing',
      });
    });
    expect(analytics.response()).toMatchObject({ llm_call_count: 2, total_input_tokens: 12 });
  });

  it('keeps the adapter numbers and fills missing fields when a span reported the call first', async () => {
    const analytics = setup({ prices: { 'gpt-mock': { inputPerMtok: 1, outputPerMtok: 1 } } });
    await aiInteraction({ userId: 'u' }, (i) => {
      const t = Date.now();
      i.recordCall({
        provider: 'openai',
        model: 'gpt-mock',
        usageKnown: false,
        startedAt: t,
        endedAt: t + 3,
        integration: 'tracing',
      });
      i.recordCall({
        provider: 'openai',
        model: 'gpt-mock',
        inputTokens: 1000,
        outputTokens: 1000,
        responseId: 'r1',
        finishReason: 'stop',
        startedAt: t,
        endedAt: t + 3,
        integration: 'openai',
      });
    });
    expect(analytics.response()).toMatchObject({
      llm_call_count: 1,
      total_input_tokens: 1000,
      total_cost_usd: 0.002,
      finish_reason: 'stop',
    });
  });

  it('matches a sub-millisecond call whose span starts a fraction of a millisecond later', async () => {
    const analytics = setup();
    await aiInteraction({ userId: 'u' }, (i) => {
      const t = Date.now();
      i.recordCall({
        provider: 'openai',
        model: 'm',
        inputTokens: 1,
        outputTokens: 1,
        startedAt: t + 0.0002,
        endedAt: t + 0.3,
        integration: 'tracing',
      });
      i.recordCall({
        provider: 'openai',
        model: 'm',
        inputTokens: 1,
        outputTokens: 1,
        startedAt: t,
        endedAt: t,
      });
    });
    expect(analytics.response().llm_call_count).toBe(1);
  });

  it('completes a wrapper call without an agent from an agent-tagged tool span', async () => {
    // The wrapper does not know the agent; the span does: one call, now attributed.
    const analytics = setup({ toolBreakdown: true });
    await aiInteraction({ userId: 'u' }, (i) => {
      i.recordToolCall(1, [{ id: 'call_1', name: 'search' }]);
      i.recordToolCall(1, [
        { name: 'search', agentName: 'researcher', parentTool: 'Task', span: true },
      ]);
    });
    expect(analytics.response()).toMatchObject({
      tool_call_count: 1,
      tool_breakdown: [
        { tool_name: 'search', call_count: 1, agent_name: 'researcher', parent_tool: 'Task' },
      ],
    });
  });

  it('completes the wrapper-counted call of a tool span without a call id', async () => {
    const analytics = setup({
      toolBreakdown: true,
      eventRules: { tools: { lookup: 'looked_up' } },
    });
    await aiInteraction({ userId: 'u' }, (i) => {
      i.recordToolCall(1, [{ id: 'call_1', name: 'lookup', args: { q: 1 } }]);
      i.recordToolCall(1, [{ name: 'lookup', error: false, durationMs: 12, span: true }]);
    });
    expect(analytics.response()).toMatchObject({
      tool_call_count: 1,
      tool_breakdown: [
        {
          tool_name: 'lookup',
          call_count: 1,
          error_count: 0,
          duration_ms: 12,
          measured_count: 1,
          max_duration_ms: 12,
        },
      ],
    });
    expect(analytics.one('looked_up').properties).toMatchObject({
      tool_call_id: 'call_1',
      tool_status: 'success',
    });
  });

  it('treats empty ids and feature as absent: the context applies', async () => {
    const analytics = setup();
    await aiContext(
      { userId: 'ctx_user', feature: 'ctx_feature', conversationId: 'ctx_conv' },
      () =>
        aiInteraction({ userId: '', anonymousId: '', feature: '', conversationId: '' }, () => 1),
    );
    expect(analytics.one('ai_response_received')).toMatchObject({
      userId: 'ctx_user',
      properties: { feature: 'ctx_feature', conversation_id: 'ctx_conv' },
    });
  });

  it('trackAction: an empty conversation falls back to the context; empty details are omitted', async () => {
    const analytics = setup();
    aiContext({ conversationId: 'ctx_conv', userId: 'u' }, () => {
      trackAction({ actionType: 'copied_response', interactionId: 'i1', conversationId: '' });
      trackAction({ actionType: 'copied_response', interactionId: 'i2', actionDetails: {} });
      trackAction({
        actionType: 'feedback_given',
        interactionId: 'i3',
        actionDetails: { feedback_text: 'text without capture' },
      });
    });
    const actions = analytics.named('ai_user_action').map((e) => e.properties);
    expect(actions.map((p) => p.conversation_id)).toEqual(['ctx_conv', 'ctx_conv', 'ctx_conv']);
    for (const p of actions) expect(p).not.toHaveProperty('action_details');
  });

  it('keeps a returned async generator open and runs its reads inside the interaction', async () => {
    const analytics = setup();
    const gen = await aiInteraction({ userId: 'u' }, () =>
      (async function* () {
        currentInteraction()!.recordCall({ model: 'm', inputTokens: 2, outputTokens: 3 });
        yield 'a';
      })(),
    );
    expect(analytics.named('ai_response_received')).toEqual([]);
    const items: string[] = [];
    for await (const x of gen) items.push(x);
    expect(items).toEqual(['a']);
    expect(analytics.response()).toMatchObject({ llm_call_count: 1, response_status: 'success' });
  });

  it('a cookie userId never overrides an explicit anonymous visitor', async () => {
    const { getEncryptedValue } = await import('@rudderstack/analytics-js-cookies');
    const analytics = setup();
    const cookies = `rl_user_id=${encodeURIComponent(getEncryptedValue('stale_user') ?? '')}`;
    await aiInteraction({ anonymousId: 'anon_1', cookies }, () => 1);
    await aiInteraction({ cookies }, () => 1);
    const [anon, cookie] = analytics.named('ai_response_received');
    expect(anon).toMatchObject({ anonymousId: 'anon_1' });
    expect(anon).not.toHaveProperty('userId');
    expect(cookie).toMatchObject({ userId: 'stale_user' });
  });
});
