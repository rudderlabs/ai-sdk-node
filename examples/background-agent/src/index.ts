// @rudderstack/ai background-agent example: a scheduled job with no UI. aiTask runs it as a
// system-triggered interaction for a customer account; a nested aiTask (a sub-agent) chains
// to it automatically. Run with `npm start` (from cron, a queue worker or a Lambda in real life).
import Anthropic from '@anthropic-ai/sdk';
import Analytics from '@rudderstack/rudder-sdk-node';
import { aiTask, configure, registerPrice } from '@rudderstack/ai';
import { wrapAnthropic } from '@rudderstack/ai/anthropic';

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
configure({ analytics });
registerPrice('claude-haiku-4-5', {
  inputPerMtok: 1,
  outputPerMtok: 5,
  cachedInputPerMtok: 0.1,
  cacheWritePerMtok: 1.25,
  provider: 'anthropic',
});

requireEnv('ANTHROPIC_API_KEY');
const anthropic = wrapAnthropic(new Anthropic());
const model = process.env.ANTHROPIC_MODEL ?? 'claude-haiku-4-5';

// What the scheduler hands the job. Placeholders: use your workspace ID and the user who set up the job.
const job = {
  accountId: 'workspace_acme',
  ownerId: 'user_42',
  alerts: ['Checkout error rate 4.2% (threshold 2%)', 'p95 latency 2.8s on /api/cart'],
};

async function ask(prompt: string): Promise<string> {
  const message = await anthropic.messages.create({
    model,
    max_tokens: 200,
    messages: [{ role: 'user', content: prompt }],
  });
  return message.content.map((block) => (block.type === 'text' ? block.text : '')).join('');
}

try {
  // The job is the actor (anonymousId ai_system); the owner goes in onBehalfOf, never userId,
  // so machine runs never count as the owner's activity.
  await aiTask(
    'alert-triage',
    { accountId: job.accountId, onBehalfOf: job.ownerId, triggerSource: 'schedule' },
    async (triage) => {
      const verdict = await ask(
        `Triage these alerts in two sentences; name the most urgent:\n${job.alerts.join('\n')}`,
      );
      console.log(`triage ${triage.id}: ${verdict}`);
      // A sub-agent: parent_interaction_id, conversation_id and trigger_source: agent come from the triage task.
      await aiTask('draft-status-update', {}, async (draft) => {
        const update = await ask(`Write a one-line status page update for: ${verdict}`);
        console.log(`draft ${draft.id} (parent ${String(draft.parentInteractionId)}): ${update}`);
      });
    },
  );
  // aiTask flushed the RudderStack client when each task ended, so a worker can exit right away.
  console.log('Sent ai_response_received for alert-triage and draft-status-update');
} catch (err) {
  // Already recorded: the failed task's ai_response_received carries response_status and error_type.
  console.error(`Background job failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
}
