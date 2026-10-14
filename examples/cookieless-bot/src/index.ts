// A Slack bot handler and a nightly cron job: no browser, so no cookies and no anonymousId to
// forward. Each sets its identity and conversation explicitly; without them every event would
// fall back to the shared anonymousId `ai_system` and all bot traffic would look like one user.
import Anthropic from '@anthropic-ai/sdk';
import Analytics from '@rudderstack/rudder-sdk-node';
import { aiInteraction, aiTask, configure, flush, registerPrice } from '@rudderstack/ai';
import { wrapAnthropic } from '@rudderstack/ai/anthropic';
import {
  DIGEST,
  SLACK_MENTION,
  digestIdentity,
  slackIdentity,
  type SlackMention,
} from './sample.ts';

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    console.error(`Missing ${name}. Copy .env.example to .env and fill it in.`);
    process.exit(1);
  }
  return value;
}

const analytics = new Analytics(requireEnv('RUDDERSTACK_WRITE_KEY'), {
  dataPlaneUrl: requireEnv('RUDDERSTACK_DATA_PLANE_URL'),
});
configure({ analytics, captureContent: true });

const model = process.env.ANTHROPIC_MODEL ?? 'claude-haiku-4-5';
registerPrice(model, { inputPerMtok: 1, outputPerMtok: 5, provider: 'anthropic' });
requireEnv('ANTHROPIC_API_KEY');
const anthropic = wrapAnthropic(new Anthropic());

async function ask(system: string, text: string): Promise<string> {
  const message = await anthropic.messages.create({
    model,
    max_tokens: 300,
    system,
    messages: [{ role: 'user', content: text }],
  });
  return message.content.map((block) => (block.type === 'text' ? block.text : '')).join('');
}

/** Slack `app_mention` handler: the person who mentioned the bot is the user. */
export async function handleSlackMention(event: SlackMention): Promise<string> {
  return aiInteraction(
    {
      ...slackIdentity(event),
      feature: 'support_bot',
      triggerSource: 'slack',
      promptText: event.text,
    },
    async (interaction) => {
      const answer = await ask(
        'You are a support bot in Slack. Answer in two sentences.',
        event.text,
      );
      interaction.end({ responseText: answer });
      return answer;
    },
  );
}

/** Nightly digest per workspace: the system is the actor, scoped to the workspace. */
export async function runDailyDigest(workspace: string, date: string): Promise<string> {
  // A top-level aiTask flushes the RudderStack client when it ends, so the cron process can exit.
  return aiTask(
    'daily-digest',
    { ...digestIdentity(workspace, date), triggerSource: 'schedule' },
    async (task) => {
      const answer = await ask(
        'You write a three-line digest of support activity.',
        `Write the support digest for ${date}: 14 tickets, 12 resolved, 2 waiting on shipping.`,
      );
      task.end({ responseText: answer });
      return answer;
    },
  );
}

try {
  console.log(await handleSlackMention(SLACK_MENTION));
  console.log(await runDailyDigest(DIGEST.workspace, DIGEST.date));
} catch (err) {
  console.error(`AI request failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
} finally {
  await flush();
}
