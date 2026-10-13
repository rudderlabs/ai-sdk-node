// Minimal Vercel AI SDK v7 example: every generateText step, model call and tool call becomes an
// `ai_otel_span` event in RudderStack.
import { createAnthropic } from '@ai-sdk/anthropic';
import { createOpenAI } from '@ai-sdk/openai';
import { registerVercelAISDKTracing } from '@rudderstack/ai/tracing/vercel-ai-sdk';
import Analytics from '@rudderstack/rudder-sdk-node';
import { generateText, stepCountIs, tool } from 'ai';
import { z } from 'zod';

const { RUDDERSTACK_WRITE_KEY, RUDDERSTACK_DATA_PLANE_URL } = process.env;
if (!RUDDERSTACK_WRITE_KEY || !RUDDERSTACK_DATA_PLANE_URL) {
  throw new Error('Set RUDDERSTACK_WRITE_KEY and RUDDERSTACK_DATA_PLANE_URL (see .env.example)');
}

const analytics = new Analytics(RUDDERSTACK_WRITE_KEY, {
  dataPlaneUrl: RUDDERSTACK_DATA_PLANE_URL,
});
// Creates and registers the tracer provider and the AI SDK's @ai-sdk/otel integration.
const tracing = registerVercelAISDKTracing({ analytics });

// OpenAI by default; Anthropic when only ANTHROPIC_API_KEY is set.
const model =
  process.env.OPENAI_API_KEY || !process.env.ANTHROPIC_API_KEY
    ? createOpenAI(process.env.OPENAI_BASE_URL ? { baseURL: process.env.OPENAI_BASE_URL } : {})(
        process.env.OPENAI_MODEL ?? 'gpt-5-mini',
      )
    : createAnthropic(
        process.env.ANTHROPIC_BASE_URL ? { baseURL: process.env.ANTHROPIC_BASE_URL } : {},
      )(process.env.ANTHROPIC_MODEL ?? 'claude-sonnet-4-5');

const lookupOrder = tool({
  description: 'Look up the shipping status of an order',
  inputSchema: z.object({ orderId: z.string() }),
  execute: async ({ orderId }) => ({ orderId, status: 'shipped', eta: '2 days' }),
});

const result = await generateText({
  model,
  prompt: 'Where is my order 12345?',
  tools: { lookup_order: lookupOrder },
  stopWhen: stepCountIs(3),
  // Only the runtime context keys listed in includeRuntimeContext reach telemetry.
  runtimeContext: { userId: 'user_123', sessionId: 'session_456' },
  telemetry: {
    functionId: 'order-status',
    includeRuntimeContext: { userId: true, sessionId: true },
  },
});

console.log(`answer: ${result.text}`);

// Exports pending spans and flushes the RudderStack client before the process exits.
await tracing.shutdown();
console.log('tracing shut down');
