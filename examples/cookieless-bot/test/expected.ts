// Expected events of one cookieless-bot run: values from the cassette, identity from the handler
// inputs. Used by the e2e test (replayed cassette) and by scripts/run-tier.mjs (live recording).
import {
  assertAiEvents,
  expectedInteractions,
  providerFacts,
  type Cassette,
  type TrackedEvent,
} from '@internal/testkit';
import { DIGEST, SLACK_MENTION, digestIdentity, slackIdentity } from '../src/sample.ts';

// The prices src/index.ts registers, USD per 1M tokens.
const PRICE = { input: 1, output: 5 };
const round8 = (n: number): number => Math.round(n * 1e8) / 1e8;

export const ready = (events: TrackedEvent[]): boolean =>
  events.filter((e) => e.event === 'ai_response_received').length >= 2;

export function checkEvents(events: TrackedEvent[], cassette: Cassette): void {
  const responses = events.filter((e) => e.event === 'ai_response_received');
  const expected = expectedInteractions(providerFacts(cassette), responses);
  const slack = slackIdentity(SLACK_MENTION);
  const digest = digestIdentity(DIGEST.workspace, DIGEST.date);
  const identities = [
    {
      identity: { user_id: slack.userId, anonymous_id: null },
      conversation_id: slack.conversationId,
    },
    {
      identity: { user_id: null, anonymous_id: digest.anonymousId },
      conversation_id: digest.conversationId,
    },
  ];
  if (responses.length !== identities.length)
    throw new Error(`expected ${identities.length} answers, got ${responses.length}`);
  responses.forEach((response, i) => {
    const id = response.properties?.interaction_id;
    const values = expected[i]!;
    assertAiEvents(
      events.filter((e) => e.properties?.interaction_id === id),
      {
        ...values,
        ...identities[i],
        provider: 'anthropic',
        cost_usd: round8(
          (values.usage.input * PRICE.input + values.usage.output * PRICE.output) / 1e6,
        ),
      },
    );
  });
  // The shared fallback never appears: every event carries the identity its handler set.
  const shared = events.filter((e) => e.anonymousId === 'ai_system');
  if (shared.length)
    throw new Error(`anonymousId: ${shared.length} event(s) fell back to ai_system`);
  const [slackAnswer, digestAnswer] = responses.map((r) => r.properties!);
  const want = [
    [slackAnswer, { trigger: 'user', trigger_source: 'slack', account_id: slack.accountId }],
    [
      digestAnswer,
      {
        trigger: 'system',
        trigger_source: 'schedule',
        account_id: digest.accountId,
        task_name: 'daily-digest',
      },
    ],
  ] as const;
  for (const [props, fields] of want)
    for (const [key, value] of Object.entries(fields))
      if (props![key] !== value)
        throw new Error(`${key}: expected ${value}, got ${JSON.stringify(props![key])}`);
}
