// Realistic example: an Express chat endpoint built on the Vercel AI SDK. Every request's agent run,
// model calls and tool calls reach RudderStack as `ai_otel_span` events tied to the user and session.
import { createAnthropic } from '@ai-sdk/anthropic';
import { createOpenAI } from '@ai-sdk/openai';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { registerVercelAISDKTracing } from '@rudderstack/ai/tracing/vercel-ai-sdk';
import Analytics from '@rudderstack/rudder-sdk-node';
import { pipeTextStreamToResponse, stepCountIs, streamText, toTextStream, tool } from 'ai';
import express from 'express';
import { z } from 'zod';

const { RUDDERSTACK_WRITE_KEY, RUDDERSTACK_DATA_PLANE_URL } = process.env;
if (!RUDDERSTACK_WRITE_KEY || !RUDDERSTACK_DATA_PLANE_URL) {
  throw new Error('Set RUDDERSTACK_WRITE_KEY and RUDDERSTACK_DATA_PLANE_URL (see .env.example)');
}

const analytics = new Analytics(RUDDERSTACK_WRITE_KEY, {
  dataPlaneUrl: RUDDERSTACK_DATA_PLANE_URL,
});
const tracing = registerVercelAISDKTracing({
  analytics,
  resource: resourceFromAttributes({ 'service.name': 'express-chat' }),
});

const model =
  process.env.OPENAI_API_KEY || !process.env.ANTHROPIC_API_KEY
    ? createOpenAI(process.env.OPENAI_BASE_URL ? { baseURL: process.env.OPENAI_BASE_URL } : {})(
        process.env.OPENAI_MODEL ?? 'gpt-5-mini',
      )
    : createAnthropic(
        process.env.ANTHROPIC_BASE_URL ? { baseURL: process.env.ANTHROPIC_BASE_URL } : {},
      )(process.env.ANTHROPIC_MODEL ?? 'claude-sonnet-4-5');

const tools = {
  lookup_order: tool({
    description: 'Look up the shipping status of an order',
    inputSchema: z.object({ orderId: z.string() }),
    execute: async ({ orderId }) => ({ orderId, status: 'shipped', eta: '2 days' }),
  }),
};

const app = express();
app.use(express.json());

// POST /chat  { "message": "...", "sessionId": "..." }  with header `x-user-id`.
app.post('/chat', (req, res) => {
  const { message, sessionId } = (req.body ?? {}) as { message?: string; sessionId?: string };
  if (!message) {
    res.status(400).json({ error: 'message is required' });
    return;
  }
  const userId = req.header('x-user-id') ?? 'anonymous';
  const result = streamText({
    model,
    instructions: 'You are a support assistant for an online store. Keep answers short.',
    prompt: message,
    tools,
    stopWhen: stepCountIs(3),
    runtimeContext: { userId, sessionId: sessionId ?? `session-${Date.now()}` },
    telemetry: {
      functionId: 'support-chat',
      includeRuntimeContext: { userId: true, sessionId: true },
    },
  });
  void pipeTextStreamToResponse({ response: res, stream: toTextStream({ stream: result.stream }) });
});

const port = Number(process.env.PORT ?? 3000);
const server = app.listen(port, () => {
  const address = server.address();
  console.log(`listening on ${typeof address === 'object' && address ? address.port : port}`);
});

// Flush pending spans and RudderStack events before exiting.
async function shutdown(): Promise<void> {
  server.close();
  await tracing.shutdown();
  console.log('tracing shut down');
  process.exit(0);
}
process.once('SIGTERM', () => void shutdown());
process.once('SIGINT', () => void shutdown());
