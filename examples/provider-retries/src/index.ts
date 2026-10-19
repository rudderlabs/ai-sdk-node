// @rudderstack/ai with the provider SDK's own retries: when a call is throttled (429) and the
// Anthropic client retries it, the answer still counts one model call, priced once.
// Run with `npm start` (reads .env).
import { randomUUID } from 'node:crypto';
import Anthropic from '@anthropic-ai/sdk';
import Analytics from '@rudderstack/rudder-sdk-node';
import { aiInteraction, configure, registerPrice } from '@rudderstack/ai';
import { wrapAnthropic } from '@rudderstack/ai/anthropic';
import { MODEL, PRICE } from './prices.ts';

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
registerPrice(MODEL, { ...PRICE, provider: 'anthropic' });

requireEnv('ANTHROPIC_API_KEY');
// Retries happen inside one messages.create(): 429, 529 and 5xx replies are retried after the
// server's retry-after delay. The wrapper sees one call: only the final reply is recorded.
const anthropic = wrapAnthropic(new Anthropic({ maxRetries: 2 }));

const question = 'Can I change the delivery address after ordering?';
try {
  await aiInteraction(
    {
      userId: 'user_42',
      anonymousId: '3f2b8c1e-7a4d-4e9b-b6c5-0d1e2f3a4b5c', // placeholder: forward your browser SDK's
      conversationId: randomUUID(),
      feature: 'provider_retries_example',
      promptText: question,
    },
    async (interaction) => {
      const message = await anthropic.messages.create({
        model: MODEL,
        max_tokens: 300,
        system: 'You are a concise support assistant for an online shop.',
        messages: [{ role: 'user', content: question }],
      });
      const answer = message.content
        .map((block) => (block.type === 'text' ? block.text : ''))
        .join('');
      console.log(answer);
      interaction.end({ responseText: answer });
    },
  );
} catch (err) {
  // Retries used up: ai_response_received carries response_status error and error_type rate_limit.
  console.error(`AI request failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
} finally {
  await analytics.flush();
}
