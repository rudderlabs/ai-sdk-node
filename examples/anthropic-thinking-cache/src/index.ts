// @rudderstack/ai with Anthropic extended thinking and prompt caching: a long system prompt cached
// for one hour, written by the first answer and read by the second (streamed). Run with `npm start`.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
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
// cacheWrite1hPerMtok prices 1-hour cache writes (usage.cache_creation.ephemeral_1h_input_tokens).
registerPrice(MODEL, { ...PRICE, provider: 'anthropic' });

requireEnv('ANTHROPIC_API_KEY');
const anthropic = wrapAnthropic(new Anthropic());

// About 5,600 tokens: Claude Haiku 4.5 caches a prefix of 4,096 tokens or more.
const handbook = readFileSync(new URL('handbook.txt', import.meta.url), 'utf8');
const request = {
  model: MODEL,
  max_tokens: 2048,
  // Haiku 4.5 takes a thinking budget; newer models use { type: 'adaptive' }.
  thinking: { type: 'enabled', budget_tokens: 1024 },
  system: [{ type: 'text', text: handbook, cache_control: { type: 'ephemeral', ttl: '1h' } }],
} satisfies Omit<Anthropic.MessageCreateParamsNonStreaming, 'messages'>;

const identity = {
  userId: 'user_42',
  anonymousId: '3f2b8c1e-7a4d-4e9b-b6c5-0d1e2f3a4b5c', // placeholder: forward your browser SDK's
  conversationId: randomUUID(),
  feature: 'thinking_cache_example',
};
const text = (content: Anthropic.ContentBlock[]) =>
  content.map((block) => (block.type === 'text' ? block.text : '')).join('');

try {
  // The first call writes the system prompt to the cache.
  const address = 'Can I change the delivery address after my order has shipped?';
  await aiInteraction({ ...identity, promptText: address }, async (interaction) => {
    const message = await anthropic.messages.create({
      ...request,
      messages: [{ role: 'user', content: address }],
    });
    console.log(text(message.content));
    interaction.end({ responseText: text(message.content) });
  });

  // The second reads it: same model, tools and system prompt.
  const refund = 'How long does a PayPal refund take after I return headphones?';
  await aiInteraction({ ...identity, promptText: refund }, async (interaction) => {
    const stream = anthropic.messages.stream({
      ...request,
      messages: [{ role: 'user', content: refund }],
    });
    stream.on('text', (delta) => process.stdout.write(delta));
    const message = await stream.finalMessage();
    process.stdout.write('\n');
    interaction.end({ responseText: text(message.content) });
  });
} catch (err) {
  // The failure is already recorded: ai_response_received carries response_status and error_type.
  console.error(`AI request failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
} finally {
  await analytics.flush();
}
