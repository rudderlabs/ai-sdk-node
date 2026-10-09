// An Express support bot instrumented with @rudderstack/ai.
//
// Identity comes from the request: x-user-id (your user ID) and x-anonymous-id (the
// anonymousId your browser SDK generated, rudderanalytics.getAnonymousId()).
//
// POST /chat      { message, conversationId? }  -> streamed text answer
//                 response headers carry x-interaction-id and x-conversation-id
// POST /feedback  { interactionId, conversationId, action: 'thumbs_up' | 'thumbs_down' | 'copied' }
//
// Each answer takes a classifier call (intent) and a writer call that may use a tool,
// so one ai_response_received sums two or three model calls.
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import {
  createTextStreamResponse,
  generateText,
  stepCountIs,
  streamText,
  toTextStream,
  tool,
  wrapLanguageModel,
  type LanguageModel,
  type ModelMessage,
} from 'ai';
import express, { type Response as ExpressResponse } from 'express';
import { z } from 'zod';
import { aiInteraction, trackAction, type AnalyticsClient } from '@rudderstack/ai';
import { rudderstackMiddleware } from '@rudderstack/ai/vercel-ai-sdk';

const INTENTS = ['refund_request', 'order_status', 'other'] as const;
type Intent = (typeof INTENTS)[number];

const ORDERS: Record<string, { item: string; status: string; refundable: boolean }> = {
  '1234': { item: 'Trail running shoes', status: 'shipped', refundable: true },
  '5678': { item: 'Gift card', status: 'delivered', refundable: false },
};

const lookupOrder = tool({
  description: 'Look up an order by its number',
  inputSchema: z.object({ orderId: z.string() }),
  execute: async ({ orderId }) => {
    const order = ORDERS[orderId];
    return order ? { found: true, orderId, ...order } : { found: false, orderId };
  },
});

const classifierPrompt = (message: string) =>
  `Classify the customer message into exactly one of: ${INTENTS.join(', ')}. Reply with the label only.\n\nMessage: ${message}`;
const toIntent = (label: string): Intent =>
  INTENTS.find((i) => label.toLowerCase().includes(i)) ?? 'other';

/** Sends a web Response (status, headers, streamed body) through Express. */
async function sendWebResponse(res: ExpressResponse, response: Response): Promise<void> {
  res.status(response.status);
  response.headers.forEach((value, key) => res.setHeader(key, value));
  if (!response.body) {
    res.end();
    return;
  }
  const body = Readable.fromWeb(response.body as NodeReadableStream<Uint8Array>);
  // A client that disconnects cancels the body, which ends the interaction as `cancelled`.
  res.on('close', () => body.destroy());
  body.pipe(res);
}

export function createApp({
  analytics,
  model,
}: {
  analytics: AnalyticsClient;
  model: LanguageModel;
}) {
  // agentName labels each model's usage_breakdown entry.
  const track = (agentName: string) =>
    wrapLanguageModel({
      model: model as never,
      middleware: rudderstackMiddleware({ analytics, agentName }),
    });
  const classifier = track('classifier');
  const writer = track('writer');
  const conversations = new Map<string, ModelMessage[]>();

  const app = express();
  app.use(express.json());

  app.get('/healthz', (_req, res) => {
    res.json({ ok: true });
  });

  app.post('/chat', async (req, res) => {
    const userId = req.get('x-user-id') ?? 'demo_user';
    const anonymousId = req.get('x-anonymous-id');
    const body = req.body as { message?: unknown; conversationId?: unknown };
    const message = typeof body.message === 'string' ? body.message : '';
    const conversationId =
      typeof body.conversationId === 'string' ? body.conversationId : randomUUID();
    if (!message) {
      res.status(400).json({ error: 'message is required' });
      return;
    }
    const history = conversations.get(conversationId) ?? [];

    try {
      const response = await aiInteraction(
        {
          userId,
          anonymousId,
          conversationId,
          feature: 'support_bot',
          inputMethod: 'text',
          promptText: message,
        },
        async (interaction) => {
          const { text: label } = await generateText({
            model: classifier,
            prompt: classifierPrompt(message),
          });
          const intent = toIntent(label);
          interaction.setIntent(intent);

          const messages: ModelMessage[] = [...history, { role: 'user', content: message }];
          const result = streamText({
            model: writer,
            system:
              'You are a concise support assistant for an online shop. Use lookup_order for questions about an order.',
            messages,
            tools: { lookup_order: lookupOrder },
            stopWhen: stepCountIs(3),
            onFinish: ({ text, steps }) => {
              conversations.set(conversationId, [
                ...messages,
                { role: 'assistant', content: text },
              ]);
              const order = steps.flatMap((s) => s.toolResults).at(-1)?.output as
                { refundable?: boolean } | undefined;
              interaction.setOutcome(
                intent !== 'refund_request'
                  ? 'answered'
                  : order?.refundable
                    ? 'resolved'
                    : 'escalated',
              );
              // The whole answer is known here: end the interaction with its text.
              interaction.end({ responseText: text });
            },
          });
          // Returning a Response keeps the interaction open until the body has streamed.
          return createTextStreamResponse({
            headers: {
              'x-interaction-id': interaction.id,
              'x-conversation-id': conversationId,
              'x-intent': intent,
            },
            stream: toTextStream({ stream: result.stream }),
          });
        },
      );
      await sendWebResponse(res, response);
    } catch (err) {
      res
        .status(502)
        .json({ error: err instanceof Error ? err.message : String(err), conversationId });
    }
  });

  app.post('/feedback', (req, res) => {
    const userId = req.get('x-user-id') ?? 'demo_user';
    const anonymousId = req.get('x-anonymous-id');
    const { interactionId, conversationId, action } = req.body as Record<
      string,
      string | undefined
    >;
    if (!interactionId || !conversationId) {
      res.status(400).json({ error: 'interactionId and conversationId are required' });
      return;
    }
    if (action === 'copied') {
      trackAction({
        analytics,
        userId,
        anonymousId,
        interactionId,
        conversationId,
        actionType: 'copied_response',
      });
    } else {
      trackAction({
        analytics,
        userId,
        anonymousId,
        interactionId,
        conversationId,
        actionType: 'feedback_given',
        actionDetails: {
          feedback_type: 'thumbs',
          feedback_value: action === 'thumbs_down' ? -1 : 1,
        },
      });
    }
    res.json({ ok: true });
  });

  return app;
}
