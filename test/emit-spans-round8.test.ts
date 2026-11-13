import OpenAI from 'openai';
import Anthropic from '@anthropic-ai/sdk';
import { expect, it, vi } from 'vitest';
import { aiInteraction, flush } from '../src/index.ts';
import { state } from '../src/core/state.ts';
import { wrapGoogleGenAI } from '../src/google-genai/index.ts';
import { wrapOpenAI } from '../src/openai/index.ts';
import { wrapAnthropic } from '../src/anthropic/index.ts';
import { setup } from './helpers.ts';

it('N16/D33 malformed terminal extraction finishes once with error and clears the registry', async () => {
  const a = setup({ emitSpans: true });
  const terminal = { type: 'response.completed', response: { model: 'm', output: {} } };
  await aiInteraction({ userId: 'u' }, async () => {
    const stream = await wrapOpenAI({
      responses: {
        create: async (_p: unknown) =>
          (async function* () {
            yield terminal;
          })(),
      },
    }).responses.create({ model: 'm', stream: true });
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    expect(chunks).toEqual([terminal]);
    expect(a.one('ai_otel_span').properties.status_code).toBe('error');
    expect(state.pendingWrapperSpans.size).toBe(0);
  });
  await flush();
  expect(a.named('ai_otel_span')).toHaveLength(1);
});

it.each(['abort', 'flush'] as const)(
  'N17/D34 AFC tool-pending STOP remains cancelled on %s',
  async (ending) => {
    const a = setup({ emitSpans: true, emitLlmCalls: true });
    const controller = new AbortController();
    let release!: (value: IteratorResult<unknown>) => void;
    let count = 0;
    const raw = {
      [Symbol.asyncIterator]: () => ({
        next: () =>
          ++count === 1
            ? Promise.resolve({
                done: false,
                value: {
                  candidates: [
                    {
                      finishReason: 'STOP',
                      content: { parts: [{ functionCall: { name: 'lookup', args: {} } }] },
                    },
                  ],
                },
              })
            : new Promise<IteratorResult<unknown>>((resolve) => {
                release = resolve;
              }),
      }),
    };
    const stream = await wrapGoogleGenAI({
      models: { generateContentStream: async (_p: unknown) => raw },
    }).models.generateContentStream({
      model: 'm',
      config: { abortSignal: controller.signal, tools: [{ callTool: async () => [] }] },
    });
    const iterator = stream[Symbol.asyncIterator]();
    await iterator.next();
    const pending = iterator.next();
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    try {
      if (ending === 'abort') controller.abort();
      else await flush();
      expect(a.one('ai_otel_span').properties.status_code).toBe('error');
      expect(a.one('ai_llm_response_received').properties.error_type).toBe('cancelled');
      expect(state.pendingWrapperSpans.size).toBe(0);
    } finally {
      release({ done: true, value: undefined });
      await pending;
    }
    expect(a.named('ai_otel_span')).toHaveLength(1);
  },
);

it.each([false, true])(
  'N18/D35 Google exhaustion without terminal preserves spans-off behavior, spans=%s',
  async (emitSpans) => {
    const a = setup({ emitSpans });
    await aiInteraction({ userId: 'u' }, async () => {
      const stream = await wrapGoogleGenAI({
        models: {
          generateContentStream: async (_p: unknown) =>
            (async function* () {
              yield {
                candidates: [{ content: { parts: [{ text: 'partial' }] } }],
                usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 2 },
              };
            })(),
        },
      }).models.generateContentStream({ model: 'm' });
      for await (const _ of stream);
    });
    expect(a.response().response_status).toBe(emitSpans ? 'error' : 'success');
    if (emitSpans) expect(a.one('ai_otel_span').properties.status_code).toBe('error');
    expect(state.pendingWrapperSpans.size).toBe(0);
  },
);

it.each([
  ['openai', false],
  ['openai', true],
  ['anthropic', false],
  ['anthropic', true],
] as const)(
  'P18/D36 %s failed raw response omits all span content, stream=%s',
  async (provider, stream) => {
    const a = setup({ emitSpans: true, captureContent: true });
    const fetch = () =>
      Promise.resolve(
        new Response(JSON.stringify({ error: { message: 'response-private' } }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        }),
      );
    await aiInteraction({ userId: 'u' }, async () => {
      const pending =
        provider === 'openai'
          ? wrapOpenAI(
              new OpenAI({ apiKey: 'test', fetch, maxRetries: 0 }),
            ).chat.completions.create({
              model: 'm',
              messages: [{ role: 'user', content: 'request-private' }],
              stream,
            })
          : wrapAnthropic(new Anthropic({ apiKey: 'test', fetch, maxRetries: 0 })).messages.create({
              model: 'm',
              max_tokens: 1,
              messages: [{ role: 'user', content: 'request-private' }],
              stream,
            });
      await expect(pending.asResponse()).rejects.toMatchObject({ status: 400 });
    });
    const properties = a.one('ai_otel_span').properties;
    expect(properties.status_code).toBe('error');
    expect(properties.gen_ai).not.toHaveProperty('input_messages');
    expect(properties.gen_ai).not.toHaveProperty('output_messages');
    expect(JSON.stringify(properties.otlp)).not.toContain('request-private');
    expect(JSON.stringify(properties.otlp)).not.toContain('response-private');
  },
);

it.each(['response', 'stream'] as const)(
  'P19/P20/D37 flush during %s credits completion cannot override or duplicate the report',
  async (kind) => {
    let flushing: Promise<boolean> | undefined;
    const credits = vi.fn(() => {
      flushing = flush({ timeoutMs: 100 });
      return 3;
    });
    const a = setup({ emitSpans: true, emitLlmCalls: true, credits });
    const response = {
      model: 'm',
      choices: [{ finish_reason: 'stop', message: { content: 'answer' } }],
      usage: { prompt_tokens: 1, completion_tokens: 2 },
    };
    await aiInteraction({ userId: 'u' }, async () => {
      const result = await wrapOpenAI({
        chat: {
          completions: {
            create: async (_p: unknown) =>
              kind === 'response'
                ? response
                : (async function* () {
                    yield response;
                  })(),
          },
        },
      }).chat.completions.create({ model: 'm', messages: [], stream: kind === 'stream' });
      if (kind === 'stream') for await (const _ of result as AsyncIterable<unknown>);
      expect(await flushing).toBe(true);
    });
    expect(credits).toHaveBeenCalledOnce();
    expect(a.one('ai_otel_span').properties.status_code).toBe('ok');
    expect(a.named('ai_llm_response_received')).toHaveLength(1);
    expect(a.response()).toMatchObject({ llm_call_count: 1, total_credits: 3 });
    expect(state.pendingWrapperSpans.size).toBe(0);
  },
);

it('D37 transport reentry without a response ID reports the invocation only once', async () => {
  const a = setup({ emitSpans: true, emitLlmCalls: true });
  const track = a.track.bind(a);
  await aiInteraction({ userId: 'u' }, async (interaction) => {
    a.track = (message) => {
      track(message);
      if (message.event === 'ai_otel_span')
        interaction.recordCall({ provider: 'openai', model: 'm', inputTokens: 1, outputTokens: 2 });
    };
    await wrapOpenAI({
      chat: {
        completions: {
          create: async (_p: unknown) => ({
            model: 'm',
            choices: [],
            usage: { prompt_tokens: 1, completion_tokens: 2 },
          }),
        },
      },
    }).chat.completions.create({ model: 'm', messages: [] });
  });
  expect(a.named('ai_otel_span')).toHaveLength(1);
  expect(a.named('ai_llm_response_received')).toHaveLength(1);
  expect(a.response().llm_call_count).toBe(1);
});

it.each([
  { name: 'manual tools', tools: [{ functionDeclarations: [{ name: 'lookup' }] }] },
  {
    name: 'AFC disabled',
    tools: [{ callTool: async () => [] }],
    automaticFunctionCalling: { disable: true },
  },
  {
    name: 'AFC zero limit',
    tools: [{ callTool: async () => [] }],
    automaticFunctionCalling: { maximumRemoteCalls: 0 },
  },
])('D34 $name STOP is final before cancellation', async (config) => {
  const a = setup({ emitSpans: true });
  const controller = new AbortController();
  const raw = (async function* () {
    yield {
      candidates: [
        {
          finishReason: 'STOP',
          content: { parts: [{ functionCall: { name: 'lookup', args: {} } }] },
        },
      ],
    };
  })();
  const stream = await wrapGoogleGenAI({
    models: { generateContentStream: async (_p: unknown) => raw },
  }).models.generateContentStream({
    model: 'm',
    config: { ...config, abortSignal: controller.signal },
  });
  const iterator = stream[Symbol.asyncIterator]();
  await iterator.next();
  controller.abort();
  expect(a.one('ai_otel_span').properties.status_code).toBe('ok');
  await iterator.return?.();
  expect(state.pendingWrapperSpans.size).toBe(0);
});

it.each([false, true])(
  'N18/D35 Google empty stream is incomplete only with spans=%s',
  async (emitSpans) => {
    const a = setup({ emitSpans });
    await aiInteraction({ userId: 'u' }, async () => {
      const raw = { async *[Symbol.asyncIterator]() {} };
      const stream = await wrapGoogleGenAI({
        models: { generateContentStream: async (_p: unknown) => raw },
      }).models.generateContentStream({ model: 'm' });
      for await (const _ of stream);
    });
    expect(a.response().response_status).toBe(emitSpans ? 'error' : 'success');
    if (emitSpans) expect(a.one('ai_otel_span').properties.status_code).toBe('error');
    expect(state.pendingWrapperSpans.size).toBe(0);
  },
);
