// The inputs the demo run feeds its handlers, shared with the tests that derive the expected identity.

/** A Slack Events API `app_mention` event (the fields the bot reads). */
export interface SlackMention {
  team: string;
  user: string;
  channel: string;
  ts: string;
  thread_ts?: string;
  text: string;
}

export const SLACK_MENTION: SlackMention = {
  team: 'T024BE7LD',
  user: 'U024BE7LH',
  channel: 'C024BE91L',
  ts: '1760432400.000200',
  thread_ts: '1760432400.000100',
  text: 'Where is order 1234? It was due yesterday.',
};

export const DIGEST = { workspace: 'T024BE7LD', date: '2026-10-14' };

/** Identity and conversation of the Slack interaction: the person who mentioned the bot. */
export const slackIdentity = (event: SlackMention) => ({
  userId: event.user,
  accountId: event.team,
  conversationId: `slack:${event.team}:${event.channel}:${event.thread_ts ?? event.ts}`,
});

/** Identity and conversation of the digest task: the workspace's own system actor, not `ai_system`. */
export const digestIdentity = (workspace: string, date: string) => ({
  anonymousId: `workspace:${workspace}`,
  accountId: workspace,
  conversationId: `digest:${workspace}:${date}`,
});
