import OpenAI from 'openai';
import Anthropic from '@anthropic-ai/sdk';
import { ConverseCommand } from '@aws-sdk/client-bedrock-runtime';
import { expect, it, vi } from 'vitest';
import { aiContext, aiInteraction, currentInteraction, flush, span } from '../src/index.ts';
import { wrapOpenAI } from '../src/openai/index.ts';
import { wrapAnthropic } from '../src/anthropic/index.ts';
import { wrapBedrock } from '../src/bedrock/index.ts';
import { wrapGoogleGenAI } from '../src/google-genai/index.ts';
import { normalizedSpanToTrackMessage } from '../src/tracing/normalized.ts';
import { fixtureToSpan } from './tracing/helpers.ts';
import { setup } from './helpers.ts';
import { buildInterceptor, BaseStreamObserver } from '../src/internal/intercept.ts';

const request = { model: 'm', messages: [] };

it.each(['manual', 'google', 'bedrock'] as const)(
  'N6/P6/D9 contains throwing context getters before %s work',
  async (provider) => {
    const onError = vi.fn();
    setup({ emitSpans: true, onError });
    const work = vi.fn(async (_p?: unknown) => ({
      usageMetadata: { promptTokenCount: 1 },
      usage: {},
    }));
    const context = {
      get traits(): never {
        throw new Error('traits failed');
      },
    };
    await aiContext({ userId: 'u', context }, async () => {
      if (provider === 'manual') await span({ name: 'work', operation: 'retrieval' }, work);
      else if (provider === 'google')
        await wrapGoogleGenAI({ models: { generateContent: work } }).models.generateContent({});
      else await wrapBedrock({ send: work }).send(new ConverseCommand({ modelId: 'm' }));
    });
    expect(work).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalled();
  },
);

it('D9 contains manual attribute setup and update failures without replacing callback results', () => {
  const onError = vi.fn();
  setup({ emitSpans: true, onError });
  const attributes = {
    get broken(): never {
      throw new Error('attribute failed');
    },
  };
  const work = vi.fn(() => 42);
  expect(span({ name: 'work', operation: 'retrieval', attributes }, work)).toBe(42);
  expect(work).toHaveBeenCalledTimes(1);
  expect(
    span({ name: 'update', operation: 'retrieval' }, (handle) => {
      handle.setAttributes(attributes);
      return 43;
    }),
  ).toBe(43);
  expect(onError).toHaveBeenCalled();
});

it('P6/D9 safely copies frozen Map context without cloning caller objects', () => {
  const a = setup({ emitSpans: true });
  const traits = Object.freeze(new Map([['plan', 'pro']]));
  aiContext({ userId: 'u', context: { traits } }, () =>
    span({ name: 'map', operation: 'retrieval' }, () => undefined),
  );
  expect(a.one('ai_otel_span').context.traits).toEqual({ plan: 'pro' });
  expect(traits.get('plan')).toBe('pro');
});

it('N7/D10 fallback callbacks cannot claim the invocation span', async () => {
  const a = setup({ emitSpans: true, emitLlmCalls: true });
  const raw = (async function* () {
    yield { choices: [] };
  })();
  const refused = Object.assign(new Error('unsupported extra'), { status: 400 });
  let calls = 0;
  const original = vi.fn(() => {
    calls++;
    if (calls === 2)
      currentInteraction()!.recordCall({ provider: 'openai', model: 'auxiliary', inputTokens: 1 });
    const responsePromise = calls === 1 ? Promise.reject(refused) : Promise.resolve(raw);
    const api = (transform: (value: unknown) => unknown): unknown => ({
      responsePromise,
      _thenUnwrap: (next: (value: unknown) => unknown) => api((value) => next(transform(value))),
      then: (ok?: (value: unknown) => unknown, ko?: (error: unknown) => unknown) =>
        responsePromise.then(transform).then(ok, ko),
    });
    return api((value) => value);
  });
  const create = buildInterceptor({
    provider: 'openai',
    integration: 'openai',
    analytics: undefined,
    prepareStream: (params) => ({
      params,
      state: undefined,
      fallback: { params, state: undefined, accepted: () => undefined, names: ['extra'] },
    }),
    onResponse: () => undefined,
    makeObserver: (interaction, ephemeral, model) => {
      const observer = new BaseStreamObserver('openai', 'openai', interaction, ephemeral, model);
      observer.responseId = 'primary';
      return observer;
    },
  })(original);
  await aiInteraction({ userId: 'u' }, async () => {
    const stream = (await create({ ...request, stream: true })) as AsyncIterable<unknown>;
    for await (const _ of stream);
  });
  expect(original).toHaveBeenCalledTimes(2);
  const reports = a.named('ai_llm_response_received');
  expect(reports.find((e) => e.properties.model === 'auxiliary')!.properties).not.toHaveProperty(
    'span_id',
  );
  expect(reports.find((e) => e.properties.response_id === 'primary')!.properties.span_id).toBe(
    a.one('ai_otel_span').properties.span_id,
  );
});

it.each(['openai', 'anthropic'] as const)(
  'N8/D11 finishes %s JSON-null extraction failures once with unchanged product events',
  async (provider) => {
    for (const emitSpans of [false, true]) {
      const a = setup({ emitSpans, emitLlmCalls: true });
      const fetch = async () =>
        new Response('null', { headers: { 'content-type': 'application/json' } });
      await aiInteraction({ userId: 'u' }, async () => {
        const pending =
          provider === 'openai'
            ? wrapOpenAI(
                new OpenAI({ apiKey: 'test', fetch, maxRetries: 0 }),
              ).chat.completions.create(request)
            : wrapAnthropic(
                new Anthropic({ apiKey: 'test', fetch, maxRetries: 0 }),
              ).messages.create({ ...request, max_tokens: 1 });
        expect(await pending).toBeNull();
        expect(await pending).toBeNull();
      });
      expect(a.named('ai_llm_response_received')).toHaveLength(0);
      expect(a.response().llm_call_count).toBe(0);
      expect(a.named('ai_otel_span')).toHaveLength(emitSpans ? 1 : 0);
      if (emitSpans) expect(a.one('ai_otel_span').properties.status_code).toBe('error');
    }
  },
);

it.each([false, true])(
  'N9/D12 normal break awaits cleanup and surfaces its error, emitSpans=%s',
  async (emitSpans) => {
    setup({ emitSpans });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const error = new Error('cleanup failed');
    const close = vi.fn(async (): Promise<IteratorResult<unknown>> => {
      await gate;
      throw error;
    });
    const raw = {
      [Symbol.asyncIterator]: () => ({
        next: async () => ({ done: false, value: { choices: [] } }),
        return: close,
      }),
    };
    let settled = false;
    const result = aiInteraction({ userId: 'u' }, async () => {
      const stream = await wrapOpenAI({
        chat: { completions: { create: async (_p: unknown) => raw } },
      }).chat.completions.create({ ...request, stream: true });
      for await (const _ of stream) break;
    })
      .catch((err: unknown) => err)
      .finally(() => {
        settled = true;
      });
    await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(settled).toBe(false);
    release();
    expect(await result).toBe(error);
  },
);

it('G5/D13 Google failures without retry options settle spans before flush', async () => {
  const a = setup({ emitSpans: true });
  const error = Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' });
  await expect(
    wrapGoogleGenAI({
      models: {
        generateContent: async (_p: unknown) => {
          throw error;
        },
      },
    }).models.generateContent({}),
  ).rejects.toBe(error);
  expect(a.one('ai_otel_span').properties.status_code).toBe('error');
  await flush();
});

it('G6/D13 cancelling an unread stream finishes its span before flush', async () => {
  const a = setup({ emitSpans: true });
  const controller = new AbortController();
  const next = vi.fn(async () => ({ done: false, value: { choices: [] } }));
  const raw = { controller, [Symbol.asyncIterator]: () => ({ next }) };
  await wrapOpenAI({
    chat: { completions: { create: async (_p: unknown) => raw } },
  }).chat.completions.create({ ...request, stream: true });
  controller.abort();
  expect(a.one('ai_otel_span').properties.status_code).toBe('error');
  expect(next).not.toHaveBeenCalled();
  await flush();
});

it('P9/D15 budgets track context and identity in the whole span event', () => {
  const fixture = {
    traceId: 'a'.repeat(32),
    spanId: 'b'.repeat(16),
    name: 'chat m',
    kind: 'client' as const,
    startTimeUnixNano: '1760000000000000000',
    endTimeUnixNano: '1760000000001000000',
    attributes: { 'app.large': 'x'.repeat(40_000) },
  };
  const message = normalizedSpanToTrackMessage(fixtureToSpan(fixture), {
    captureContent: true,
    identity: { userId: 'u'.repeat(1000) },
    messageContext: { traits: { plan: 'p'.repeat(8000) } },
  });
  expect(message).toBeDefined();
  expect(message!.properties.truncated).toBe(true);
  expect(Buffer.byteLength(JSON.stringify(message))).toBeLessThanOrEqual(32_000);
  expect(
    normalizedSpanToTrackMessage(fixtureToSpan(fixture), {
      messageContext: { traits: { plan: 'p'.repeat(32_000) } },
    }),
  ).toBeUndefined();
});

it.each(['openai', 'anthropic'] as const)(
  'P8/D14 double-wrapped %s response helpers emit one span inside and outside interactions',
  async (provider) => {
    for (const interaction of [false, true]) {
      for (const consume of ['asResponse', 'withResponse', 'streamWithResponse'] as const) {
        const a = setup({ emitSpans: true });
        const fetch = async () =>
          new Response(
            consume === 'streamWithResponse'
              ? provider === 'openai'
                ? 'data: [DONE]\n\n'
                : 'event: message_stop\ndata: {"type":"message_stop"}\n\n'
              : JSON.stringify({
                  id: 'r',
                  model: 'm',
                  choices: [],
                  content: [],
                  usage: {
                    prompt_tokens: 2,
                    completion_tokens: 1,
                    input_tokens: 2,
                    output_tokens: 1,
                  },
                }),
            {
              headers: {
                'content-type':
                  consume === 'streamWithResponse' ? 'text/event-stream' : 'application/json',
              },
            },
          );
        const invoke = async () => {
          const pending =
            provider === 'openai'
              ? wrapOpenAI(
                  wrapOpenAI(new OpenAI({ apiKey: 'test', fetch, maxRetries: 0 })),
                ).chat.completions.create({ ...request, stream: consume === 'streamWithResponse' })
              : wrapAnthropic(
                  wrapAnthropic(new Anthropic({ apiKey: 'test', fetch, maxRetries: 0 })),
                ).messages.create({
                  ...request,
                  max_tokens: 1,
                  stream: consume === 'streamWithResponse',
                });
          if (consume === 'asResponse') {
            const raw = await pending.asResponse();
            expect(await pending.asResponse()).toBe(raw);
            expect((await raw.json()).id).toBe('r');
          } else {
            const { data } = await pending.withResponse();
            if (consume === 'streamWithResponse')
              for await (const _ of data as AsyncIterable<unknown>);
            else expect(await pending).toBe(data);
          }
        };
        if (interaction) await aiInteraction({ userId: 'u' }, invoke);
        else await invoke();
        const event = a.one('ai_otel_span');
        expect(event.properties.parent_span_id).toBeNull();
        if (consume === 'asResponse') {
          expect(event.properties.gen_ai).not.toHaveProperty('input_tokens');
          expect(event.properties.gen_ai).not.toHaveProperty('output_tokens');
          expect(a.named('ai_llm_response_received')).toHaveLength(0);
        }
      }
    }
  },
);

it.each(['google', 'bedrock', 'openai'] as const)(
  'G6/D13 %s request cancellation finishes an unread span without reading or closing upstream',
  async (provider) => {
    const a = setup({ emitSpans: true });
    const controller = new AbortController();
    const next = vi.fn(async () => ({ done: false, value: {} }));
    const close = vi.fn();
    const raw = { [Symbol.asyncIterator]: () => ({ next, return: close }) };
    if (provider === 'google')
      await wrapGoogleGenAI({
        models: { generateContentStream: async (_p: unknown) => raw },
      }).models.generateContentStream({ config: { abortSignal: controller.signal } });
    else if (provider === 'bedrock') {
      const { ConverseStreamCommand } = await import('@aws-sdk/client-bedrock-runtime');
      await wrapBedrock({ send: async (_c: unknown, _o: unknown) => ({ stream: raw }) }).send(
        new ConverseStreamCommand({ modelId: 'm' }),
        { abortSignal: controller.signal },
      );
    } else
      await wrapOpenAI({
        chat: { completions: { create: async (_p: unknown, _o: unknown) => raw } },
      }).chat.completions.create({ ...request, stream: true }, { signal: controller.signal });
    controller.abort();
    expect(a.one('ai_otel_span').properties.status_code).toBe('error');
    expect(next).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
    await flush();
  },
);

it.each([undefined, 'alice'])(
  'P10/D16 standalone manual spans capture start identity with product fallback: %s',
  (userId) => {
    const a = setup({ emitSpans: true });
    aiContext({ userId }, () =>
      span({ name: 'identity', operation: 'retrieval' }, (handle) => {
        aiContext({ userId: 'bob' }, () => handle.end());
      }),
    );
    const event = a.one('ai_otel_span');
    if (userId) expect(event.userId).toBe(userId);
    else {
      expect(event.anonymousId).toBe('ai_system');
      expect(event).not.toHaveProperty('userId');
    }
  },
);

it.each(['google', 'bedrock'] as const)(
  'D9/D11 %s response extraction failures drop tracking without affecting the provider result',
  async (provider) => {
    const onError = vi.fn();
    const a = setup({ emitSpans: true, onError });
    const result =
      provider === 'google'
        ? null
        : {
            get usage(): never {
              throw new Error('usage failed');
            },
          };
    await aiInteraction({ userId: 'u' }, async () => {
      const actual =
        provider === 'google'
          ? await wrapGoogleGenAI({
              models: { generateContent: async (_p: unknown) => result },
            }).models.generateContent({})
          : await wrapBedrock({ send: async (_c: unknown) => result }).send(
              new ConverseCommand({ modelId: 'm' }),
            );
      expect(actual).toBe(result);
      expect(a.one('ai_otel_span').properties.status_code).toBe('error');
    });
    expect(onError).toHaveBeenCalled();
    expect(a.response().llm_call_count).toBe(0);
  },
);

it('P7/D10 credits callbacks in the same interaction never see or claim the primary span', async () => {
  const { currentCallDetails } = await import('../src/core/interaction.ts');
  const seen: unknown[] = [];
  let auxiliary = false;
  const a = setup({
    emitSpans: true,
    emitLlmCalls: true,
    credits: () => {
      seen.push(currentCallDetails()?.wrapperSpan);
      if (!auxiliary) {
        auxiliary = true;
        currentInteraction()!.recordCall({
          provider: 'openai',
          model: 'auxiliary',
          responseId: 'aux',
          inputTokens: 1,
        });
      }
      return 1;
    },
  });
  await aiInteraction({ userId: 'u' }, async () => {
    await wrapOpenAI({
      chat: {
        completions: {
          create: async (_p: unknown) => ({
            id: 'primary',
            model: 'm',
            choices: [],
            usage: { prompt_tokens: 2, completion_tokens: 1 },
          }),
        },
      },
    }).chat.completions.create(request);
  });
  expect(seen).toEqual([undefined, undefined]);
  const reports = a.named('ai_llm_response_received');
  expect(reports.find((e) => e.properties.response_id === 'aux')!.properties).not.toHaveProperty(
    'span_id',
  );
  expect(reports.find((e) => e.properties.response_id === 'primary')!.properties.span_id).toBe(
    a.one('ai_otel_span').properties.span_id,
  );
});
