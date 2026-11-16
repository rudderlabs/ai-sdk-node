// Mastra exposes the AI SDK's unified finish reason rather than Anthropic's raw stop reason.
// Everything else (tokens, model, tool calls and cost) is derived from the recorded traffic.
import {
  assertAiEvents,
  expectedCost,
  expectedInteractions,
  EXAMPLE_IDENTITY,
  providerFacts,
  type Cassette,
  type TrackedEvent,
} from '@internal/testkit';

export function checkEvents(events: TrackedEvent[], cassette: Cassette): void {
  const responses = events.filter((e) => e.event === 'ai_response_received');
  if (responses.length !== 1)
    throw new Error(`expected one Mastra answer, got ${responses.length}`);
  const calls = providerFacts(cassette);
  const expected = expectedInteractions(calls, responses)[0]!;
  const finish = expected.finish_reason;
  const unified =
    finish === 'end_turn' || finish === 'stop_sequence'
      ? 'stop'
      : finish === 'tool_use'
        ? 'tool-calls'
        : finish === 'max_tokens'
          ? 'length'
          : finish;
  assertAiEvents(events, {
    ...expected,
    finish_reason: unified,
    provider: 'anthropic',
    identity: EXAMPLE_IDENTITY,
    cost_usd: expectedCost(
      calls.map((c) => c.usage),
      {
        inputPerMtok: 1,
        outputPerMtok: 5,
        cachedInputPerMtok: 0.1,
        cacheWritePerMtok: 1.25,
        cacheWrite1hPerMtok: 2,
      },
    ),
  });
}
