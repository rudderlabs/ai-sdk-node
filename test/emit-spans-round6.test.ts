import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import type * as Protobuf from 'protobufjs';
import { ConverseCommand, ConverseStreamCommand } from '@aws-sdk/client-bedrock-runtime';
import { expect, it, vi } from 'vitest';
import {
  aiContext,
  aiInteraction,
  currentInteraction,
  flush,
  shutdown,
  span,
} from '../src/index.ts';
import { wrapOpenAI } from '../src/openai/index.ts';
import { wrapBedrock } from '../src/bedrock/index.ts';
import { wrapGoogleGenAI } from '../src/google-genai/index.ts';
import type * as GoogleWrapper from '../src/google-genai/index.ts';
import { BaseStreamObserver, buildInterceptor } from '../src/internal/intercept.ts';
import { plain, stripBinary } from '../src/core/normalize.ts';
import { toKeyValues } from '../src/tracing/otlp.ts';
import { checkedClient, setup } from './helpers.ts';

const request = { model: 'm', messages: [] };
const response = { model: 'm', choices: [], usage: { prompt_tokens: 1, completion_tokens: 2 } };
const rawStream = () =>
  (async function* () {
    yield response;
  })();

it.each(['manual', 'wrapper'] as const)(
  'N10/D17 late %s spans capture Bob after Alice ends',
  async (kind) => {
    const alice = setup({ emitSpans: true });
    const bob = checkedClient();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let late!: Promise<void>;
    let aliceTrace!: string;
    await aiInteraction({ userId: 'alice', analytics: alice }, () => {
      span({ name: 'alice', operation: 'retrieval' }, (handle) => {
        aliceTrace = handle.traceId;
      });
      late = gate.then(() =>
        aiContext(
          { userId: 'bob', analytics: bob, context: { traits: { plan: 'bob' } } },
          async () => {
            if (kind === 'manual') span({ name: 'bob', operation: 'retrieval' }, () => undefined);
            else
              await wrapOpenAI({
                chat: { completions: { create: async (_p: unknown) => response } },
              }).chat.completions.create(request);
          },
        ),
      );
    });
    release();
    await late;
    expect(alice.named('ai_otel_span')).toHaveLength(1);
    const event = bob.one('ai_otel_span');
    expect(event.userId).toBe('bob');
    expect(event.context.traits).toEqual({ plan: 'bob' });
    expect(event.properties.trace_id).not.toBe(aliceTrace);
    expect(event.properties.parent_span_id).toBeNull();
    if (kind === 'manual') expect(event.properties).not.toHaveProperty('interaction_id');
  },
);

it.each(['flush', 'shutdown'] as const)(
  'N11/D18 %s finishes late unread streams exactly once',
  async (method) => {
    const a = setup({ emitSpans: true });
    let release!: (value: AsyncGenerator) => void;
    const delayed = new Promise<AsyncGenerator>((resolve) => {
      release = resolve;
    });
    let pending!: Promise<unknown>;
    await aiInteraction({ userId: 'u' }, () => {
      pending = wrapOpenAI({
        chat: { completions: { create: (_p: unknown) => delayed } },
      }).chat.completions.create({ ...request, stream: true });
    });
    release(rawStream());
    const stream = (await pending) as AsyncIterable<unknown>;
    expect(await (method === 'flush' ? flush() : shutdown())).toBe(true);
    expect(a.one('ai_otel_span').properties.status_code).toBe('error');
    for await (const _ of stream);
    await flush();
    expect(a.named('ai_otel_span')).toHaveLength(1);
    expect(a.response().llm_call_count).toBe(0);
  },
);

it('D18 flush finishes a standalone unread wrapper span', async () => {
  const a = setup({ emitSpans: true });
  await wrapGoogleGenAI({
    models: { generateContentStream: async (_p: unknown) => rawStream() },
  }).models.generateContentStream({});
  expect(await flush()).toBe(true);
  expect(a.one('ai_otel_span').properties.status_code).toBe('error');
  await flush();
  expect(a.named('ai_otel_span')).toHaveLength(1);
});

it('G8/D18 Bedrock cancellation finishes while the decoder is blocked', async () => {
  const a = setup({ emitSpans: true });
  const controller = new AbortController();
  let release!: (value: IteratorResult<unknown>) => void;
  const next = vi.fn(
    () =>
      new Promise<IteratorResult<unknown>>((resolve) => {
        release = resolve;
      }),
  );
  const close = vi.fn();
  const raw = { [Symbol.asyncIterator]: () => ({ next, return: close }) };
  const output = await wrapBedrock({
    send: async (_c: unknown, _o: unknown) => ({ stream: raw }),
  }).send(new ConverseStreamCommand({ modelId: 'm' }), { abortSignal: controller.signal });
  const reading = output.stream[Symbol.asyncIterator]().next();
  expect(next).toHaveBeenCalledOnce();
  controller.abort();
  expect(a.one('ai_otel_span').properties.status_code).toBe('error');
  expect(close).not.toHaveBeenCalled();
  release({ done: true, value: undefined });
  await reading;
  await flush();
  expect(a.named('ai_otel_span')).toHaveLength(1);
});

it('P13/D19 observer construction failure preserves the stream and finishes with error', async () => {
  const a = setup({ emitSpans: true, emitLlmCalls: true });
  const raw = rawStream();
  const error = new Error('observer setup failed');
  const create = buildInterceptor({
    provider: 'openai',
    integration: 'openai',
    analytics: undefined,
    makeObserver: () => {
      throw error;
    },
    onResponse: () => undefined,
  })(() => Promise.resolve(raw));
  await aiInteraction({ userId: 'u' }, async () => {
    expect(await create({ ...request, stream: true })).toBe(raw);
    expect(a.one('ai_otel_span').properties.status_code).toBe('error');
  });
  await flush();
  expect(a.named('ai_otel_span')).toHaveLength(1);
  expect(a.named('ai_llm_response_received')).toHaveLength(0);
});

it.each(['malformed content', 'missing stream', 'frozen stream'] as const)(
  'P14/D19 Bedrock %s finishes once without changing the result',
  async (kind) => {
    const a = setup({ emitSpans: true });
    const output =
      kind === 'malformed content'
        ? { output: { message: { content: [null] } } }
        : kind === 'missing stream'
          ? {}
          : Object.freeze({ stream: rawStream() });
    await aiInteraction({ userId: 'u' }, async () => {
      const result = await wrapBedrock({ send: async (_c: unknown) => output }).send(
        new (kind === 'malformed content' ? ConverseCommand : ConverseStreamCommand)({
          modelId: 'm',
        }),
      );
      expect(result).toBe(output);
      const event = a.one('ai_otel_span');
      expect(event.properties.status_code).toBe(kind === 'missing stream' ? 'ok' : 'error');
      expect(event.properties.gen_ai).not.toHaveProperty('input_tokens');
    });
    await flush();
    expect(a.named('ai_otel_span')).toHaveLength(1);
  },
);

it.each([false, true])(
  'P12/D20 OTLP number types and int64 protobuf round trip, emitSpans=%s',
  (emitSpans) => {
    setup({ emitSpans });
    const values = Object.fromEntries(
      toKeyValues({
        integer: 42,
        imprecise: 1_000_000_000_000_000_100,
        numberLow: Number(-(2n ** 63n)),
        fraction: 1.5,
        large: 1e20,
        low: -(2n ** 63n),
        high: 2n ** 63n - 1n,
        overflow: 2n ** 63n,
        underflow: -(2n ** 63n) - 1n,
        roundedHigh: Number(2n ** 63n),
      }).map(({ key, value }) => [key, value]),
    );
    expect(values).toEqual({
      integer: { intValue: '42' },
      imprecise: { intValue: '1000000000000000100' },
      numberLow: { intValue: '-9223372036854775808' },
      fraction: { doubleValue: 1.5 },
      large: { doubleValue: 1e20 },
      low: { intValue: '-9223372036854775808' },
      high: { intValue: '9223372036854775807' },
      overflow: { doubleValue: Number(2n ** 63n) },
      underflow: { doubleValue: Number(-(2n ** 63n) - 1n) },
      roundedHigh: { doubleValue: Number(2n ** 63n) },
    });
    // The installed protobuf parser checks the official AnyValue field types through binary and JSON.
    const protobuf = createRequire(import.meta.url)('protobufjs') as typeof Protobuf;
    const AnyValue = protobuf
      .parse(
        'syntax = "proto3"; message AnyValue { oneof value { string string_value = 1; bool bool_value = 2; int64 int_value = 3; double double_value = 4; } }',
      )
      .root.lookupType('AnyValue');
    for (const value of Object.values(values)) {
      const json = JSON.parse(JSON.stringify(value)) as object;
      const decoded = AnyValue.decode(AnyValue.encode(AnyValue.fromObject(json)).finish());
      expect(AnyValue.toObject(decoded, { longs: String })).toEqual(json);
    }
  },
);

it.each(['plain', 'stripBinary'] as const)(
  'G10/D22 %s bounds a 100-node attribute chain at 64 objects',
  (walker) => {
    class Node {
      constructor(readonly child?: Node) {}
    }
    let chain = new Node();
    for (let i = 1; i < 100; i++) chain = new Node(chain);
    let result = (walker === 'plain' ? plain(chain) : stripBinary(chain)) as
      { child?: unknown } | undefined;
    let count = 0;
    while (result) {
      count++;
      result = result.child as typeof result;
    }
    expect(count).toBe(64);
  },
);

it.each([false, true])(
  'P11/D23 double-wrapped Google chats recognize indirection, interaction=%s',
  async (interaction) => {
    for (const streaming of [false, true])
      for (const asyncProvider of [false, true])
        for (const indirect of [false, true]) {
          const a = setup({ emitSpans: true });
          const result = streaming
            ? rawStream()
            : { usageMetadata: { promptTokenCount: 1 }, candidates: [] };
          const original = vi.fn((_p: unknown) =>
            asyncProvider ? Promise.resolve(result) : result,
          );
          const inner = wrapGoogleGenAI({
            chats: {
              create: (_p: unknown) => ({ sendMessage: original, sendMessageStream: original }),
            },
          });
          const chat = inner.chats.create({ model: 'm' });
          const method = streaming ? chat.sendMessageStream : chat.sendMessage;
          const bridge = Object.assign((...args: unknown[]) => method(...(args as [unknown])), {
            __wrapped__: method,
          });
          const outer = wrapGoogleGenAI({
            chats: {
              create: (_p: unknown) => ({
                sendMessage: indirect ? bridge : method,
                sendMessageStream: indirect ? bridge : method,
              }),
            },
          });
          const invoke = async () => {
            const tracked = outer.chats.create({ model: 'm' });
            const actual = await (streaming
              ? tracked.sendMessageStream({})
              : tracked.sendMessage({}));
            if (streaming) for await (const _ of actual as AsyncIterable<unknown>);
            else expect(actual).toBe(result);
          };
          if (interaction) await aiInteraction({ userId: 'u' }, invoke);
          else await invoke();
          expect(original).toHaveBeenCalledOnce();
          expect(a.one('ai_otel_span').properties.parent_span_id).toBeNull();
        }
  },
);

it('P15/D24 docs limit the budget to the SDK-built event and describe pending cleanup', () => {
  const docs = readFileSync(new URL('../docs/tracing.md', import.meta.url), 'utf8');
  expect(docs).toContain('event the SDK builds');
  expect(docs).toContain('analytics client may add');
  expect(docs).toContain('still-pending wrapper span');
  expect(docs).toContain('after its interaction ended');
});

it.each(['HTTP 204', 'unmapped'] as const)(
  'G9/D21 spans-off %s ephemeral completion emits no product events, as on main',
  async (kind) => {
    const a = setup({ emitSpans: false, emitLlmCalls: true });
    if (kind === 'unmapped') {
      const result = {};
      const create = buildInterceptor({
        provider: 'openai',
        integration: 'openai',
        analytics: undefined,
        makeObserver: () =>
          new BaseStreamObserver('openai', 'openai', currentInteraction()!, false, 'm'),
        onResponse: () => false,
      })(() => Promise.resolve(result));
      expect(await create(request)).toBe(result);
    } else {
      const { default: OpenAI } = await import('openai');
      expect(
        await wrapOpenAI(
          new OpenAI({
            apiKey: 'test',
            maxRetries: 0,
            fetch: async () => new Response(null, { status: 204 }),
          }),
        ).chat.completions.create(request),
      ).toBeNull();
    }
    await flush();
    expect(JSON.stringify(a.events)).toBe('[]');
  },
);

it.each(['observer attributes', 'absent observer', 'request signal'] as const)(
  'D19 %s setup failure preserves provider results and completes the span',
  async (kind) => {
    const a = setup({ emitSpans: true });
    const raw = rawStream();
    const error = new Error('setup failed');
    const options = {
      get signal(): never {
        throw error;
      },
    };
    const create = buildInterceptor({
      provider: 'openai',
      integration: 'openai',
      analytics: undefined,
      makeObserver: (interaction, ephemeral, model) => {
        if (kind === 'absent observer') return undefined as unknown as BaseStreamObserver;
        const observer = new BaseStreamObserver('openai', 'openai', interaction, ephemeral, model);
        if (kind === 'observer attributes')
          Object.defineProperty(observer, 'details', {
            set() {
              throw error;
            },
          });
        return observer;
      },
      onResponse: () => undefined,
    })(() => Promise.resolve(raw));
    await aiInteraction({ userId: 'u' }, async () => {
      expect(
        await create({ ...request, stream: true }, kind === 'request signal' ? options : {}),
      ).toBe(raw);
      expect(a.one('ai_otel_span').properties.status_code).toBe(
        kind === 'absent observer' ? 'ok' : 'error',
      );
    });
    await flush();
    expect(a.named('ai_otel_span')).toHaveLength(1);
  },
);

it('D19 Google observer setup failure preserves its stream and finishes with error', async () => {
  const a = setup({ emitSpans: true });
  const raw = rawStream();
  const config = {
    get abortSignal(): never {
      throw new Error('signal failed');
    },
  };
  await aiInteraction({ userId: 'u' }, async () => {
    expect(
      await wrapGoogleGenAI({
        models: { generateContentStream: async (_p: unknown) => raw },
      }).models.generateContentStream({ config }),
    ).toBe(raw);
    expect(a.one('ai_otel_span').properties.status_code).toBe('error');
  });
  await flush();
  expect(a.named('ai_otel_span')).toHaveLength(1);
});

it.each(['throws', 'absent'] as const)(
  'D21 spans-off observer that %s keeps main response extraction',
  async (kind) => {
    const a = setup({ emitSpans: false });
    const raw = rawStream();
    const create = buildInterceptor({
      provider: 'openai',
      integration: 'openai',
      analytics: undefined,
      makeObserver: () => {
        if (kind === 'throws') throw new Error('observer failed');
        return undefined as unknown as BaseStreamObserver;
      },
      onResponse: (interaction) =>
        interaction.recordCall({ provider: 'openai', model: 'm', inputTokens: 1 }),
    })(() => Promise.resolve(raw));
    expect(await create({ ...request, stream: true })).toBe(raw);
    expect(a.response().llm_call_count).toBe(1);
    expect(a.named('ai_otel_span')).toHaveLength(0);
  },
);

it('D18 ESM flush drains unread spans opened by the CommonJS SDK copy', async () => {
  const a = setup({ emitSpans: true });
  const cjs = createRequire(import.meta.url)('../dist/google-genai.cjs') as typeof GoogleWrapper;
  await cjs
    .wrapGoogleGenAI({ models: { generateContentStream: async (_p: unknown) => rawStream() } })
    .models.generateContentStream({});
  expect(await flush()).toBe(true);
  expect(a.one('ai_otel_span').properties.status_code).toBe('error');
  await flush();
  expect(a.named('ai_otel_span')).toHaveLength(1);
});
