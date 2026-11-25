/* eslint-disable @typescript-eslint/no-explicit-any -- provider wire shapes */
import { expect, it } from 'vitest';
import { startInteraction } from '../src/index.ts';
import { RudderStackCallbackHandler } from '../src/langchain/index.ts';
import { rudderstackMiddleware } from '../src/vercel-ai-sdk/index.ts';
import { setup } from './helpers.ts';

// With only tool-call span capture, chat spans drop message attributes, so no message
// serializer runs; main ran none here either.
const toolCallsOnly = () =>
  setup({ captureContent: { spans: { toolCalls: true } }, emitLlmCalls: true, emitSpans: true });

it('LangChain chat messages run no serializer with toolCalls-only span capture', async () => {
  const a = toolCallsOnly();
  let n = 0;
  const counted = (content: string) => ({
    type: 'human',
    content,
    toJSON() {
      n++;
      return { type: 'human', content };
    },
  });
  const handler = new RudderStackCallbackHandler();
  const i = startInteraction({ userId: 'u' });
  await i.run(async () => {
    handler.handleChatModelStart(
      { lc: 1, type: 'constructor', id: [], kwargs: {} } as never,
      [[counted('question')]] as never,
      'run-m',
      undefined,
      {},
      [],
      { ls_provider: 'openai' },
    );
    handler.handleLLMEnd(
      {
        generations: [[{ text: 'answer', message: { ...counted('answer'), type: 'ai' } }]],
        llmOutput: { tokenUsage: { promptTokens: 2, completionTokens: 1 } },
      } as never,
      'run-m',
    );
  });
  i.end();
  expect(n).toBe(0);
  expect(a.invalid()).toEqual([]);
});

it.each(['generate', 'stream'])(
  'Vercel %s request messages run no serializer with toolCalls-only span capture',
  async (mode) => {
    toolCallsOnly();
    let n = 0;
    const message: any = {
      role: 'user',
      content: [{ type: 'text', text: 'question' }],
      toJSON() {
        n++;
        return { role: 'user', content: [{ type: 'text', text: 'question' }] };
      },
    };
    const i = startInteraction({ userId: 'u' });
    const finish: any = {
      type: 'finish',
      finishReason: { unified: 'stop' },
      usage: { inputTokens: { total: 2 }, outputTokens: { total: 1 } },
    };
    await i.run(async () => {
      const options: any = {
        model: { provider: 'openai', modelId: 'm' },
        params: { prompt: [message] },
      };
      if (mode === 'generate')
        await rudderstackMiddleware().wrapGenerate!({
          ...options,
          doGenerate: async () => ({
            content: [{ type: 'text', text: 'answer' }],
            finishReason: { unified: 'stop' },
            usage: { inputTokens: { total: 2 }, outputTokens: { total: 1 } },
          }),
        });
      else {
        const result: any = (
          await rudderstackMiddleware().wrapStream!({
            ...options,
            doStream: async () => ({
              stream: new ReadableStream({
                start(c) {
                  c.enqueue({ type: 'text-delta', id: '1', delta: 'answer' });
                  c.enqueue(finish);
                  c.close();
                },
              }),
            }),
          })
        ).stream;
        const received: unknown[] = [];
        for await (const p of result) received.push(p);
        expect(received.length).toBe(2);
      }
    });
    i.end();
    expect(n).toBe(0);
  },
);
