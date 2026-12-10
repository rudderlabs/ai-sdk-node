// Chat app backend: Hono + Vercel AI SDK (Anthropic), tracked with @rudderstack/ai.
//
// GET  /config        public RudderStack browser SDK settings for the page
// POST /api/chat      { message, conversation_id? } -> streamed text answer;
//                     headers x-interaction-id and x-conversation-id identify the answer
// POST /api/feedback  { interaction_id, conversation_id, helpful } -> 204
// GET  /*             the static page in public/
//
// withAiContext reads the browser SDK's cookies on every request, so the server-side AI events carry
// the browser's anonymousId and context.sessionId and land on the same profile and session. The page
// sends only x-user-id (stand-in for your signed-in user).
//
// RUDDERSTACK_TRACING=1 also sends the AI SDK's OpenTelemetry spans as ai_otel_span events,
// joined to the AI events: ai_response_received.trace_id is the spans' trace_id and every span
// carries the answer's interaction_id.
import { randomUUID } from 'node:crypto';
import { relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAnthropic } from '@ai-sdk/anthropic';
import Anthropic from '@anthropic-ai/sdk';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import Analytics from '@rudderstack/rudder-sdk-node';
import { stepCountIs, streamText, tool, wrapLanguageModel, type ModelMessage } from 'ai';
import { Hono } from 'hono';
import { z } from 'zod';
import { aiInteraction, configure, flush, registerPrice, trackAction } from '@rudderstack/ai';
import { withAiContext } from '@rudderstack/ai/middleware';
import { rudderstackMiddleware } from '@rudderstack/ai/vercel-ai-sdk';

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    console.error(`Missing ${name}. Copy .env.example to .env and fill it in.`);
    process.exit(1);
  }
  return value;
}

const writeKey = requireEnv('RUDDERSTACK_WRITE_KEY');
// /config serves this to every visitor: a JavaScript source's key, never the server source's.
const browserConfig = {
  writeKey: requireEnv('RUDDERSTACK_JS_WRITE_KEY'),
  dataPlaneUrl: requireEnv('RUDDERSTACK_DATA_PLANE_URL'),
  ...(process.env.RUDDERSTACK_CONFIG_URL ? { configUrl: process.env.RUDDERSTACK_CONFIG_URL } : {}),
};
const dataPlaneUrl = browserConfig.dataPlaneUrl;
requireEnv('ANTHROPIC_API_KEY');

const analytics = new Analytics(writeKey, { dataPlaneUrl });
// Content capture is opt-in (off by default in the library): review prompts and answers for PII before enabling it in production.
configure({
  analytics,
  captureContent: true,
  // Every lookup_order call also becomes an order_looked_up event.
  eventRules: {
    tools: {
      lookup_order: {
        event: 'order_looked_up',
        properties: (args: { orderId?: string }) => ({ order_id: args?.orderId }),
      },
    },
  },
  // Labels each answer with an intent and outcome (ai_interaction_classified), using this app's
  // own Anthropic key. intent_summary is free text: masked, but treat it as personal data.
  classifier: {
    client: new Anthropic(),
    model: process.env.ANTHROPIC_MODEL ?? 'claude-haiku-4-5',
    intents: ['order_status', 'refund_request', 'product_question'],
    intentSummary: true,
  },
});
// Loaded only when enabled, so the app needs no OpenTelemetry otherwise. Uses configure()'s client.
const tracing =
  process.env.RUDDERSTACK_TRACING === '1'
    ? (await import('@rudderstack/ai/tracing/vercel-ai-sdk')).registerVercelAISDKTracing({
        linkTraceId: true,
      })
    : undefined;
// Your prices, USD per 1M tokens; without them events carry tokens only.
registerPrice('claude-haiku-4-5', {
  inputPerMtok: 1,
  outputPerMtok: 5,
  cachedInputPerMtok: 0.1,
  cacheWritePerMtok: 1.25,
  provider: 'anthropic',
});

// The AI SDK Anthropic provider wants the /v1 suffix that ANTHROPIC_BASE_URL omits.
const baseURL = process.env.ANTHROPIC_BASE_URL?.replace(/\/$/, '');
const anthropic = createAnthropic(baseURL ? { baseURL: `${baseURL}/v1` } : {});
const model = wrapLanguageModel({
  model: anthropic(process.env.ANTHROPIC_MODEL ?? 'claude-haiku-4-5'),
  middleware: rudderstackMiddleware(),
});

const ORDERS: Record<string, { item: string; status: string }> = {
  '1234': { item: 'Trail running shoes', status: 'shipped, arriving in 2 days' },
};
const lookupOrder = tool({
  description: 'Look up an order by its number',
  inputSchema: z.object({ orderId: z.string() }),
  execute: async ({ orderId }) => ORDERS[orderId] ?? { error: `no order ${orderId}` },
});

// In-memory history for the demo, capped so a long-running server cannot grow without bound.
const MAX_CONVERSATIONS = 1000;
const MAX_MESSAGES = 40;
const conversations = new Map<string, ModelMessage[]>();
function remember(conversationId: string, messages: ModelMessage[]) {
  conversations.delete(conversationId); // re-insert: Map order makes the oldest first
  conversations.set(conversationId, messages.slice(-MAX_MESSAGES));
  if (conversations.size > MAX_CONVERSATIONS) {
    const oldest = conversations.keys().next().value;
    if (oldest !== undefined) conversations.delete(oldest);
  }
}
const app = new Hono();

app.get('/config', (c) => c.json(browserConfig));

app.post('/api/chat', async (c) => {
  const { message, conversation_id: given } = await c.req.json<{
    message?: string;
    conversation_id?: string | null;
  }>();
  if (!message) return c.json({ error: 'message is required' }, 400);
  // An empty ID is treated as absent, as the SDK does.
  const conversationId = given === '' || given == null ? randomUUID() : given;
  // x-user-id stands in for your real authentication; scope history to the signed-in user.
  const messages: ModelMessage[] = [
    ...(conversations.get(conversationId) ?? []),
    { role: 'user', content: message },
  ];

  // Returning the streamed Response keeps the interaction open until the answer is sent.
  return aiInteraction(
    {
      userId: c.req.header('x-user-id'),
      conversationId,
      feature: 'chat',
      inputMethod: 'text',
      promptText: message,
    },
    (interaction) => {
      const result = streamText({
        model,
        instructions:
          'You are a concise support assistant for an online shop. Use lookup_order for order questions.',
        messages,
        tools: { lookup_order: lookupOrder },
        stopWhen: stepCountIs(3),
        onError: () => {}, // reported in the stream below; the middleware recorded the failed call
      });
      const encoder = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({
        async start(controller) {
          let answer = '';
          for await (const part of result.stream) {
            if (part.type === 'text-delta') {
              answer += part.text;
              controller.enqueue(encoder.encode(part.text));
            } else if (part.type === 'error') {
              const name = part.error instanceof Error ? part.error.name : 'Error';
              controller.enqueue(encoder.encode(`\n[The model provider failed: ${name}]`));
              controller.close();
              return;
            }
          }
          remember(conversationId, [...messages, { role: 'assistant', content: answer }]);
          interaction.end({ responseText: answer });
          controller.close();
        },
      });
      return new Response(body, {
        headers: {
          'content-type': 'text/plain; charset=utf-8',
          'x-interaction-id': interaction.id,
          'x-conversation-id': conversationId,
        },
      });
    },
  );
});

app.post('/api/feedback', async (c) => {
  const {
    interaction_id: interactionId,
    conversation_id: conversationId,
    helpful,
  } = await c.req.json<{ interaction_id?: string; conversation_id?: string; helpful?: boolean }>();
  if (!interactionId || !conversationId || typeof helpful !== 'boolean') {
    return c.json(
      { error: 'interaction_id, conversation_id and a boolean helpful are required' },
      400,
    );
  }
  trackAction({
    userId: c.req.header('x-user-id'),
    interactionId,
    conversationId,
    actionType: 'feedback_given',
    actionDetails: { feedback_type: 'thumbs', feedback_value: helpful },
  });
  return c.body(null, 204);
});

const publicDir = fileURLToPath(new URL('../public', import.meta.url));
app.use('/*', serveStatic({ root: relative(process.cwd(), publicDir) || '.' }));

const server = serve(
  { fetch: withAiContext(app.fetch), port: Number(process.env.PORT ?? 3000) },
  ({ port }) => {
    console.log(`chat app listening on http://localhost:${port}`);
  },
);

// Flush queued events before exiting so nothing is lost on deploys and restarts.
async function shutdown() {
  // Let in-flight answers finish (and record their events) before the final flush.
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await tracing?.shutdown();
  // Waits for pending classifications, then flushes the RudderStack client.
  await flush();
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());
