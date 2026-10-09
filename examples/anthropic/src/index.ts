// Minimal @rudderstack/ai example with the Anthropic SDK: a streamed answer through
// messages.stream(), with your own model prices for cost. Run with `npm start`.
import { randomUUID } from 'node:crypto';
import Anthropic from '@anthropic-ai/sdk';
import Analytics from '@rudderstack/rudder-sdk-node';
import { aiInteraction, configure, registerPrice } from '@rudderstack/ai';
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

// No prices ship with @rudderstack/ai. Register yours (USD per 1M tokens) to get
// cost_usd and total_cost_usd; without them events carry tokens only.
registerPrice('claude-haiku-4-5', {
  inputPerMtok: 1,
  outputPerMtok: 5,
  cachedInputPerMtok: 0.1,
  cacheWritePerMtok: 1.25,
  provider: 'anthropic',
});

requireEnv('ANTHROPIC_API_KEY');
// The Anthropic client reads ANTHROPIC_API_KEY (and ANTHROPIC_BASE_URL, if set) itself.
const anthropic = wrapAnthropic(new Anthropic());
const model = process.env.ANTHROPIC_MODEL ?? 'claude-haiku-4-5';

const interactionId = await aiInteraction(
  { userId: 'user_123', conversationId: randomUUID(), feature: 'anthropic_example' },
  async (interaction) => {
    const stream = anthropic.messages.stream({
      model,
      max_tokens: 300,
      system: 'You are a concise support assistant for an online shop.',
      messages: [{ role: 'user', content: 'Can I change the delivery address after ordering?' }],
    });
    stream.on('text', (text) => process.stdout.write(text));
    await stream.finalMessage();
    process.stdout.write('\n');
    return interaction.id;
  },
);

await analytics.flush();
console.log(`Sent ai_user_prompt_created and ai_response_received for ${interactionId}`);
