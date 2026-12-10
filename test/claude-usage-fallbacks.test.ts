import type { SDKMessage, SDKResultMessage } from '@anthropic-ai/claude-agent-sdk';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import reasoningFixture from '../spec/fixtures/claude-reasoning-without-output-v0.1.json' with { type: 'json' };
import restoredFixture from '../spec/fixtures/claude-restored-usage-v0.1.json' with { type: 'json' };
import titleFixture from '../spec/fixtures/claude-title-call-v0.1.json' with { type: 'json' };
import { recordClaudeResult, trackMessages } from '../src/claude-agent-sdk/index.ts';
import { registerPrice, startInteraction } from '../src/index.ts';
import { setup } from './helpers.ts';
import { consumeMessages, sdkErrorStream, titleCallTurn } from './stream-helpers.ts';

const turn = titleCallTurn(titleFixture);

const stream = sdkErrorStream;

const consume = consumeMessages;

describe('SDK-6031 Claude usage', () => {
  it.each(restoredFixture.cases)(
    'detects restored usage: $name',
    async ({ messages, expected }) => {
      const analytics = setup();
      for (const [model, price] of Object.entries(restoredFixture.prices))
        registerPrice(model, price);
      const session_id = randomUUID();
      const items = structuredClone(messages).map((m) => ({ ...m, session_id })) as SDKMessage[];
      await consume(trackMessages(stream(items), { userId: 'u' }));
      expect(analytics.response().total_cost_usd).toBeCloseTo(expected.total_cost_usd, 10);
      expect(analytics.response().llm_call_count).toBe(expected.llm_call_count);
    },
  );
  it('keeps the first turn SDK cost when the main model includes a title call', async () => {
    const analytics = setup();
    const items = turn();
    expect(await consume(trackMessages(stream(items), { userId: 'u' }))).toEqual(items);
    expect(analytics.response()).toMatchObject({ total_cost_usd: 0.0048, llm_call_count: 1 });
  });

  it.each([true, false])(
    'counts an empty final assistant with usage (result: %s)',
    async (hasResult) => {
      const analytics = setup();
      const items = turn();
      const first = items[0] as Extract<SDKMessage, { type: 'assistant' }>;
      items.splice(1, 0, {
        ...first,
        message: { ...first.message, id: 'empty-final', content: [] },
      });
      if (!hasResult) items.pop();
      await consume(trackMessages(stream(items), { userId: 'u' }));
      expect(analytics.response().llm_call_count).toBe(2);
    },
  );

  it('counts an empty final assistant when only aggregate result usage is available', async () => {
    const analytics = setup();
    const items = turn();
    const first = items[0] as Extract<SDKMessage, { type: 'assistant' }>;
    items.splice(1, 0, { ...first, message: { ...first.message, id: 'empty-final', content: [] } });
    (items[2] as SDKResultMessage).modelUsage = {};
    await consume(trackMessages(stream(items), { userId: 'u' }));
    expect(analytics.response().llm_call_count).toBe(2);
  });

  it.each([
    { name: 'model switching', duplicate: false, subagent: false },
    { name: 'deduplicated message IDs', duplicate: true, subagent: false },
    { name: 'subagent exclusion', duplicate: false, subagent: true },
  ])(
    'counts main-loop calls across models without model usage: $name',
    async ({ duplicate, subagent }) => {
      const analytics = setup();
      const items = turn();
      const first = items[0] as Extract<SDKMessage, { type: 'assistant' }>;
      const second = {
        ...first,
        uuid: randomUUID(),
        message: { ...first.message, id: 'opus-reply', model: 'claude-opus-4-1' },
      };
      const result = items[1] as SDKResultMessage;
      result.modelUsage = {};
      result.num_turns = 2;
      items.splice(1, 0, second);
      if (duplicate) items.splice(2, 0, structuredClone(second));
      if (subagent)
        items.splice(
          2,
          0,
          ...['subagent-first', 'subagent-reply'].map((id) => ({
            ...second,
            uuid: randomUUID(),
            parent_tool_use_id: 'subagent-task',
            message: { ...second.message, id },
          })),
        );
      await consume(trackMessages(stream(items), { userId: 'u' }));
      expect(analytics.response().llm_call_count).toBe(2);
    },
  );

  it.each([0, 1, 4])(
    'keeps the no-group fallback without model usage (num_turns: %s)',
    async (numTurns) => {
      const analytics = setup();
      const result = turn()[1] as SDKResultMessage;
      result.modelUsage = {};
      result.num_turns = numTurns;
      await consume(trackMessages(stream([result]), { userId: 'u' }));
      expect(analytics.response().llm_call_count).toBe(Math.max(numTurns, 1));
    },
  );

  it('keeps the observed provider when a resumed result uses a provider-neutral model ID', async () => {
    const analytics = setup();
    const items = turn();
    const result = items[1] as SDKResultMessage;
    result.modelUsage['claude-sonnet-4-5']!.provider = 'bedrock';
    await consume(trackMessages(stream(items), { userId: 'u', resumed: true }));
    expect(analytics.response().primary_provider).toBe('aws.bedrock');
  });

  it.each([
    ['us.anthropic.claude-sonnet-4-5-20250929-v1:0', 'aws.bedrock'],
    ['eu.anthropic.claude-sonnet-4-5-20250929-v1:0', 'aws.bedrock'],
    ['claude-sonnet-4-5@20250929', 'gcp.vertex_ai'],
  ])('derives the result provider from %s', async (model, provider) => {
    const analytics = setup({ emitLlmCalls: true });
    const items = turn();
    const assistant = items[0] as Extract<SDKMessage, { type: 'assistant' }>;
    assistant.message.model = model;
    const result = items[1] as SDKResultMessage;
    result.modelUsage = {};
    await consume(trackMessages(stream(items), { userId: 'u' }));
    expect(analytics.response()).toMatchObject({
      primary_provider: provider,
      total_cost_usd: 0.0048,
    });
    expect(analytics.one('ai_llm_response_received').properties.provider).toBe(provider);
  });

  it.each([undefined, 'success'] as const)(
    'documents early end with explicit status %s',
    async (status) => {
      const analytics = setup();
      const interaction = startInteraction({ userId: 'u' });
      const tracked = trackMessages(stream(turn()), { interaction });
      await tracked.next(); // tracking has started, but the result has not arrived
      interaction.end(status ? { status } : {});
      await consume(tracked);
      expect(analytics.response()).toMatchObject({
        response_status: status ?? 'cancelled',
        llm_call_count: 0,
      });
    },
  );
});

describe('SDK-7572 Claude thinking tokens without an output total', () => {
  const frames = (messages: unknown[]) => {
    const session_id = randomUUID();
    return structuredClone(messages).map((m) => ({ ...(m as object), session_id })) as SDKMessage[];
  };
  describe.each([false, true])('captureContent: %s', (captureContent) => {
    it.each(reasoningFixture.cases)('streamed: $name', async ({ messages, expected }) => {
      const analytics = setup({ emitLlmCalls: true, captureContent });
      await consume(trackMessages(stream(frames(messages)), { userId: 'u' }));
      expect(analytics.response()).toMatchObject(expected);
    });
  });
  it.each(reasoningFixture.cases)('standalone result: $name', ({ messages, expected }) => {
    const analytics = setup({ emitLlmCalls: true });
    recordClaudeResult(frames(messages).at(-1) as SDKResultMessage, { userId: 'u' });
    expect(analytics.response()).toMatchObject(expected);
  });
});
