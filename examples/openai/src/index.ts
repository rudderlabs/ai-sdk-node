// Minimal @rudderstack/ai example with the OpenAI SDK: one streamed answer inside an
// interaction, then a thumbs-up for it. Run with `npm start` (reads .env).
import { randomUUID } from 'node:crypto';
import Analytics from '@rudderstack/rudder-sdk-node';
import OpenAI from 'openai';
import { aiInteraction, configure, trackAction } from '@rudderstack/ai';
import { wrapOpenAI } from '@rudderstack/ai/openai';

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    console.error(`Missing ${name}. Copy .env.example to .env and fill it in.`);
    process.exit(1);
  }
  return value;
}

// Your existing RudderStack client: @rudderstack/ai only uses it, never creates one.
const analytics = new Analytics(requireEnv('RUDDERSTACK_WRITE_KEY'), {
  dataPlaneUrl: requireEnv('RUDDERSTACK_DATA_PLANE_URL'),
});
configure({ analytics });

requireEnv('OPENAI_API_KEY');
// The OpenAI client reads OPENAI_API_KEY (and OPENAI_BASE_URL, if set) itself.
const openai = wrapOpenAI(new OpenAI());
const model = process.env.OPENAI_MODEL ?? 'gpt-4.1-mini';

const userId = 'user_123';
const conversationId = randomUUID();

const interactionId = await aiInteraction(
  { userId, conversationId, feature: 'openai_example', intent: 'order_status' },
  async (interaction) => {
    const stream = await openai.chat.completions.create({
      model,
      stream: true,
      messages: [
        { role: 'system', content: 'You are a concise support assistant for an online shop.' },
        { role: 'user', content: 'How long does standard shipping usually take?' },
      ],
    });
    for await (const chunk of stream) process.stdout.write(chunk.choices[0]?.delta.content ?? '');
    process.stdout.write('\n');
    interaction.setOutcome('answered');
    return interaction.id;
  },
);

// Later, from your feedback endpoint: the IDs travel to the client and back.
trackAction({
  userId,
  conversationId,
  interactionId,
  actionType: 'feedback_given',
  actionDetails: { feedback_type: 'thumbs', feedback_value: 1 },
});

// Short-lived scripts and serverless handlers must flush before exiting.
await analytics.flush();
console.log(
  `Sent ai_user_prompt_created, ai_response_received and ai_user_action for ${interactionId}`,
);
