import { createAnthropic } from '@ai-sdk/anthropic';
import { createOpenAI } from '@ai-sdk/openai';
import { aiInteraction, flush } from '@rudderstack/ai';
import { rudderstackMiddleware } from '@rudderstack/ai/vercel-ai-sdk';
import { waitUntil } from '@vercel/functions';
import { generateText, stepCountIs, tool, wrapLanguageModel } from 'ai';
import { z } from 'zod';

// OpenAI by default; Anthropic when only ANTHROPIC_API_KEY is set.
const baseModel =
  process.env.OPENAI_API_KEY || !process.env.ANTHROPIC_API_KEY
    ? createOpenAI(process.env.OPENAI_BASE_URL ? { baseURL: process.env.OPENAI_BASE_URL } : {})(
        process.env.OPENAI_MODEL ?? 'gpt-5-mini',
      )
    : createAnthropic(
        process.env.ANTHROPIC_BASE_URL ? { baseURL: process.env.ANTHROPIC_BASE_URL } : {},
      )(process.env.ANTHROPIC_MODEL ?? 'claude-sonnet-4-5');
// Product events: one ai_user_prompt_created and one ai_response_received per answer.
const model = wrapLanguageModel({ model: baseModel, middleware: rudderstackMiddleware() });

const tools = {
  lookup_order: tool({
    description: 'Look up the shipping status of an order',
    inputSchema: z.object({ orderId: z.string() }),
    execute: async ({ orderId }) => ({ orderId, status: 'shipped', eta: '2 days' }),
  }),
};

// POST /api/chat  { "message": "...", "conversationId": "..." }  with header `x-user-id`.
export async function POST(req: Request): Promise<Response> {
  const { message, conversationId } = (await req.json().catch(() => ({}))) as {
    message?: string;
    conversationId?: string;
  };
  if (!message) return Response.json({ error: 'message is required' }, { status: 400 });

  // Spans started inside carry its interaction_id; its ai_response_received carries their trace_id.
  const result = await aiInteraction(
    {
      userId: req.headers.get('x-user-id') ?? undefined,
      conversationId,
      feature: 'support_chat',
    },
    () =>
      generateText({
        model,
        instructions: 'You are a support assistant for an online store. Keep answers short.',
        prompt: message,
        tools,
        stopWhen: stepCountIs(3),
        telemetry: { functionId: 'support-chat' },
      }),
  );
  // Serverless runtimes may freeze as soon as this handler returns. Keep the invocation alive until
  // the response, its asynchronous classification, and the RudderStack client queue are flushed.
  waitUntil(flush());
  return Response.json({ text: result.text });
}
