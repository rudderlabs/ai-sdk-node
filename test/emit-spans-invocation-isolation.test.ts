import { ConverseCommand } from '@aws-sdk/client-bedrock-runtime';
import { wrapBedrock } from '../src/bedrock/index.ts';
import { wrapGoogleGenAI } from '../src/google-genai/index.ts';
import type { OtlpTraceRequest } from '../src/tracing/otlp.ts';
import { trace } from '@opentelemetry/api';
import OpenAI from 'openai';
import Anthropic from '@anthropic-ai/sdk';
import { expect, it, vi } from 'vitest';
import {
  aiContext,
  aiInteraction,
  aiTask,
  configure,
  span,
  startInteraction,
} from '../src/index.ts';
import { wrapOpenAI } from '../src/openai/index.ts';
import { wrapAnthropic } from '../src/anthropic/index.ts';
import { normalizedSpanToTrackMessage } from '../src/tracing/normalized.ts';
import { spanToTrackMessage } from '../src/tracing/mapper.ts';
import { fixtureToSpan } from './tracing/helpers.ts';
import { checkedClient, setup } from './helpers.ts';

const otlpSpan = (message: { properties: Record<string, unknown> }) =>
  (message.properties.otlp as OtlpTraceRequest).resourceSpans[0].scopeSpans[0].spans[0];

const request = { model: 'm', messages: [] };
const response = {
  id: 'alice-response',
  model: 'm',
  choices: [],
  usage: { prompt_tokens: 2, completion_tokens: 1 },
};
const client = () =>
  wrapOpenAI({ chat: { completions: { create: async (_request: unknown) => response } } });
const external = { traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), traceFlags: 1 };
const other = { traceId: 'c'.repeat(32), spanId: 'd'.repeat(16), traceFlags: 1 };
const fixture = {
  traceId: external.traceId,
  spanId: external.spanId,
  name: 'chat m',
  kind: 'client' as const,
  startTimeUnixNano: '1760000000000000000',
  endTimeUnixNano: '1760000000001000000',
};

it.each(['other interaction', 'same interaction'])(
  'N1/D1 credits reentry owns no invocation span: %s',
  async (owner) => {
    let hook = false;
    const a = setup({
      emitSpans: true,
      emitLlmCalls: true,
      credits: () => {
        if (!hook) {
          hook = true;
          (owner === 'same interaction' ? alice : bob).recordCall({
            provider: 'openai',
            model: 'm',
            responseId: 'hook-response',
            inputTokens: 1,
            outputTokens: 1,
          });
        }
        return 1;
      },
    });
    const alice = startInteraction({ userId: 'alice' });
    const bob = startInteraction({ userId: 'bob' });
    await alice.run(() => client().chat.completions.create(request));
    alice.end();
    bob.end();
    const emitted = a.one('ai_otel_span');
    expect(emitted.userId).toBe('alice');
    expect(emitted.properties.interaction_id).toBe(alice.id);
    expect(otlpSpan(emitted).attributes).toContainEqual({
      key: 'gen_ai.response.id',
      value: { stringValue: response.id },
    });
    const calls = a.named('ai_llm_response_received');
    expect(
      calls.find((e) => e.properties.response_id === 'hook-response')!.properties,
    ).not.toHaveProperty('span_id');
    expect(calls.find((e) => e.properties.response_id === response.id)!.properties.span_id).toBe(
      emitted.properties.span_id,
    );
  },
);

it.each(['explicit', 'cookies'])(
  'N2/D2 standalone span captures start identity, traits and destination: %s',
  (identity) => {
    const a = setup({ emitSpans: true });
    const b = checkedClient();
    const context = { traits: { role: 'alice' } };
    aiContext(
      {
        analytics: a,
        context,
        ...(identity === 'explicit'
          ? { userId: 'alice', anonymousId: 'alice-anon' }
          : { cookies: { rl_user_id: '"alice"', rl_anonymous_id: '"alice-anon"' } }),
      },
      () =>
        span({ name: 'standalone', operation: 'retrieval' }, (handle) => {
          context.traits.role = 'changed';
          aiContext(
            {
              userId: 'bob',
              anonymousId: 'bob-anon',
              analytics: b,
              context: { traits: { role: 'bob' } },
            },
            () => handle.end(),
          );
        }),
    );
    expect(b.named('ai_otel_span')).toHaveLength(0);
    expect(a.one('ai_otel_span')).toMatchObject({
      userId: 'alice',
      anonymousId: 'alice-anon',
      context: { traits: { role: 'alice' } },
    });
  },
);

it('N2/D2 wrapper captures global destination when the invocation starts', async () => {
  const a = setup({ emitSpans: true });
  const b = checkedClient();
  await aiInteraction({ userId: 'alice' }, () =>
    wrapOpenAI({
      chat: {
        completions: {
          create: async (_request: unknown) => {
            configure({ analytics: b });
            return response;
          },
        },
      },
    }).chat.completions.create(request),
  );
  expect(a.one('ai_otel_span').userId).toBe('alice');
  expect(b.named('ai_otel_span')).toHaveLength(0);
});

it('N3/D3 SDK spans use product identity under a shared external OTel trace', async () => {
  const a = setup({ emitSpans: true });
  const mock = vi.spyOn(trace, 'getSpanContext').mockReturnValue(external);
  try {
    for (const userId of ['alice', 'bob'])
      await aiInteraction({ userId }, async () => {
        span({ name: userId, operation: 'retrieval' }, () => undefined);
        await client().chat.completions.create(request);
      });
    await aiTask('system', { parentInteractionId: null, flush: false }, async () => {
      span({ name: 'system', operation: 'retrieval' }, () => undefined);
      await client().chat.completions.create(request);
    });
    span({ name: 'standalone-system', operation: 'retrieval' }, () => undefined);
    for (const event of a.named('ai_otel_span')) {
      const product = a
        .named('ai_response_received')
        .find((e) => e.properties.interaction_id === event.properties.interaction_id);
      expect(event.userId).toBe(product?.userId);
      expect(event.anonymousId).toBe(
        product?.anonymousId ?? (product?.userId ? undefined : 'ai_system'),
      );
      expect(event.anonymousId).not.toBe(external.traceId);
    }
    expect(spanToTrackMessage(fixtureToSpan(fixture))!.anonymousId).toBe(external.traceId);
  } finally {
    mock.mockRestore();
  }
});

it.each(['manual', 'wrapper'] as const)(
  'N4/G3/D4 %s fixes the first OTel trace across context changes and JSON resume',
  async (kind) => {
    const a = setup({ emitSpans: true });
    const mock = vi.spyOn(trace, 'getSpanContext').mockReturnValue(external);
    const invoke = () =>
      kind === 'manual'
        ? span({ name: 'manual', operation: 'retrieval' }, () => undefined)
        : client().chat.completions.create(request);
    try {
      const i = startInteraction({ userId: 'alice' });
      await i.run(invoke);
      mock.mockReturnValue(other);
      await i.run(invoke);
      mock.mockReturnValue(undefined);
      await i.run(invoke);
      const snapshot = JSON.parse(JSON.stringify(i.pause()));
      expect(snapshot.sdk_trace_id).toBe(external.traceId);
      mock.mockReturnValue(other);
      const resumed = startInteraction({ resume: snapshot });
      await resumed.run(invoke);
      resumed.end();
      const events = a.named('ai_otel_span');
      expect(events).toHaveLength(4);
      expect(events.map((e) => e.properties.trace_id)).toEqual(Array(4).fill(external.traceId));
      expect(events.map((e) => e.properties.parent_span_id)).toEqual([
        external.spanId,
        null,
        null,
        null,
      ]);
    } finally {
      mock.mockRestore();
    }
  },
);

it.each([false, true])(
  'N5/D8 iterator.throw preserves consumer error without waiting for cleanup, emitSpans=%s',
  async (emitSpans) => {
    setup({ emitSpans });
    for (const cleanup of ['reject', 'hang', 'throw'] as const) {
      const error = new Error('consumer failure');
      const close = vi.fn(() => {
        if (cleanup === 'throw') throw new Error('cleanup failure');
        return cleanup === 'reject'
          ? Promise.reject(new Error('cleanup failure'))
          : new Promise<IteratorResult<unknown>>(() => undefined);
      });
      const raw = {
        [Symbol.asyncIterator]: () => ({
          next: async () => ({ done: false, value: { choices: [] } }),
          return: close,
        }),
      };
      await aiInteraction({ userId: 'u' }, async () => {
        const stream = await wrapOpenAI({
          chat: { completions: { create: async (_request: unknown) => raw } },
        }).chat.completions.create({ ...request, stream: true });
        const iterator = stream[Symbol.asyncIterator]() as unknown as AsyncGenerator;
        await iterator.next();
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          expect(
            await Promise.race([
              iterator.throw(error).catch((e: unknown) => e),
              new Promise((resolve) => {
                timer = setTimeout(() => resolve('delayed'), 100);
              }),
            ]),
          ).toBe(error);
          expect(close).toHaveBeenCalledOnce();
        } finally {
          clearTimeout(timer);
        }
      });
    }
  },
);

it.each([false, true])(
  'G1/D5 already masked content never exempts exception text, captureContent=%s',
  (captureContent) => {
    setup({ captureContent, redact: (text) => text.replace('private', '[hook]') });
    const message = normalizedSpanToTrackMessage(
      fixtureToSpan({
        ...fixture,
        status: { code: 'error', message: 'private a@example.com' },
        events: [
          {
            name: 'exception',
            timeUnixNano: fixture.endTimeUnixNano,
            attributes: { 'exception.message': 'private a@example.com' },
          },
        ],
      }),
      { captureContent, contentMasked: true },
    )!;
    const serialized = JSON.stringify(message);
    expect(serialized).not.toContain('private');
    expect(serialized).not.toContain('a@example.com');
    if (captureContent)
      expect(otlpSpan(message).events[0]!.attributes).toContainEqual({
        key: 'exception.message',
        value: { stringValue: '[hook] [email]' },
      });
  },
);

it.each([false, true])(
  'D5 wrapper errors capture original status and exception text safely, captureContent=%s',
  async (captureContent) => {
    const a = setup({
      emitSpans: true,
      captureContent,
      redact: (text) => text.replace('private', '[hook]'),
    });
    const error = new Error('private a@example.com');
    await expect(
      aiInteraction({ userId: 'u' }, () =>
        wrapOpenAI({
          chat: {
            completions: {
              create: async (_request: unknown) => {
                throw error;
              },
            },
          },
        }).chat.completions.create(request),
      ),
    ).rejects.toBe(error);
    const event = a.one('ai_otel_span');
    expect(JSON.stringify(event)).not.toContain('private');
    expect(JSON.stringify(event)).not.toContain('a@example.com');
    if (captureContent) {
      expect(event.properties.status_message).toBe('[hook] [email]');
      expect(otlpSpan(event).events[0]!.attributes).toContainEqual({
        key: 'exception.message',
        value: { stringValue: '[hook] [email]' },
      });
    }
  },
);

it.each([false, true])(
  'G2/D6 summaries and OTLP omit byte finish reasons, captureContent=%s',
  (captureContent) => {
    setup();
    const bytes = Buffer.from('private');
    const attributes = {
      'gen_ai.response.finish_reasons': [bytes, new Uint8Array(bytes), 'stop'],
      custom: { bytes },
    };
    const input = fixtureToSpan({ ...fixture, attributes });
    for (const message of [
      spanToTrackMessage(input, { captureContent })!,
      normalizedSpanToTrackMessage(input, { captureContent })!,
    ]) {
      expect(message.properties.gen_ai).toMatchObject({ finish_reasons: ['stop'] });
      expect(JSON.stringify(message)).not.toContain(bytes.toString('base64'));
      expect(JSON.stringify(message)).not.toContain('bytesValue');
    }
  },
);

it.each([false, true])(
  'D6 summaries use binary-stripped attributes for data URIs, captureContent=%s',
  (captureContent) => {
    setup();
    const input = fixtureToSpan({
      ...fixture,
      attributes: {
        'gen_ai.response.finish_reasons': ['data:image/png;base64,cHJpdmF0ZQ==', 'stop'],
      },
    });
    for (const message of [
      spanToTrackMessage(input, { captureContent })!,
      normalizedSpanToTrackMessage(input, { captureContent })!,
    ]) {
      expect(message.properties.gen_ai).toMatchObject({
        finish_reasons: ['data:image/png', 'stop'],
      });
      expect(JSON.stringify(message)).not.toContain('cHJpdmF0ZQ==');
    }
  },
);

it.each(['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT'])(
  'G4/D7 one invocation span across SDK connection retry: %s',
  async (code) => {
    for (const provider of ['openai', 'anthropic'])
      for (const explicit of [false, true]) {
        const a = setup({ emitSpans: true, emitLlmCalls: true });
        const fetch = vi
          .fn()
          .mockRejectedValueOnce(Object.assign(new Error(code), { code }))
          .mockResolvedValueOnce(
            new Response(
              JSON.stringify(
                provider === 'openai'
                  ? response
                  : {
                      id: 'r',
                      type: 'message',
                      role: 'assistant',
                      model: 'm',
                      content: [],
                      stop_reason: 'end_turn',
                      usage: { input_tokens: 2, output_tokens: 1 },
                    },
              ),
              { headers: { 'content-type': 'application/json' } },
            ),
          );
        const invoke = () =>
          provider === 'openai'
            ? wrapOpenAI(
                new OpenAI({ apiKey: 'test', fetch, maxRetries: 1 }),
              ).chat.completions.create(request)
            : wrapAnthropic(
                new Anthropic({ apiKey: 'test', fetch, maxRetries: 1 }),
              ).messages.create({ ...request, max_tokens: 1 });
        if (explicit)
          await aiInteraction({ userId: 'u' }, async () => {
            await invoke();
          });
        else await invoke();
        expect(fetch).toHaveBeenCalledTimes(2);
        const event = a.one('ai_otel_span');
        expect(event.properties.status_code).toBe('ok');
        expect(a.one('ai_llm_response_received').properties.span_id).toBe(event.properties.span_id);
      }
  },
);

it.each(['bedrock', 'google'] as const)(
  'D5 %s wrapper preserves original masked exception text',
  async (provider) => {
    const a = setup({
      emitSpans: true,
      captureContent: true,
      redact: (text) => text.replace('private', '[hook]'),
    });
    const error = new Error('private a@example.com');
    const invoke = async () => {
      if (provider === 'bedrock')
        await wrapBedrock({
          send: async (_command: unknown) => {
            throw error;
          },
        }).send(new ConverseCommand({ modelId: 'm' }));
      else
        await wrapGoogleGenAI({
          models: {
            generateContent: async (_request: unknown) => {
              throw error;
            },
          },
        }).models.generateContent({ model: 'm', contents: 'hi' });
    };
    await expect(aiInteraction({ userId: 'u' }, invoke)).rejects.toBe(error);
    const event = a.one('ai_otel_span');
    expect(event.properties.status_message).toBe('[hook] [email]');
    expect(otlpSpan(event).events[0]!.attributes).toContainEqual({
      key: 'exception.message',
      value: { stringValue: '[hook] [email]' },
    });
  },
);

it.each([false, true])(
  'D6 product and span summaries strip binary finish reasons, emitSpans=%s',
  async (emitSpans) => {
    for (const captureContent of [false, true]) {
      const a = setup({ emitSpans, emitLlmCalls: true, captureContent });
      const bytes = Buffer.from('binary-private');
      await aiInteraction({ userId: 'u' }, () =>
        wrapOpenAI({
          chat: {
            completions: {
              create: async (_request: unknown) => ({
                ...response,
                choices: [{ finish_reason: bytes, message: { content: 'safe' } }],
              }),
            },
          },
        }).chat.completions.create(request),
      );
      expect(JSON.stringify(a.events)).not.toContain('binary-private');
      expect(JSON.stringify(a.events)).not.toContain(bytes.toString('base64'));
      expect(a.one('ai_llm_response_received').properties).not.toHaveProperty('finish_reason');
      if (emitSpans)
        expect(a.one('ai_otel_span').properties.gen_ai).not.toHaveProperty('finish_reasons');
    }
  },
);

it.each(['openai', 'bedrock', 'google'] as const)(
  'D1 %s provider callbacks cannot join the owning invocation',
  async (provider) => {
    const a = setup({ emitSpans: true, emitLlmCalls: true });
    const i = startInteraction({ userId: 'alice' });
    const callback = () =>
      i.recordCall({
        provider: 'openai',
        model: 'm',
        responseId: 'callback-response',
        inputTokens: 1,
        outputTokens: 1,
      });
    await i.run(async () => {
      if (provider === 'openai')
        await wrapOpenAI({
          chat: {
            completions: {
              create: async (_request: unknown) => {
                callback();
                return response;
              },
            },
          },
        }).chat.completions.create(request);
      else if (provider === 'bedrock')
        await wrapBedrock({
          send: async (_command: unknown) => {
            callback();
            return {
              output: { message: { content: [] } },
              usage: { inputTokens: 2, outputTokens: 1 },
              stopReason: 'end_turn',
            };
          },
        }).send(new ConverseCommand({ modelId: 'm' }));
      else
        await wrapGoogleGenAI({
          models: {
            generateContent: async (_request: unknown) => {
              callback();
              return {
                candidates: [{ content: { parts: [{ text: 'safe' }] }, finishReason: 'STOP' }],
                usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 1 },
              };
            },
          },
        }).models.generateContent({ model: 'm', contents: 'hi' });
    });
    i.end();
    const calls = a.named('ai_llm_response_received');
    expect(
      calls.find((e) => e.properties.response_id === 'callback-response')!.properties,
    ).not.toHaveProperty('span_id');
    expect(
      calls.filter((e) => e.properties.span_id === a.one('ai_otel_span').properties.span_id),
    ).toHaveLength(1);
  },
);

it.each([false, true])(
  'D12 implicit consumer loop close preserves the original error after cleanup, emitSpans=%s',
  async (emitSpans) => {
    setup({ emitSpans });
    // The iterator receives return() for both break and a loop-body error.
    for (const cleanup of ['resolve', 'reject', 'throw'] as const) {
      const error = new Error('consumer loop failure');
      const close = vi.fn(() => {
        if (cleanup === 'throw') throw new Error('cleanup failure');
        return cleanup === 'reject'
          ? Promise.reject(new Error('cleanup failure'))
          : Promise.resolve({ done: true, value: undefined });
      });
      const raw = {
        [Symbol.asyncIterator]: () => ({
          next: async () => ({ done: false, value: { choices: [] } }),
          return: close,
        }),
      };
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const result = aiInteraction({ userId: 'u' }, async () => {
          const stream = await wrapOpenAI({
            chat: { completions: { create: async (_request: unknown) => raw } },
          }).chat.completions.create({ ...request, stream: true });
          for await (const _ of stream) throw error;
        }).catch((err: unknown) => err);
        expect(
          await Promise.race([
            result,
            new Promise((resolve) => {
              timer = setTimeout(() => resolve('delayed'), 100);
            }),
          ]),
        ).toBe(error);
        expect(close).toHaveBeenCalledOnce();
      } finally {
        clearTimeout(timer);
      }
    }
  },
);
