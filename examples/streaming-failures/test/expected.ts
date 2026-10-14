// Expected events of one streaming-failures run, derived from its cassette. Used by the e2e test
// (replayed cassette) and by scripts/run-tier.mjs (live recording).
import {
  assertAiEvents,
  EXAMPLE_IDENTITY,
  providerFacts,
  type Cassette,
  type TrackedEvent,
} from '@internal/testkit';
import { stopRule, type StreamEvent } from '../src/stop-rule.ts';

/** The stream as the SDK saw it: a user abort ends it at the event the user stopped on. */
export function seenBySdk(cassette: Cassette): Cassette {
  const [first, ...rest] = cassette.interactions;
  const events = first?.response.events;
  if (!first || !events || providerFacts(cassette)[0]?.status === 'error') return cassette;
  const stops = stopRule();
  const cut = events.findIndex((e) => stops(e.payload as StreamEvent));
  if (cut < 0) throw new Error('the recorded stream has no event the user stops on');
  return {
    ...cassette,
    interactions: [
      { ...first, response: { ...first.response, events: events.slice(0, cut + 1) } },
      ...rest,
    ],
  };
}

export const ready = (events: TrackedEvent[]): boolean =>
  events.some((e) => e.event === 'ai_response_received');

export function checkEvents(events: TrackedEvent[], cassette: Cassette): void {
  const facts = providerFacts(seenBySdk(cassette));
  if (facts.length !== 1) throw new Error(`expected one recorded call, got ${facts.length}`);
  const fact = facts[0]!;
  const failed = fact.status === 'error';
  const tools: Record<string, number> = {};
  for (const name of fact.tools) tools[name] = (tools[name] ?? 0) + 1;
  assertAiEvents(events, {
    identity: EXAMPLE_IDENTITY,
    status: failed ? 'error' : 'cancelled',
    provider: 'anthropic',
    model: fact.model,
    finish_reason: fact.finish_reason,
    llm_call_count: 1,
    usage: fact.usage,
    // Partial usage is never priced.
    cost_usd: null,
    tools,
  });
  const response = events.find((e) => e.event === 'ai_response_received')!.properties!;
  const errorType = response.error_type;
  if (
    failed ? typeof errorType !== 'string' || errorType === 'cancelled' : errorType !== 'cancelled'
  )
    throw new Error(`error_type: unexpected ${JSON.stringify(errorType)}`);
  // The failure happened after the model had started answering: tokens were seen.
  if (!(fact.usage.input > 0)) throw new Error('the recorded stream reports no input tokens');
}
