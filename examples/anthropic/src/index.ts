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
// Content capture is opt-in (off by default in the library): review prompts and answers for PII before enabling it in production.
configure({ analytics, captureContent: true });

// Default list prices ship with @rudderstack/ai. Register yours (USD per 1M tokens) to override
// them, for example with a negotiated rate; cost_source tells the two apart.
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

// Identity: your user ID plus the anonymousId your browser SDK sent with the request
// (rudderanalytics.getAnonymousId()), so AI events join the same user journey.
// The value below is a placeholder.
const userId = 'user_42';
const anonymousId = '3f2b8c1e-7a4d-4e9b-b6c5-0d1e2f3a4b5c';
const question = 'Can I change the delivery address after ordering?';
// Printed only once the flush has delivered the events.
let sent: string | undefined;

try {
  const interactionId = await aiInteraction(
    {
      userId,
      anonymousId,
      conversationId: randomUUID(),
      feature: 'anthropic_example',
      promptText: question,
    },
    async (interaction) => {
      const stream = anthropic.messages.stream({
        model,
        max_tokens: 300,
        system: 'You are a concise support assistant for an online shop.',
        messages: [{ role: 'user', content: question }],
      });
      stream.on('text', (text) => process.stdout.write(text));
      const message = await stream.finalMessage();
      process.stdout.write('\n');
      const answer = message.content
        .map((block) => (block.type === 'text' ? block.text : ''))
        .join('');
      interaction.end({ responseText: answer });
      return interaction.id;
    },
  );
  sent = `Sent ai_user_prompt_created and ai_response_received for ${interactionId}`;
} catch (err) {
  // The failure is already recorded: ai_response_received carries response_status and error_type.
  console.error(`AI request failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
}

// Flush before exiting, also after an error, so the events are delivered.
try {
  await analytics.flush();
  if (sent) console.log(sent);
} catch (err) {
  console.error(`RudderStack flush failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
}
