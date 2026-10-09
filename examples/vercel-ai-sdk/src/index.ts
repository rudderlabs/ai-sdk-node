// Minimal @rudderstack/ai example with the Vercel AI SDK: a tool-calling answer that
// takes two model calls lands in one ai_response_received. Run with `npm start`.
import { randomUUID } from 'node:crypto';
import { openai } from '@ai-sdk/openai';
import Analytics from '@rudderstack/rudder-sdk-node';
import { generateText, stepCountIs, tool, wrapLanguageModel } from 'ai';
import { z } from 'zod';
import { aiInteraction } from '@rudderstack/ai';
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
requireEnv('OPENAI_API_KEY');

// The middleware reports every model call made through this model, including each
// step of a tool loop. Passing `analytics` here is an alternative to configure().
const model = wrapLanguageModel({
  model: openai(process.env.OPENAI_MODEL ?? 'gpt-4.1-mini'),
  middleware: rudderstackMiddleware({ analytics }),
});

const lookupOrder = tool({
  description: 'Look up the status of an order by its number',
  inputSchema: z.object({ orderId: z.string() }),
  execute: async ({ orderId }) => ({ orderId, status: 'shipped', eta: 'in 2 days' }),
});

const { text } = await aiInteraction(
  {
    userId: 'user_123',
    conversationId: randomUUID(),
    feature: 'vercel_example',
    intent: 'order_status',
  },
  () =>
    generateText({
      model,
      system: 'You are a support assistant. Use lookup_order for order questions.',
      prompt: 'Where is my order 1234?',
      tools: { lookup_order: lookupOrder },
      stopWhen: stepCountIs(3),
    }),
);
console.log(text);

await analytics.flush();
console.log('Sent ai_user_prompt_created and ai_response_received');
