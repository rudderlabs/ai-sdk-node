/* eslint-disable @typescript-eslint/no-deprecated -- fixtures exercise supported legacy markers */
import { readFileSync } from 'node:fs';
import type { SDKMessage, SDKResultMessage } from '@anthropic-ai/claude-agent-sdk';
import { describe, expect, it, vi } from 'vitest';
import { aiInteraction, trackAction, type ResponseStatus } from '../src/index.ts';
import { normalizePropertyKey } from '../src/core/content.ts';
import { canonicalModel } from '../src/core/provider-normalization.ts';
import { recordClaudeResult, trackMessages } from '../src/claude-agent-sdk/index.ts';
import { setup } from './helpers.ts';

interface PropertyCase {
  input: string;
  scope?: 'tool';
  expected: { normalized: string; content: boolean; reserved: boolean };
}
interface CallCase {
  name: string;
  adapter?: undefined;
  input: {
    provider: string;
    prices?: Record<string, { input_per_mtok: number; output_per_mtok: number }>;
    credits?: Record<string, number>;
    reports: Array<{
      model?: string;
      response_id?: string;
      provider?: string;
      source: 'wrapper' | 'span';
      input_tokens: number;
      output_tokens: number;
      started_at?: number;
      ended_at?: number;
    }>;
  };
  expected: {
    primary_model?: string;
    llm_call_count: number;
    call_events: number;
    total_input_tokens: number;
    total_output_tokens: number;
    total_cost_usd?: number;
    total_credits?: number;
    groups: Array<{ model: string | null; call_count: number }>;
  };
}
interface ClaudeCallCase {
  name: string;
  adapter: 'claude-agent-sdk';
  input: Omit<CallCase['input'], 'reports'> & {
    messages: SDKMessage[];
    resumed: boolean;
    standalone?: boolean;
  };
  expected: CallCase['expected'];
}
interface StatusCase {
  name: string;
  input: Array<{
    op: 'call' | 'hint' | 'note' | 'end';
    status?: ResponseStatus;
    error_type?: string;
    finish_reason?: string;
  }>;
  expected: { response_status: ResponseStatus; error_type?: string };
}
const fixture = JSON.parse(
  readFileSync(new URL('../spec/fixtures/audit-normalisation-v0.1.json', import.meta.url), 'utf8'),
) as {
  property_names: PropertyCase[];
  canonical_models: Array<{ input: string; expected: string }>;
  calls: Array<CallCase | ClaudeCallCase>;
  statuses: StatusCase[];
};

describe('shared audit property normalization', () => {
  it.each(fixture.property_names)('$input', async ({ input: key, scope, expected }) => {
    expect(normalizePropertyKey(key)).toBe(expected.normalized);
    const warnings = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const analytics = setup();
      for (let n = 0; n < 2; n++) {
        trackAction({
          userId: 'u',
          conversationId: 'c',
          interactionId: 'i',
          actionType: 'feedback_given',
          actionDetails: { [key]: 'private' },
        });
      }
      for (const event of analytics.named('ai_user_action')) {
        expect(Object.hasOwn(event.properties.action_details ?? {}, key)).toBe(!expected.content);
      }
      expect(
        warnings.mock.calls.filter(([message]) =>
          String(message).includes(`custom property ${key} `),
        ),
      ).toHaveLength(expected.content ? 1 : 0);
      // Capture-on isolates reservation from content suppression. Optional SDK fields are set.
      const guarded = setup({
        captureContent: true,
        eventRules: {
          tools: { search: { event: 'searched', properties: () => ({ [key]: 'private' }) } },
        },
      });
      await aiInteraction({ userId: 'u', agentVersion: 'v1' }, (interaction) => {
        if (scope === 'tool') {
          interaction.recordToolCall(1, [{ id: 't', name: 'search' }]);
          interaction.recordToolResult('t', { error: false, result: 'ok' });
        }
        interaction.end({ extraProperties: { [key]: 'private' } });
      });
      const properties = scope === 'tool' ? guarded.one('searched').properties : guarded.response();
      // Canonical wire keys can still be present with the SDK's own value.
      expect(properties[key] === 'private').toBe(!expected.reserved);
    } finally {
      warnings.mockRestore();
    }
  });
});

describe('shared audit canonical models', () => {
  it.each(fixture.canonical_models)('$input -> $expected', async ({ input, expected }) => {
    expect(canonicalModel(input)).toBe(expected);
    const analytics = setup({
      emitLlmCalls: true,
      prices: { [input]: { inputPerMtok: 2, outputPerMtok: 4 } },
      credits: (call) => (call.model === input ? 7 : undefined),
    });
    await aiInteraction({ userId: 'u' }, (interaction) => {
      interaction.recordCall({ model: input, inputTokens: 1000, outputTokens: 500 });
      interaction.primaryModel(input);
    });
    expect(analytics.response()).toMatchObject({
      primary_model: expected,
      total_cost_usd: 0.004,
      total_credits: 7,
      usage_breakdown: [expect.objectContaining({ model: expected })],
    });
    expect(analytics.one('ai_llm_response_received').properties.model).toBe(expected);
  });

  it.each(fixture.calls.filter((test): test is CallCase => !test.adapter))(
    '$name',
    async ({ input, expected }) => {
      const analytics = setup({
        emitLlmCalls: true,
        prices: Object.fromEntries(
          Object.entries(input.prices ?? {}).map(([model, price]) => [
            model,
            {
              inputPerMtok: price.input_per_mtok,
              outputPerMtok: price.output_per_mtok,
            },
          ]),
        ),
        credits: (call) => input.credits?.[call.model ?? ''],
      });
      await aiInteraction({ userId: 'u' }, (interaction) => {
        for (const report of input.reports)
          interaction.recordCall({
            provider: report.provider ?? input.provider,
            model: report.model,
            responseId: report.response_id,
            inputTokens: report.input_tokens,
            outputTokens: report.output_tokens,
            startedAt: report.started_at,
            endedAt: report.ended_at,
            integration: report.source === 'span' ? 'tracing' : 'anthropic',
          });
      });
      const { call_events, groups, ...response } = expected;
      expect(analytics.response()).toMatchObject(response);
      expect(analytics.named('ai_llm_response_received')).toHaveLength(call_events);
      const breakdown = analytics.response().usage_breakdown as Array<{
        model: string;
        call_count: number;
      }>;
      expect(breakdown.map(({ model, call_count }) => ({ model, call_count }))).toEqual(groups);
    },
  );
});

describe('shared audit Claude Agent SDK accounting', () => {
  it.each(
    fixture.calls.filter((test): test is ClaudeCallCase => test.adapter === 'claude-agent-sdk'),
  )('$name', async ({ input, expected }) => {
    const creditedModels: string[] = [];
    const analytics = setup({
      emitLlmCalls: true,
      prices: Object.fromEntries(
        Object.entries(input.prices ?? {}).map(([model, price]) => [
          model,
          { inputPerMtok: price.input_per_mtok, outputPerMtok: price.output_per_mtok },
        ]),
      ),
      credits: (call) => {
        creditedModels.push(call.model!);
        const perCall = input.credits?.[call.model ?? ''];
        return perCall === undefined ? undefined : perCall * call.callCount;
      },
    });
    await aiInteraction({ userId: 'u' }, async (interaction) => {
      if (input.standalone) {
        recordClaudeResult(input.messages.at(-1) as SDKResultMessage, { interaction, end: false });
        return;
      }
      async function* messages() {
        yield* input.messages;
      }
      for await (const _ of trackMessages(messages(), { resumed: input.resumed }));
    });
    const { call_events, groups, ...response } = expected;
    expect(analytics.response()).toMatchObject(response);
    expect(analytics.named('ai_llm_response_received')).toHaveLength(call_events);
    expect(creditedModels.sort()).toEqual(Object.keys(input.credits!).sort());
    const breakdown = analytics.response().usage_breakdown as Array<{
      model: string;
      call_count: number;
    }>;
    expect(breakdown.map(({ model, call_count }) => ({ model, call_count }))).toEqual(groups);
    for (const event of analytics.named('ai_llm_response_received')) {
      expect(event.properties.model).toBe(expected.primary_model);
    }
  });
});

describe('shared audit status precedence', () => {
  it.each(fixture.statuses)('$name', async ({ input, expected }) => {
    const analytics = setup();
    await aiInteraction({ userId: 'u' }, (interaction) => {
      for (const step of input) {
        if (step.op === 'call')
          interaction.recordCall({
            model: 'm',
            errorType: step.error_type,
            finishReason: step.finish_reason,
          });
        else if (step.op === 'end')
          interaction.end({ status: step.status, errorType: step.error_type });
        else if (step.op === 'note') interaction.noteOutcome(step.status!, step.error_type);
        else interaction.hintOutcome(step.status!, step.error_type);
      }
    });
    const response = analytics.response();
    expect({
      response_status: response.response_status,
      ...(response.error_type === undefined ? {} : { error_type: response.error_type }),
    }).toEqual(expected);
  });
});
