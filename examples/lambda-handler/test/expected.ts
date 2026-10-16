// Expected events of one lambda-handler invocation: values from the cassette. Used by the e2e test
// (replayed cassette) and by scripts/run-tier.mjs (live recording).
import {
  assertAiEvents,
  expectedInteractions,
  providerFacts,
  type Cassette,
  type TrackedEvent,
} from '@internal/testkit';

// The classification is flushed with the answer, before the handler returns.
export const ready = (events: TrackedEvent[]): boolean =>
  events.some((e) => e.event === 'ai_interaction_classified');

export function checkEvents(events: TrackedEvent[], cassette: Cassette): void {
  const responses = events.filter((e) => e.event === 'ai_response_received');
  const [expected] = expectedInteractions(providerFacts(cassette), responses);
  // A server-side handler knows the user only: no anonymousId.
  assertAiEvents(events, {
    ...expected!,
    identity: { user_id: 'user_42', anonymous_id: null },
    provider: 'openai',
  });
  const classified = events.find((e) => e.event === 'ai_interaction_classified')?.properties;
  if (classified?.intent !== 'support' || classified.outcome !== 'resolved')
    throw new Error(`classification: ${JSON.stringify(classified)}`);
}
