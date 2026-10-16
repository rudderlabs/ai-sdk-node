// Expected events of one claude-agent-sdk run: values from the cassette. Used by the e2e test
// (replayed cassette) and by scripts/run-tier.mjs (live recording).
import {
  assertAiEvents,
  EXAMPLE_IDENTITY,
  expectedInteractions,
  providerFacts,
  type Cassette,
  type TrackedEvent,
} from '@internal/testkit';

export const ready = (events: TrackedEvent[]): boolean =>
  events.some((e) => e.event === 'ai_response_received');

export function checkEvents(events: TrackedEvent[], cassette: Cassette): void {
  const responses = events.filter((e) => e.event === 'ai_response_received');
  const [expected] = expectedInteractions(providerFacts(cassette), responses);
  assertAiEvents(events, {
    ...expected!,
    // The Claude Agent SDK reports no thinking-token count (docs/events.md), so none is summed.
    usage: { ...expected!.usage, reasoning: 0 },
    // `mcp__orders__lookup_order` matches the `lookup_order` row whose mcp_server is `orders`.
    tools: expected!.tools,
    identity: EXAMPLE_IDENTITY,
    provider: 'anthropic',
  });
}
