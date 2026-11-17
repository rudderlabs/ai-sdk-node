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
// Content capture is opt-in (off by default in the library): review prompts and answers for PII before enabling it in production.
// EMIT_SPANS=1 adds one ai_otel_span per model call: product events and traces, no OpenTelemetry SDK.
configure({ analytics, captureContent: true, emitSpans: process.env.EMIT_SPANS === '1' });

requireEnv('OPENAI_API_KEY');
// The OpenAI client reads OPENAI_API_KEY (and OPENAI_BASE_URL, if set) itself.
// streamUsage asks streamed calls for their token usage (stream_options.include_usage).
const openai = wrapOpenAI(new OpenAI(), { streamUsage: true });
const model = process.env.OPENAI_MODEL ?? 'gpt-4.1-mini';

// Identity: your user ID plus the anonymousId your browser SDK sent with the request
// (rudderanalytics.getAnonymousId()), so AI events join the same user journey.
// The value below is a placeholder.
const userId = 'user_42';
const anonymousId = '3f2b8c1e-7a4d-4e9b-b6c5-0d1e2f3a4b5c';
const conversationId = randomUUID();

const question = 'How long does standard shipping usually take?';
// Printed only once the flush has delivered the events.
let sent: string | undefined;

try {
  const interactionId = await aiInteraction(
    {
      userId,
      anonymousId,
      conversationId,
      feature: 'openai_example',
      intent: 'order_status',
      promptText: question,
    },
    async (interaction) => {
      const stream = await openai.chat.completions.create({
        model,
        stream: true,
        messages: [
          { role: 'system', content: 'You are a concise support assistant for an online shop.' },
          { role: 'user', content: question },
        ],
      });
      let answer = '';
      for await (const chunk of stream) {
        const text = chunk.choices[0]?.delta.content ?? '';
        answer += text;
        process.stdout.write(text);
      }
      process.stdout.write('\n');
      interaction.setOutcome('answered');
      interaction.end({ responseText: answer });
      return interaction.id;
    },
  );

  // Later, from your feedback endpoint: the IDs travel to the client and back.
  trackAction({
    userId,
    anonymousId,
    conversationId,
    interactionId,
    actionType: 'feedback_given',
    actionDetails: { feedback_type: 'thumbs', feedback_value: 1 },
  });
  sent = `Sent ai_user_prompt_created, ai_response_received and ai_user_action for ${interactionId}`;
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
