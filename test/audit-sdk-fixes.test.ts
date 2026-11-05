/* eslint-disable @typescript-eslint/no-deprecated -- regression coverage for supported legacy markers */
import { describe, expect, it, vi } from 'vitest';
import { aiInteraction, configure, trackAction } from '../src/index.ts';
import { canonicalModel } from '../src/core/provider-normalization.ts';
import { setup } from './helpers.ts';

const contentNames = [
  'prompt_text',
  'response_text',
  'feedback_text',
  'intent_summary',
  'explanation',
  'call_reason',
  'capability_detail',
];
const variants = (name: string): string[] => {
  const camel = name.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
  return [
    ...new Set([
      name,
      camel,
      camel[0]!.toUpperCase() + camel.slice(1),
      name.toUpperCase(),
      name.replaceAll('_', '-'),
      name.replaceAll('_', ' '),
    ]),
  ];
};

describe('audit content and reserved property guards', () => {
  it.each(contentNames.flatMap(variants))('guards %s and names it in one warning', (key) => {
    const analytics = setup();
    const warnings = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const send = (captureContent: boolean) => {
      configure({ captureContent });
      trackAction({
        userId: 'u',
        conversationId: 'c',
        interactionId: 'i',
        actionType: 'feedback_given',
        actionDetails: { [key]: 'private', promptLength: 4, cardKinds: ['text'] },
      });
    };
    send(false);
    send(false);
    for (const event of analytics.named('ai_user_action')) {
      expect(event.properties.action_details).toEqual({ promptLength: 4, cardKinds: ['text'] });
    }
    expect(
      warnings.mock.calls.filter(([m]) => String(m).includes(`custom property ${key} `)),
    ).toHaveLength(1);
    send(true);
    expect(analytics.named('ai_user_action').at(-1)!.properties.action_details).toEqual({
      [key]: 'private',
      promptLength: 4,
      cardKinds: ['text'],
    });
    warnings.mockRestore();
  });

  it.each([false, true])(
    'blocks SDK-owned casing variants with capture=%s',
    async (captureContent) => {
      const analytics = setup({
        eventRules: {
          tools: {
            search: {
              event: 'searched',
              properties: () => ({
                ToolName: 'spoof',
                'tool-status': 'error',
                PromptText: 'private',
                promptLength: 3,
              }),
            },
          },
        },
      });
      await aiInteraction({ userId: 'u', captureContent }, (interaction) => {
        interaction.recordToolCall(1, [{ id: 't', name: 'search' }]);
        interaction.recordToolResult('t', { error: false });
        interaction.end({
          extraProperties: {
            PrimaryModel: 'spoof',
            responseStatus: 'error',
            'total-cost-usd': 42,
            'Conversation Id': 'spoof',
            PromptText: 'private',
            promptLength: 3,
            cardKinds: ['text'],
          },
        });
      });
      const response = analytics.response();
      for (const key of [
        'PrimaryModel',
        'responseStatus',
        'total-cost-usd',
        'Conversation Id',
        'PromptText',
      ])
        expect(response).not.toHaveProperty(key);
      expect(response).toMatchObject({
        response_status: 'success',
        promptLength: 3,
        cardKinds: ['text'],
      });
      expect(analytics.one('searched').properties).toMatchObject({
        tool_name: 'search',
        tool_status: 'success',
        promptLength: 3,
      });
      for (const key of ['ToolName', 'tool-status', 'PromptText'])
        expect(analytics.one('searched').properties).not.toHaveProperty(key);
    },
  );
});

describe('audit app failure markers', () => {
  it.each(['timeout', 'rate_limit', 'api_error'])(
    'preserves %s across generic app markers',
    async (errorType) => {
      for (const marker of ['noteOutcome', 'hintOutcome', 'end'] as const) {
        const analytics = setup();
        await aiInteraction({ userId: 'u' }, (interaction) => {
          interaction.recordCall({ provider: 'anthropic', model: 'claude-opus-5', errorType });
          if (marker === 'end') interaction.end({ status: 'error', errorType: 'app_error' });
          else interaction[marker]('error', 'app_error');
        });
        expect(analytics.response()).toMatchObject({
          response_status: errorType === 'timeout' ? 'timeout' : 'error',
          error_type: errorType,
        });
      }
    },
  );

  it.each(['no failure', 'retry', 'specific', 'success'])(
    'retains app marker behavior: %s',
    async (scenario) => {
      const analytics = setup();
      await aiInteraction({ userId: 'u' }, (interaction) => {
        if (scenario !== 'no failure') interaction.recordCall({ model: 'm', errorType: 'timeout' });
        if (scenario === 'retry') interaction.recordCall({ model: 'm' });
        interaction.noteOutcome(
          scenario === 'success' ? 'success' : 'error',
          scenario === 'specific' ? 'validation' : 'app_error',
        );
      });
      expect(analytics.response()).toMatchObject({
        response_status: scenario === 'success' ? 'success' : 'error',
        ...(scenario === 'success'
          ? {}
          : { error_type: scenario === 'specific' ? 'validation' : 'app_error' }),
      });
    },
  );
});

const modelCases = [
  ['claude-haiku-4-5-20251001', 'claude-haiku-4-5'],
  ['anthropic.claude-haiku-4-5-20251001-v1:0', 'claude-haiku-4-5'],
  ...['us', 'eu', 'apac', 'global'].map((prefix) => [
    `${prefix}.anthropic.claude-opus-5-v2:1`,
    'claude-opus-5',
  ]),
  ['claude-haiku-4-5@20251001', 'claude-haiku-4-5'],
  ['claude-3-5-sonnet-v2@20241022', 'claude-3-5-sonnet'],
  ['anthropic.claude-3-5-sonnet-20241022-v2:0', 'claude-3-5-sonnet'],
  ['claude-sonnet-5', 'claude-sonnet-5'],
  ['claude-sonnet-5-5', 'claude-sonnet-5-5'],
  ['gpt-4o-2024-08-06', 'gpt-4o-2024-08-06'],
  ['gemini-2.5-pro', 'gemini-2.5-pro'],
];
describe('audit canonical models', () => {
  it('keeps distinct Claude families in separate usage groups and prices them separately', async () => {
    const analytics = setup({
      prices: {
        'claude-sonnet-5': { inputPerMtok: 2, outputPerMtok: 4 },
        'claude-sonnet-5-5': { inputPerMtok: 3, outputPerMtok: 6 },
      },
    });
    await aiInteraction({ userId: 'u' }, (interaction) => {
      for (const model of ['claude-sonnet-5', 'us.anthropic.claude-sonnet-5-5-20251001-v1:0'])
        interaction.recordCall({
          provider: 'aws.bedrock',
          model,
          inputTokens: 1000,
          outputTokens: 500,
        });
    });
    expect(analytics.response()).toMatchObject({
      primary_model: 'claude-sonnet-5-5',
      total_cost_usd: 0.01,
      usage_breakdown: [
        expect.objectContaining({ model: 'claude-sonnet-5', call_count: 1, cost_usd: 0.004 }),
        expect.objectContaining({ model: 'claude-sonnet-5-5', call_count: 1, cost_usd: 0.006 }),
      ],
    });
  });

  it.each(modelCases)('canonicalizes %s to %s in shared recording', async (raw, expected) => {
    expect(canonicalModel(raw)).toBe(expected);
    const analytics = setup({
      emitLlmCalls: true,
      prices: { [raw]: { inputPerMtok: 2, outputPerMtok: 4 } },
    });
    await aiInteraction({ userId: 'u' }, (interaction) => {
      interaction.recordCall({ model: raw, inputTokens: 1000, outputTokens: 500 });
      interaction.primaryModel(raw);
    });
    expect(analytics.response()).toMatchObject({
      primary_model: expected,
      total_cost_usd: 0.004,
      usage_breakdown: [expect.objectContaining({ model: expected })],
    });
    expect(analytics.one('ai_llm_response_received').properties.model).toBe(expected);
  });
});
