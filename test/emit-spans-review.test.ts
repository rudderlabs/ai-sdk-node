import OpenAI from 'openai';
import Anthropic from '@anthropic-ai/sdk';
import { ConverseCommand, ConverseStreamCommand } from '@aws-sdk/client-bedrock-runtime';
import { expect, it, vi } from 'vitest';
import { aiContext, aiInteraction, aiTask, span, startInteraction } from '../src/index.ts';
import { wrapOpenAI } from '../src/openai/index.ts';
import { wrapAnthropic } from '../src/anthropic/index.ts';
import { wrapBedrock } from '../src/bedrock/index.ts';
import { setup } from './helpers.ts';

const request = { model: 'm', messages: [] };
const response = {
  id: 'r',
  model: 'm',
  choices: [],
  usage: { prompt_tokens: 2, completion_tokens: 1 },
};
const client = () =>
  wrapOpenAI({ chat: { completions: { create: async (_request: unknown) => response } } });

it.each(['openai', 'anthropic'] as const)(
  'keeps %s raw-response identity with its owning interaction after it ends',
  async (provider) => {
    const a = setup({ emitSpans: true });
    const fetch = async () =>
      new Response('{}', { headers: { 'content-type': 'application/json' } });
    const alice = aiContext({ anonymousId: 'alice' }, () => startInteraction({}));
    const pending = alice.run(() =>
      provider === 'openai'
        ? wrapOpenAI(new OpenAI({ apiKey: 'test', fetch, maxRetries: 0 })).chat.completions.create(
            request,
          )
        : wrapAnthropic(new Anthropic({ apiKey: 'test', fetch, maxRetries: 0 })).messages.create({
            ...request,
            max_tokens: 1,
          }),
    );
    alice.end();
    await aiContext({ userId: 'bob', anonymousId: 'bob-anon' }, () => pending.asResponse());
    const event = a.one('ai_otel_span');
    expect(event.anonymousId).toBe('alice');
    expect(event).not.toHaveProperty('userId');
    expect(event.properties.interaction_id).toBe(alice.id);
    expect(JSON.stringify(event)).not.toContain('bob');
  },
);

it('keeps manual span identity with its owner when ended under another context', () => {
  const a = setup({ emitSpans: true });
  const alice = startInteraction({ anonymousId: 'alice' });
  alice.run(() =>
    span({ name: 'alice-tool', operation: 'execute_tool' }, (handle) => {
      aiContext({ userId: 'bob' }, () => handle.end());
    }),
  );
  alice.end();
  expect(a.one('ai_otel_span').anonymousId).toBe('alice');
  expect(a.one('ai_otel_span')).not.toHaveProperty('userId');
});

it.each(['manual', 'wrapper'] as const)(
  'scopes %s parents to the same interaction and isolates anonymous trace fallbacks',
  async (outer) => {
    const a = setup({ emitSpans: true });
    const alice = startInteraction({ anonymousId: 'alice' });
    const children = async () => {
      await aiTask('unrelated', { parentInteractionId: null, flush: false }, async (task) => {
        span({ name: 'task-tool', operation: 'execute_tool' }, () => undefined);
        await client().chat.completions.create(request);
        expect(task.sdkTraceId).not.toBe(alice.sdkTraceId);
      });
      await aiInteraction({ userId: 'bob' }, async () => {
        span({ name: 'bob-tool', operation: 'execute_tool' }, () => undefined);
        await client().chat.completions.create(request);
      });
    };
    await alice.run(() =>
      outer === 'manual'
        ? span({ name: 'alice-parent', operation: 'invoke_agent' }, children)
        : wrapOpenAI({
            chat: {
              completions: {
                create: async (_request: unknown) => {
                  await children();
                  return response;
                },
              },
            },
          }).chat.completions.create(request),
    );
    alice.end();
    const events = a.named('ai_otel_span');
    const parent = events.find((event) => event.properties.interaction_id === alice.id)!;
    const nested = events.filter((event) => event !== parent);
    expect(nested).toHaveLength(4);
    for (const event of nested) {
      expect(event.properties.parent_span_id).toBeNull();
      expect(event.properties.trace_id).not.toBe(parent.properties.trace_id);
      expect(event.anonymousId).not.toBe(parent.properties.trace_id);
    }
    const task = nested.find((event) => event.properties.span_name === 'task-tool')!;
    const bob = nested.find((event) => event.properties.span_name === 'bob-tool')!;
    expect(task.anonymousId).toBe(task.properties.trace_id);
    expect(task).not.toHaveProperty('userId');
    expect(bob.userId).toBe('bob');
    expect(task.anonymousId).not.toBe(bob.anonymousId);
    for (const manual of [task, bob]) {
      const wrapper = nested.find(
        (event) =>
          event !== manual && event.properties.interaction_id === manual.properties.interaction_id,
      )!;
      expect(wrapper.properties.trace_id).toBe(manual.properties.trace_id);
    }
  },
);

it('falls back to active OTel context for a different interaction inside an SDK span', async () => {
  const { trace } = await import('@opentelemetry/api');
  const a = setup({ emitSpans: true });
  const external = { traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), traceFlags: 1 };
  const mock = vi.spyOn(trace, 'getSpanContext').mockReturnValue(undefined);
  try {
    await aiInteraction({ anonymousId: 'alice' }, () =>
      span({ name: 'alice', operation: 'invoke_agent' }, async () => {
        mock.mockReturnValue(external);
        await aiInteraction({ userId: 'bob' }, async () => {
          span({ name: 'bob', operation: 'retrieval' }, () => undefined);
          await client().chat.completions.create(request);
        });
      }),
    );
    for (const event of a.named('ai_otel_span').filter((event) => event.userId === 'bob'))
      expect(event.properties).toMatchObject({
        trace_id: external.traceId,
        parent_span_id: external.spanId,
      });
  } finally {
    mock.mockRestore();
  }
});

it.each([false, true])(
  'preserves iterator errors without cleanup, emitSpans=%s',
  async (emitSpans) => {
    const a = setup({ emitSpans, emitLlmCalls: true });
    const original = new Error('provider failure');
    for (const cleanup of ['reject', 'hang'] as const) {
      const returnIterator = vi.fn(() =>
        cleanup === 'reject'
          ? Promise.reject(new Error('cleanup failure'))
          : new Promise<IteratorResult<unknown>>(() => undefined),
      );
      const raw = {
        [Symbol.asyncIterator]: () => ({
          next: async () => {
            throw original;
          },
          return: returnIterator,
        }),
      };
      const wrapped = wrapOpenAI({
        chat: { completions: { create: async (_request: unknown) => raw } },
      });
      await aiInteraction({ userId: 'u' }, async () => {
        const stream = await wrapped.chat.completions.create({ ...request, stream: true });
        const result = stream[Symbol.asyncIterator]()
          .next()
          .catch((error: unknown) => error);
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          expect(
            await Promise.race([
              result,
              new Promise((resolve) => {
                timer = setTimeout(() => resolve('delayed'), 100);
              }),
            ]),
          ).toBe(original);
          expect(returnIterator).not.toHaveBeenCalled();
        } finally {
          clearTimeout(timer);
        }
      });
    }
    expect(a.named('ai_otel_span')).toHaveLength(emitSpans ? 2 : 0);
  },
);

it('still closes the provider iterator when the consumer throws into the stream', async () => {
  setup({ emitSpans: true });
  const returnIterator = vi.fn(async () => ({ done: true as const, value: undefined }));
  const raw = {
    [Symbol.asyncIterator]: () => ({
      next: async () => ({ done: false as const, value: { choices: [] } }),
      return: returnIterator,
    }),
  };
  const wrapped = wrapOpenAI({
    chat: { completions: { create: async (_request: unknown) => raw } },
  });
  await aiInteraction({ userId: 'u' }, async () => {
    const stream = await wrapped.chat.completions.create({ ...request, stream: true });
    const iterator = stream[Symbol.asyncIterator]() as unknown as AsyncGenerator;
    await iterator.next();
    const error = new Error('consumer failure');
    await expect(iterator.throw(error)).rejects.toBe(error);
    expect(returnIterator).toHaveBeenCalledExactlyOnceWith();
  });
});

it.each(['openai', 'anthropic'] as const)(
  'finishes %s parse-failure spans once without adding product calls',
  async (provider) => {
    for (const emitSpans of [false, true]) {
      for (const consume of ['then', 'withResponse', 'catch', 'finally'] as const) {
        const a = setup({ emitSpans, emitLlmCalls: true });
        const fetch = async () =>
          new Response('{invalid', { headers: { 'content-type': 'application/json' } });
        await aiInteraction({ userId: 'u' }, async () => {
          const pending =
            provider === 'openai'
              ? wrapOpenAI(
                  new OpenAI({ apiKey: 'test', fetch, maxRetries: 0 }),
                ).chat.completions.create(request)
              : wrapAnthropic(
                  new Anthropic({ apiKey: 'test', fetch, maxRetries: 0 }),
                ).messages.create({ ...request, max_tokens: 1 });
          const error = await (
            consume === 'withResponse'
              ? pending.withResponse()
              : consume === 'catch'
                ? pending.catch((err: unknown) => {
                    throw err;
                  })
                : consume === 'finally'
                  ? pending.finally(() => undefined)
                  : pending.then()
          ).catch((err: unknown) => err);
          expect(error).toBeInstanceOf(SyntaxError);
          expect(await pending.catch((err: unknown) => err)).toBe(error);
          expect(a.named('ai_otel_span')).toHaveLength(emitSpans ? 1 : 0);
          if (emitSpans) expect(a.one('ai_otel_span').properties.status_code).toBe('error');
        });
        expect(a.named('ai_llm_response_received')).toHaveLength(0);
        expect(a.response().llm_call_count).toBe(0);
      }
    }
  },
);

it.each([false, true])(
  'activates Bedrock wrapper spans during send, stream=%s',
  async (streaming) => {
    const a = setup({ emitSpans: true });
    const wrapped = wrapBedrock({
      send: async (_command: unknown) => {
        span({ name: 'middleware-sync', operation: 'execute_tool' }, () => undefined);
        await Promise.resolve();
        span({ name: 'middleware-async', operation: 'execute_tool' }, () => undefined);
        return streaming
          ? {
              stream: (async function* () {
                span({ name: 'stream-tool', operation: 'execute_tool' }, () => undefined);
                yield { messageStop: { stopReason: 'end_turn' } };
              })(),
            }
          : { output: { message: { content: [] } }, stopReason: 'end_turn' };
      },
    });
    await aiInteraction({ userId: 'u' }, async () => {
      const result = await wrapped.send(
        streaming
          ? new ConverseStreamCommand({ modelId: 'm' })
          : new ConverseCommand({ modelId: 'm' }),
      );
      if (result.stream)
        for await (const _ of result.stream) {
          span({ name: 'consumer', operation: 'retrieval' }, () => undefined);
        }
      span({ name: 'outside', operation: 'retrieval' }, () => undefined);
    });
    const events = a.named('ai_otel_span');
    const wrapper = events.find((event) => event.properties.span_name === 'chat m')!;
    for (const event of events.filter(
      (event) =>
        String(event.properties.span_name).includes('middleware') ||
        event.properties.span_name === 'stream-tool',
    ))
      expect(event.properties).toMatchObject({
        parent_span_id: wrapper.properties.span_id,
        trace_id: wrapper.properties.trace_id,
      });
    for (const event of events.filter((event) =>
      ['consumer', 'outside'].includes(String(event.properties.span_name)),
    ))
      expect(event.properties.parent_span_id).toBeNull();
  },
);
