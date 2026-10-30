// Three worker invocations, each resumed from JSON after a separate approval.
import Anthropic from '@anthropic-ai/sdk';
import Analytics from '@rudderstack/rudder-sdk-node';
import { aiTask, configure, type PausedInteraction } from '@rudderstack/ai';
import { wrapAnthropic } from '@rudderstack/ai/anthropic';

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing ${name}. Copy .env.example to .env and fill it in.`);
  return value;
}
const analytics = new Analytics(requireEnv('RUDDERSTACK_WRITE_KEY'), {
  dataPlaneUrl: requireEnv('RUDDERSTACK_DATA_PLANE_URL'),
});
requireEnv('ANTHROPIC_API_KEY');
configure({ analytics, emitTaskStarted: true });
const client = wrapAnthropic(new Anthropic());
const model = process.env.ANTHROPIC_MODEL ?? 'claude-haiku-4-5';
// A database row in production: save this alongside the job's own state.
const store = new Map<string, string>();

async function worker(prompt: string, final: boolean): Promise<void> {
  const saved = store.get('refund-1042');
  const resume = saved ? (JSON.parse(saved) as PausedInteraction) : undefined;
  await aiTask(
    'refund-approval',
    {
      triggerSource: 'queue',
      accountId: 'acct_acme',
      onBehalfOf: 'user_42',
      feature: 'refunds',
      resume,
    },
    async (task) => {
      const response = await client.messages.create({
        model,
        max_tokens: 64,
        messages: [{ role: 'user', content: prompt }],
      });
      console.log(response.content.map((b) => (b.type === 'text' ? b.text : '')).join(''));
      if (final) store.delete('refund-1042');
      else store.set('refund-1042', JSON.stringify(task.pause({ reason: 'approval' })));
    },
  );
}
try {
  await worker('Draft a refund of $120 for order 1042 for manager approval.', false);
  // The queue invokes the next worker only after the manager approves; simulated here.
  await worker('The manager approved. Summarize the refund for finance.', false);
  // Finance's approval starts the final worker; also simulated for this demo.
  await worker('Finance approved. Confirm the refund to the customer.', true);
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
