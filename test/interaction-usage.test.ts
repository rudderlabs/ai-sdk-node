import { expect, it, vi } from 'vitest';
import {
  startInteraction,
  type Interaction,
  type LlmCall,
  type InteractionUsage,
} from '../src/index.ts';
import { setup } from './helpers.ts';
import { expectUsageToMatch } from './interaction-helpers.ts';

it('reads only completed segment usage without changing deduplication, pricing, or emission', () => {
  let interaction: Interaction;
  let readInCallback = false;
  const observed: number[] = [];
  const credits = vi.fn(() => {
    if (readInCallback) observed.push(interaction.usage().callCount);
    return 2;
  });
  const analytics = setup({ defaultPrices: false, limits: { maxCallsPerInteraction: 3 }, credits });
  const span = {
    traceId: 'trace',
    start: 1,
    end: 2,
    usage: true,
    output: true,
    error: false,
    llm: true,
    ancestors: [],
    requestModel: 'usage-model',
  };
  const agent = {
    provider: 'openai',
    model: 'usage-model',
    agentName: 'agent',
    inputTokens: 10,
    outputTokens: 5,
    costUsd: 0.01,
  };
  const child: LlmCall = {
    ...agent,
    endedAt: span.end,
    integration: 'tracing',
    spanSource: { ...span, spanId: 'child', parentSpanId: 'bridge' },
  };
  const run = (read: boolean) => {
    readInCallback = read;
    interaction = startInteraction({ userId: 'u', emitPrompt: false });
    interaction.recordCall(child);
    const first: InteractionUsage | undefined = read ? interaction.usage() : undefined;
    if (first)
      expect(first).toMatchObject({ callCount: 1, totalTokens: 15, costUsd: 0.01, credits: 2 });
    interaction.recordCall({
      ...agent,
      inputTokens: 100,
      endedAt: span.end,
      integration: 'tracing',
      spanSource: { ...span, spanId: 'parent' },
    });
    interaction.recordSpanAncestry('trace', 'bridge', 'parent');
    interaction.recordCall({ ...agent, callPurpose: 'in-tool', costUsd: undefined });
    if (read) {
      const calls = analytics.events.length;
      const priced = credits.mock.calls.length;
      const later = interaction.usage();
      expect(later).toMatchObject({
        callCount: 2,
        totalTokens: 30,
        breakdown: [
          { agentName: 'agent', costUsd: 0.01 },
          { agentName: 'agent', callPurpose: 'in-tool' },
        ],
      });
      expect(later).not.toHaveProperty('costUsd');
      expect(later.breakdown[1]).not.toHaveProperty('costUsd');
      expect(interaction.usage()).toStrictEqual(later);
      later.breakdown[0]!.costUsd = 99;
      expect(interaction.usage().breakdown[0]!.costUsd).toBe(0.01);
      expect(first?.callCount).toBe(1);
      expect(analytics.events).toHaveLength(calls);
      expect(credits).toHaveBeenCalledTimes(priced);
    }
    interaction.recordCall(agent);
    interaction.end();
    const properties = analytics.events.at(-1)!.properties;
    expectUsageToMatch(interaction, properties);
    expect(interaction.usage()).toMatchObject({ callCount: 3, totalTokens: 45 });
    const {
      interaction_id: _interactionId,
      conversation_id: _conversationId,
      latency_ms: _latency,
      ...comparable
    } = properties;
    return comparable;
  };
  expect(run(true)).toStrictEqual(run(false));
  expect(observed).toEqual([0, 1, 1, 2]);

  interaction = startInteraction({ userId: 'u' });
  interaction.recordCall(agent);
  interaction.pause();
  expectUsageToMatch(interaction, {});
  interaction.recordCall(agent);
  interaction.end();
  expect(interaction.usage()).toMatchObject({ callCount: 1, costUsd: 0.01 });
  expectUsageToMatch(interaction, analytics.events.at(-1)!.properties);
});

it('keeps the whole breakdown when the event trims it to fit', () => {
  const analytics = setup({ defaultPrices: false });
  const interaction = startInteraction({ userId: 'u' });
  for (let index = 0; index < 120; index++)
    interaction.recordCall({ agentName: `${index}-${'a'.repeat(300)}`, costUsd: 0.01 });
  interaction.end();
  const { properties } = analytics.one('ai_response_received');
  expect((properties.usage_breakdown as unknown[]).length).toBeLessThan(120);
  expect(interaction.usage()).toMatchObject({ callCount: 120, costUsd: 1.2 });
  expect(interaction.usage().breakdown).toHaveLength(120);
});
