/* eslint-disable @typescript-eslint/no-explicit-any -- language-model fixture shapes */
import { APICallError } from '@ai-sdk/provider';
import { streamText, wrapLanguageModel } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { createOpenAI } from '@ai-sdk/openai';
import { rudderstackMiddleware } from '../src/vercel-ai-sdk/index.ts';
import type { Interaction } from '../src/index.ts';
import type { SerializerCase } from './serializer-capture-driver.ts';
import type { FakeAnalytics } from './helpers.ts';

export async function vercelErrorFixture(
  c: SerializerCase,
  i: Interaction,
  a: FakeAnalytics,
): Promise<any> {
  const s = c.setup;
  const error =
    s.error_class === 'AbortError' || c.id.includes('aborterror')
      ? new DOMException(s.message ?? 'caller cancelled', 'AbortError')
      : new APICallError({
          message: s.message ?? 'maximum context length exceeded',
          url: 'local',
          requestBodyValues: {},
          statusCode: s.status_code ?? 400,
          isRetryable: false,
        });
  let received: unknown;
  let model: any;
  if (s.provider === 'real_openai') {
    const wire =
      [
        {
          id: 'chat-1',
          model: 'gpt-4o-mini',
          choices: [
            { index: 0, delta: { role: 'assistant', content: 'partial' }, finish_reason: null },
          ],
        },
        {
          error: {
            message: 'maximum context length exceeded',
            type: 'invalid_request_error',
            code: 'context_length_exceeded',
          },
        },
      ]
        .map((v) => `data: ${JSON.stringify(v)}\n\n`)
        .join('') + 'data: [DONE]\n\n';
    const provider = createOpenAI({
      apiKey: 'test',
      fetch: async () => new Response(wire, { headers: { 'Content-Type': 'text/event-stream' } }),
    });
    const replacement = {
      specificationVersion: 'v4',
      wrapStream: async ({ doStream }: any) => {
        const r = await doStream();
        return {
          ...r,
          stream: r.stream.pipeThrough(
            new TransformStream({
              transform(part, controller) {
                controller.enqueue(part.type === 'error' ? { ...part, error } : part);
              },
            }),
          ),
        };
      },
    };
    model = wrapLanguageModel({
      model: provider.chat('gpt-4o-mini'),
      middleware: [rudderstackMiddleware(), replacement],
    });
  } else
    model = wrapLanguageModel({
      model: new MockLanguageModelV4({
        doStream: async () => ({
          stream: new ReadableStream({
            start(controller) {
              controller.enqueue({ type: 'stream-start', warnings: [] });
              controller.enqueue({ type: 'error', error });
              controller.close();
            },
          }),
        }),
      }),
      middleware: rudderstackMiddleware(),
    });
  await i.run(async () => {
    const result = streamText({
      model,
      prompt: 'hello',
      maxRetries: 0,
      onError: ({ error }) => {
        received = error;
      },
    });
    await result.consumeStream();
  });
  i.end();
  return {
    app_error_same: received === error,
    error_type: a.one('ai_llm_response_received').properties.error_type,
    response_status: a.one('ai_response_received').properties.response_status,
  };
}
