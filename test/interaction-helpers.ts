import { startInteraction, type Interaction, type PausedInteraction } from '../src/index.ts';
import { expect } from 'vitest';

export function expectUsageToMatch(interaction: Interaction, properties: Record<string, unknown>) {
  expect(interaction.usage()).toStrictEqual({
    callCount: properties.llm_call_count ?? 0,
    inputTokens: properties.total_input_tokens ?? 0,
    outputTokens: properties.total_output_tokens ?? 0,
    totalTokens: properties.total_tokens ?? 0,
    cachedInputTokens: properties.total_cached_input_tokens ?? 0,
    cacheWriteTokens: properties.total_cache_write_tokens ?? 0,
    ...('total_reasoning_tokens' in properties && {
      reasoningTokens: properties.total_reasoning_tokens,
    }),
    ...('total_cost_usd' in properties && { costUsd: properties.total_cost_usd }),
    ...('total_cost_source' in properties && { costSource: properties.total_cost_source }),
    ...('total_credits' in properties && { credits: properties.total_credits }),
    breakdown: ((properties.usage_breakdown ?? []) as Record<string, unknown>[]).map((entry) =>
      Object.fromEntries(
        Object.entries(entry).map(([key, value]) => [
          key.replace(/_([a-z0-9])/g, (_, letter: string) => letter.toUpperCase()),
          value,
        ]),
      ),
    ),
  });
}

export const pauseAndContinue = (
  mode: string,
  portable: (snapshot: PausedInteraction | undefined) => PausedInteraction,
) => {
  return (i: Interaction): Interaction => {
    const snapshot = i.pause();
    if (mode === 'in-process') {
      i.resume();
      return i;
    }
    return startInteraction({ resume: portable(snapshot) });
  };
};
