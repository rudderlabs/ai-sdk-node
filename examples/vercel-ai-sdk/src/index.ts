// Minimal @rudderstack/ai example with the Vercel AI SDK: a tool-calling answer that
// takes two model calls lands in one ai_response_received. Run with `npm start`.
import { randomUUID } from 'node:crypto';
import { createAnthropic } from '@ai-sdk/anthropic';
import { openai } from '@ai-sdk/openai';
import Analytics from '@rudderstack/rudder-sdk-node';
import { generateText, stepCountIs, tool, wrapLanguageModel } from 'ai';
import { z } from 'zod';
import { aiInteraction, configure } from '@rudderstack/ai';
import { rudderstackMiddleware } from '@rudderstack/ai/vercel-ai-sdk';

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
// LLM_PROVIDER picks the model provider; it defaults to Anthropic when ANTHROPIC_API_KEY is set.
const provider =
  process.env.LLM_PROVIDER ?? (process.env.ANTHROPIC_API_KEY ? 'anthropic' : 'openai');
if (provider !== 'anthropic' && provider !== 'openai') {
  console.error(`LLM_PROVIDER must be anthropic or openai, got ${provider}`);
  process.exit(1);
}
requireEnv(provider === 'anthropic' ? 'ANTHROPIC_API_KEY' : 'OPENAI_API_KEY');
// Content capture is opt-in (off by default in the library): review prompts and answers for PII before enabling it in production.
configure({ captureContent: true });

// The middleware reports every model call made through this model, including each
// step of a tool loop. Passing `analytics` here is an alternative to configure().
// The AI SDK Anthropic provider wants the /v1 suffix that ANTHROPIC_BASE_URL omits.
const anthropicBaseURL = process.env.ANTHROPIC_BASE_URL
  ? `${process.env.ANTHROPIC_BASE_URL.replace(/\/$/, '')}/v1`
  : undefined;
const baseModel =
  provider === 'anthropic'
    ? createAnthropic(anthropicBaseURL ? { baseURL: anthropicBaseURL } : {})(
        process.env.ANTHROPIC_MODEL ?? 'claude-haiku-4-5',
      )
    : // Chat Completions, which OpenAI-compatible servers (Ollama) also serve.
      openai.chat(process.env.OPENAI_MODEL ?? 'gpt-4.1-mini');
const model = wrapLanguageModel({
  model: baseModel,
  middleware: rudderstackMiddleware({ analytics }),
});

const lookupOrder = tool({
  description: 'Look up the status of an order by its number',
  inputSchema: z.object({ orderId: z.string() }),
  execute: async ({ orderId }) => ({ orderId, status: 'shipped', eta: 'in 2 days' }),
});

// Identity: your user ID plus the anonymousId your browser SDK sent with the request
// (rudderanalytics.getAnonymousId()), so AI events join the same user journey.
// The value below is a placeholder.
const userId = 'user_42';
const anonymousId = '3f2b8c1e-7a4d-4e9b-b6c5-0d1e2f3a4b5c';
const question = 'Where is my order 1234?';
// Printed only once the flush has delivered the events.
let sent: string | undefined;

try {
  const { text } = await aiInteraction(
    {
      userId,
      anonymousId,
      conversationId: randomUUID(),
      feature: 'vercel_example',
      intent: 'order_status',
      promptText: question,
    },
    async (interaction) => {
      const result = await generateText({
        model,
        instructions: 'You are a support assistant. Use lookup_order for order questions.',
        prompt: question,
        tools: { lookup_order: lookupOrder },
        stopWhen: stepCountIs(3),
      });
      interaction.end({ responseText: result.text });
      return result;
    },
  );
  console.log(text);
  sent = 'Sent ai_user_prompt_created and ai_response_received';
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
