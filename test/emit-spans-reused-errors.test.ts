import OpenAI from 'openai';
import Anthropic from '@anthropic-ai/sdk';
import { ConverseCommand, ConverseStreamCommand } from '@aws-sdk/client-bedrock-runtime';
import { expect, it, vi } from 'vitest';
import { aiInteraction } from '../src/index.ts';
import { wrapOpenAI } from '../src/openai/index.ts';
import { wrapAnthropic } from '../src/anthropic/index.ts';
import { wrapBedrock } from '../src/bedrock/index.ts';
import { wrapGoogleGenAI } from '../src/google-genai/index.ts';
import { captureCallContent } from '../src/core/call-content.ts';
import type { OtlpTraceRequest } from '../src/tracing/otlp.ts';
import { setup } from './helpers.ts';

const providers = [
  'openai.chat',
  'openai.responses',
  'anthropic',
  'bedrock',
  'google.models',
  'google.chat',
] as const;

function invocation(
  provider: (typeof providers)[number],
  error: Error,
  mode: 'sync' | 'request' | 'iteration' | 'readable',
) {
  const create = (_params: unknown) => {
    if (mode === 'sync') throw error;
    if (mode === 'request') return Promise.reject(error);
    const stream = (async function* () {
      yield {};
      throw error;
    })();
    return Promise.resolve(provider === 'bedrock' ? { stream } : stream);
  };
  const streaming = mode === 'iteration' || mode === 'readable';
  const params = {
    model: 'm',
    messages: [],
    input: 'hello',
    contents: 'hello',
    max_tokens: 1,
    stream: streaming,
  };
  if (provider === 'openai.chat') {
    const client = wrapOpenAI({ chat: { completions: { create } } });
    return () => client.chat.completions.create(params);
  }
  if (provider === 'openai.responses') {
    const client = wrapOpenAI({ responses: { create } });
    return () => client.responses.create(params);
  }
  if (provider === 'anthropic') {
    const client = wrapAnthropic({ messages: { create } });
    return () => client.messages.create(params);
  }
  if (provider === 'bedrock') {
    const client = wrapBedrock({ send: create });
    return () =>
      client.send(
        new (streaming ? ConverseStreamCommand : ConverseCommand)({ modelId: 'm', messages: [] }),
      );
  }
  if (provider === 'google.models') {
    const client = wrapGoogleGenAI({
      models: { generateContent: create, generateContentStream: create },
    });
    return () =>
      streaming
        ? client.models.generateContentStream(params)
        : client.models.generateContent(params);
  }
  const chat = wrapGoogleGenAI({
    chats: { create: (_params: unknown) => ({ sendMessage: create, sendMessageStream: create }) },
  }).chats.create({ model: 'm' });
  return () => (streaming ? chat.sendMessageStream(params) : chat.sendMessage(params));
}

it.each(
  providers.flatMap((provider) =>
    ['sync', 'request', 'iteration', 'readable'].map((mode) => ({
      provider,
      mode: mode as 'sync' | 'request' | 'iteration' | 'readable',
    })),
  ),
)(
  'emits one span per $provider invocation reusing an error during $mode; keeps product dedup and omits unknown usage',
  async ({ provider, mode }) => {
    const a = setup({ emitSpans: true, emitLlmCalls: true });
    const error = Object.assign(new Error('reused'), { name: 'APIError' });
    const call = invocation(provider, error, mode);
    await aiInteraction({ userId: 'u' }, async () => {
      for (let n = 0; n < 2; n++) {
        await expect(
          (async () => {
            const result = await call();
            const stream = (
              provider === 'bedrock' ? (result as { stream: unknown }).stream : result
            ) as AsyncIterable<unknown> & { toReadableStream(): ReadableStream };
            if (mode === 'readable') {
              const reader = stream.toReadableStream().getReader();
              while (!(await reader.read()).done);
            } else if (mode === 'iteration') {
              for await (const _ of stream);
            }
          })(),
        ).rejects.toBe(error);
        expect(a.named('ai_otel_span')).toHaveLength(n + 1);
      }
    });
    const spans = a.named('ai_otel_span');
    expect(new Set(spans.map((s) => s.properties.span_id)).size).toBe(2);
    for (const span of spans) {
      expect(span.properties.status_code).toBe('error');
      expect(span.properties.gen_ai).not.toHaveProperty('input_tokens');
      expect(span.properties.gen_ai).not.toHaveProperty('output_tokens');
      const otlp = span.properties.otlp as OtlpTraceRequest;
      expect(
        otlp.resourceSpans[0].scopeSpans[0].spans[0].attributes.map((a) => a.key),
      ).not.toContain('gen_ai.usage.input_tokens');
      expect(
        otlp.resourceSpans[0].scopeSpans[0].spans[0].attributes.map((a) => a.key),
      ).not.toContain('gen_ai.usage.output_tokens');
    }
    expect(a.named('ai_llm_response_received')).toHaveLength(1);
  },
);

it.each(['openai.chat', 'openai.responses', 'anthropic'] as const)(
  'emits one span per %s SDK stream helper invocation reusing an error',
  async (provider) => {
    const a = setup({ emitSpans: true, emitLlmCalls: true });
    const error =
      provider === 'anthropic'
        ? new Anthropic.AnthropicError('reused helper failure')
        : new OpenAI.OpenAIError('reused helper failure');
    const rawOpenai = new OpenAI({ apiKey: 'test', maxRetries: 0 });
    const rawAnthropic = new Anthropic({ apiKey: 'test', maxRetries: 0 });
    const fail = () => {
      throw error;
    };
    vi.spyOn(rawOpenai.chat.completions, 'create').mockImplementation(fail);
    vi.spyOn(rawOpenai.responses, 'create').mockImplementation(fail);
    vi.spyOn(rawAnthropic.messages, 'create').mockImplementation(fail);
    const openai = wrapOpenAI(rawOpenai);
    const anthropic = wrapAnthropic(rawAnthropic);
    await aiInteraction({ userId: 'u' }, async () => {
      for (let n = 0; n < 2; n++) {
        const helper =
          provider === 'anthropic'
            ? anthropic.messages.stream({ model: 'm', messages: [], max_tokens: 1 }).finalMessage()
            : provider === 'openai.chat'
              ? openai.chat.completions.stream({ model: 'm', messages: [] }).finalChatCompletion()
              : openai.responses.stream({ model: 'm', input: 'hello' }).finalResponse();
        await expect(helper).rejects.toBe(error);
        expect(a.named('ai_otel_span')).toHaveLength(n + 1);
      }
    });
    expect(a.named('ai_llm_response_received')).toHaveLength(1);
  },
);

it('removes a nested serialized Buffer list item from tool arguments', () => {
  setup({ captureContent: true, redact: false });
  expect(
    captureCallContent({
      outputToolCalls: [
        { name: 'tool', arguments: { nested: [{ type: 'Buffer', data: [1, 2] }, 'keep'] } },
      ],
    })?.outputToolCalls,
  ).toEqual([{ name: 'tool', arguments: { nested: ['keep'] } }]);
});

it('keeps a Date in tool arguments as its toJSON ISO string', () => {
  setup({ captureContent: true, redact: false });
  const date = new Date('2026-11-13T12:34:56.000Z');
  expect(
    captureCallContent({ outputToolCalls: [{ name: 'tool', arguments: { date } }] })
      ?.outputToolCalls,
  ).toEqual([{ name: 'tool', arguments: { date: date.toJSON() } }]);
});
