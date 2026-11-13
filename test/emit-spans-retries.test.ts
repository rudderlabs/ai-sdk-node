import OpenAI from 'openai';
import { startMockLlmServer } from '@internal/testkit';
import { expect, it } from 'vitest';
import { aiInteraction } from '../src/index.ts';
import { wrapOpenAI } from '../src/openai/index.ts';
import { setup } from './helpers.ts';

it('covers actual SDK retry delay in one wrapper span', async () => {
  const llm = await startMockLlmServer();
  const a = setup({ emitSpans: true, emitLlmCalls: true });
  try {
    llm.script(
      'openai.chat',
      { status: 500, json: { error: { message: 'retry', type: 'server_error' } } },
      {
        json: {
          id: 'retried',
          model: 'm',
          choices: [
            { index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'answer' } },
          ],
          usage: { prompt_tokens: 2, completion_tokens: 1 },
        },
      },
    );
    const client = wrapOpenAI(
      new OpenAI({ apiKey: 'test', baseURL: llm.openaiBaseUrl, maxRetries: 1 }),
    );
    await aiInteraction({ userId: 'u' }, () =>
      client.chat.completions.create({
        model: 'm',
        messages: [{ role: 'user', content: 'hello' }],
      }),
    );
    expect(a.one('ai_otel_span').properties.duration_ms).toBeGreaterThan(100);
    expect(a.one('ai_llm_response_received').properties.span_id).toBe(
      a.one('ai_otel_span').properties.span_id,
    );
  } finally {
    await llm.close();
  }
});

it('keeps stream-usage fallback and the accepted stream in one span', async () => {
  const llm = await startMockLlmServer();
  const a = setup({ emitSpans: true, emitLlmCalls: true });
  try {
    llm.script(
      'openai.chat',
      {
        status: 400,
        json: { error: { message: 'unsupported stream_options', type: 'invalid_request_error' } },
      },
      {
        sse: [
          {
            data: {
              id: 'fallback',
              model: 'm',
              choices: [{ index: 0, delta: { content: 'answer' } }],
            },
          },
          {
            data: {
              id: 'fallback',
              model: 'm',
              choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            },
          },
          { data: '[DONE]' },
        ],
      },
    );
    const client = wrapOpenAI(
      new OpenAI({ apiKey: 'test', baseURL: llm.openaiBaseUrl, maxRetries: 0 }),
    );
    await aiInteraction({ userId: 'u' }, async () => {
      const stream = await client.chat.completions.create({
        model: 'm',
        stream: true,
        messages: [{ role: 'user', content: 'hello' }],
      });
      for await (const _ of stream);
    });
    expect(a.one('ai_otel_span').properties.status_code).toBe('ok');
    expect(a.one('ai_llm_response_received').properties.span_id).toBe(
      a.one('ai_otel_span').properties.span_id,
    );
  } finally {
    await llm.close();
  }
});
