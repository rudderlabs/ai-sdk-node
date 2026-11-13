import type { OtlpTraceRequest } from '../src/tracing/otlp.ts';
import OpenAI from 'openai';
import Anthropic from '@anthropic-ai/sdk';
import { expect, it } from 'vitest';
import { aiInteraction } from '../src/index.ts';
import { wrapOpenAI } from '../src/openai/index.ts';
import { wrapAnthropic } from '../src/anthropic/index.ts';
import { setup } from './helpers.ts';

it.each(['openai', 'anthropic'] as const)(
  'emits exactly one %s raw-response span without consuming the body',
  async (provider) => {
    const a = setup({ emitSpans: true, emitLlmCalls: true });
    const body =
      provider === 'openai'
        ? {
            id: 'raw',
            model: 'm',
            choices: [{ finish_reason: 'stop', message: { content: 'hi' } }],
            usage: { prompt_tokens: 2, completion_tokens: 1 },
          }
        : {
            id: 'raw',
            type: 'message',
            model: 'm',
            role: 'assistant',
            content: [{ type: 'text', text: 'hi' }],
            stop_reason: 'end_turn',
            usage: { input_tokens: 2, output_tokens: 1 },
          };
    const fetch = () =>
      Promise.resolve(
        new Response(JSON.stringify(body), {
          status: 201,
          headers: { 'content-type': 'application/json' },
        }),
      );
    const create =
      provider === 'openai'
        ? () =>
            wrapOpenAI(
              new OpenAI({ apiKey: 'test', fetch, maxRetries: 0 }),
            ).chat.completions.create({ model: 'm', messages: [] })
        : () =>
            wrapAnthropic(new Anthropic({ apiKey: 'test', fetch, maxRetries: 0 })).messages.create({
              model: 'm',
              messages: [],
              max_tokens: 1,
            });
    await aiInteraction({ userId: 'u' }, async () => {
      const pending = create();
      const raw = await pending.asResponse();
      expect(raw.status).toBe(201);
      expect(a.named('ai_otel_span')).toHaveLength(1);
      const properties = a.one('ai_otel_span').properties;
      expect(properties.status_code).toBe('ok');
      const otlp = properties.otlp as OtlpTraceRequest;
      expect(otlp.resourceSpans[0].scopeSpans[0].spans[0].attributes).toContainEqual({
        key: 'http.response.status_code',
        value: { intValue: '201' },
      });
      expect(properties.gen_ai).not.toHaveProperty('input_tokens');
      expect(properties.gen_ai).not.toHaveProperty('output_tokens');
      expect(await raw.json()).toEqual(body);
      expect(await pending.asResponse()).toBe(raw);
    });
    expect(a.named('ai_otel_span')).toHaveLength(1);
  },
);

it.each(['openai', 'anthropic'] as const)(
  'emits one %s withResponse span with usage across repeated consumption',
  async (provider) => {
    const a = setup({ emitSpans: true });
    const body =
      provider === 'openai'
        ? {
            id: 'parsed',
            model: 'm',
            choices: [],
            usage: { prompt_tokens: 2, completion_tokens: 1 },
          }
        : { id: 'parsed', model: 'm', content: [], usage: { input_tokens: 2, output_tokens: 1 } };
    const fetch = () =>
      Promise.resolve(
        new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } }),
      );
    await aiInteraction({ userId: 'u' }, async () => {
      const pending =
        provider === 'openai'
          ? wrapOpenAI(
              new OpenAI({ apiKey: 'test', fetch, maxRetries: 0 }),
            ).chat.completions.create({ model: 'm', messages: [] })
          : wrapAnthropic(new Anthropic({ apiKey: 'test', fetch, maxRetries: 0 })).messages.create({
              model: 'm',
              messages: [],
              max_tokens: 1,
            });
      const { data } = await pending.withResponse();
      expect((await pending).id).toBe(data.id);
    });
    expect(a.one('ai_otel_span').properties.gen_ai).toMatchObject({
      input_tokens: 2,
      output_tokens: 1,
    });
  },
);

it('keeps product admission independent when an orphan raw response is parsed later', async () => {
  const a = setup({ emitSpans: true, emitLlmCalls: true });
  const fetch = () =>
    Promise.resolve(
      new Response(
        JSON.stringify({
          id: 'raw-then-parsed',
          model: 'm',
          choices: [],
          usage: { prompt_tokens: 2, completion_tokens: 1 },
        }),
        { headers: { 'content-type': 'application/json' } },
      ),
    );
  const pending = wrapOpenAI(
    new OpenAI({ apiKey: 'test', fetch, maxRetries: 0 }),
  ).chat.completions.create({ model: 'm', messages: [] });
  await pending.asResponse();
  await pending;
  expect(a.named('ai_otel_span')).toHaveLength(1);
  expect(a.response()).toMatchObject({
    llm_call_count: 1,
    total_input_tokens: 2,
    total_output_tokens: 1,
  });
  expect(a.one('ai_llm_response_received').properties.span_id).toBe(
    a.one('ai_otel_span').properties.span_id,
  );
});
