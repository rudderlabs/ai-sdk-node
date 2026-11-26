import { cpSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ConverseCommand } from '@aws-sdk/client-bedrock-runtime';
import { wrapBedrock } from '../src/bedrock/index.ts';
import { wrapGoogleGenAI } from '../src/google-genai/index.ts';
import { execFileSync } from 'node:child_process';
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
import { checkedClient, setup } from './helpers.ts';

const request = { model: 'm', messages: [] };
const response = { model: 'm', choices: [], usage: { prompt_tokens: 1, completion_tokens: 2 } };

it.each([false, true])(
  'N13/D25 missing finish reason preserves main when spans=%s',
  async (emitSpans) => {
    const a = setup({ emitSpans });
    await aiInteraction({ userId: 'u' }, async () => {
      const stream = await wrapOpenAI({
        chat: {
          completions: {
            create: async (_p: unknown) =>
              (async function* () {
                yield response;
              })(),
          },
        },
      }).chat.completions.create({ ...request, stream: true });
      for await (const _ of stream);
    });
    expect(a.response().response_status).toBe(emitSpans ? 'error' : 'success');
  },
);

it.each([false, true])(
  'N15/D32 contains throwing call content getters with spans=%s',
  async (emitSpans) => {
    const onError = vi.fn();
    setup({ emitSpans, captureContent: true, emitLlmCalls: true, onError });
    await aiInteraction({ userId: 'u' }, (interaction) => {
      expect(() =>
        interaction.recordCall({
          get inputMessages(): never {
            throw new Error('content');
          },
        }),
      ).not.toThrow();
    });
    expect(onError).toHaveBeenCalled();
  },
);

it('N14/D30 reader cancellation aborts and finishes while next is blocked', async () => {
  const a = setup({ emitSpans: true });
  const controller = new AbortController();
  let release!: (value: IteratorResult<unknown>) => void;
  const next = vi.fn(
    () =>
      new Promise<IteratorResult<unknown>>((resolve) => {
        release = resolve;
      }),
  );
  const raw = {
    controller,
    toReadableStream: () => new ReadableStream<Uint8Array>(),
    [Symbol.asyncIterator]: () => ({
      next,
      return: async () => ({ done: true, value: undefined }),
    }),
  };
  const stream = await wrapOpenAI({
    chat: { completions: { create: async (_p: unknown) => raw } },
  }).chat.completions.create({ ...request, stream: true });
  const reader = stream.toReadableStream().getReader();
  const reading = reader.read();
  await vi.waitFor(() => expect(next).toHaveBeenCalledOnce());
  const cancelling = reader.cancel();
  try {
    expect(controller.signal.aborted).toBe(true);
    expect(a.one('ai_otel_span').properties.status_code).toBe('error');
  } finally {
    release({ done: true, value: undefined });
    await reading;
    await cancelling;
  }
  await flush();
  expect(a.named('ai_otel_span')).toHaveLength(1);
});

it.each(['abort', 'abort error', 'close', 'interaction end', 'flush'] as const)(
  'G13/D29 terminal wins over %s',
  async (ending) => {
    const a = setup({ emitSpans: true });
    const controller = new AbortController();
    await aiInteraction({ userId: 'u' }, async (interaction) => {
      const raw = Object.assign(
        (async function* () {
          yield { ...response, choices: [{ finish_reason: 'stop', delta: {} }] };
          if (ending === 'abort error')
            throw Object.assign(new Error('aborted'), { name: 'AbortError' });
          yield { choices: [] };
        })(),
        { controller },
      );
      const stream = await wrapOpenAI({
        chat: { completions: { create: async (_p: unknown) => raw } },
      }).chat.completions.create({ ...request, stream: true });
      const iterator = stream[Symbol.asyncIterator]();
      await iterator.next();
      if (ending === 'abort error')
        await expect(iterator.next()).rejects.toMatchObject({ name: 'AbortError' });
      else if (ending === 'abort') controller.abort();
      else if (ending === 'interaction end') interaction.end();
      else if (ending === 'flush') await flush();
      await iterator.return?.();
      const event = a.one('ai_otel_span');
      expect(event.properties.status_code).toBe('ok');
      expect(event.properties.gen_ai).toMatchObject({ input_tokens: 1, output_tokens: 2 });
    });
  },
);

it.each(['callback', 'in flight'] as const)(
  'P17/D27 honours owner ending %s until invocation settles',
  async (ending) => {
    const a = setup({
      emitSpans: true,
      eventRules: {
        tools: {
          end_owner: {
            event: 'owner_ended',
            properties: () => {
              currentInteraction()!.end();
              return {};
            },
          },
        },
      },
    });
    await aiInteraction({ userId: 'alice' }, async (interaction) => {
      if (ending === 'callback') interaction.recordToolCall(1, [{ id: 't', name: 'end_owner' }]);
      const original = async (_p: unknown) => {
        if (ending === 'in flight') interaction.end();
        return response;
      };
      await wrapOpenAI({ chat: { completions: { create: original } } }).chat.completions.create({
        ...request,
        messages: ending === 'callback' ? [{ role: 'tool', tool_call_id: 't', content: '{}' }] : [],
      });
    });
    await flush();
    const event = a.one('ai_otel_span');
    expect(event.userId).toBe('alice');
    expect(event.properties.status_code).toBe('ok');
  },
);

it('P16/D26 lazy helper captures destination, privacy and parent when started', async () => {
  const alice = setup({ emitSpans: true, captureContent: true });
  const bob = checkedClient();
  const raw = {
    chat: {
      completions: {
        create: async (_p: unknown) => response,
        stream(p: unknown) {
          return { start: () => this.create(p) };
        },
      },
    },
  };
  const wrapped = wrapOpenAI(raw);
  const helper = aiContext({ userId: 'alice', analytics: alice }, () =>
    wrapped.chat.completions.stream({
      ...request,
      messages: [{ role: 'user', content: 'private-start-content' }],
    }),
  );
  let parent!: string;
  await aiInteraction({ userId: 'bob', analytics: bob, captureContent: false }, () =>
    span({ name: 'parent', operation: 'retrieval' }, async (handle) => {
      parent = handle.spanId;
      await helper.start();
    }),
  );
  expect(alice.named('ai_otel_span')).toHaveLength(0);
  const event = bob.named('ai_otel_span').find((event) => event.properties.span_name === 'chat m')!;
  expect(event.userId).toBe('bob');
  expect(event.properties.parent_span_id).toBe(parent);
  expect(event.properties.gen_ai).not.toHaveProperty('input_messages');
  expect(JSON.stringify(event)).not.toContain('private-start-content');
});

it.each(['flush', 'shutdown'] as const)(
  'G11/D28 %s respects deadline with pending span and blocked track',
  async (method) => {
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    setup({
      emitSpans: true,
      analytics: {
        track: () => blocked,
        flush: () => blocked,
      },
    });
    await wrapOpenAI({
      chat: {
        completions: {
          create: async (_p: unknown) =>
            (async function* () {
              yield response;
            })(),
        },
      },
    }).chat.completions.create({ ...request, stream: true });
    const started = Date.now();
    try {
      expect(
        await (method === 'flush' ? flush({ timeoutMs: 20 }) : shutdown({ timeoutMs: 20 })),
      ).toBe(false);
      expect(Date.now() - started).toBeLessThan(500);
    } finally {
      release();
    }
  },
);

it('N12/D31 ESM, CommonJS and installed copies hand off one settled span', () => {
  const built = mkdtempSync(join(tmpdir(), 'sdk-6799-dual-'));
  symlinkSync(resolve('node_modules'), join(built, 'node_modules'), 'dir');
  try {
    execFileSync(resolve('node_modules/.bin/tsdown'), ['--out-dir', join(built, 'dist')], {
      stdio: 'pipe',
    });
    cpSync(join(built, 'dist'), join(built, 'copy'), { recursive: true });
    const output = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
    import { createRequire } from 'node:module';
    import { configure, flush, aiInteraction } from ${JSON.stringify(join(built, 'dist/index.mjs'))};
    import { wrapOpenAI } from ${JSON.stringify(join(built, 'dist/openai.mjs'))};
    const cjs = createRequire(import.meta.url)(${JSON.stringify(join(built, 'dist/openai.cjs'))});
    const copy = await import(${JSON.stringify(join(built, 'copy/openai.mjs'))});
    const results = [];
    for (const [outer, inner] of [[wrapOpenAI, cjs.wrapOpenAI], [cjs.wrapOpenAI, wrapOpenAI], [wrapOpenAI, copy.wrapOpenAI], [copy.wrapOpenAI, wrapOpenAI]])
      for (const explicit of [false, true]) for (const streaming of [false, true]) {
        const events = [];
        configure({ emitSpans: true, flushOnExit: false, analytics: { track: e => events.push(e) } });
        const raw = { chat: { completions: { create: async () => streaming ? (async function* () {
          yield { model: 'm', choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 2 } };
        })() : ({ model: 'm', choices: [] }) } } };
        const invoke = async () => {
          const result = await outer(inner(raw)).chat.completions.create({ model: 'm', messages: [], stream: streaming });
          if (streaming) for await (const _ of result);
        };
        if (explicit) await aiInteraction({ userId: 'u' }, invoke); else await invoke();
        await flush();
        results.push(events.filter(e => e.event === 'ai_otel_span').map(e => e.properties.status_code));
      }
    console.log(JSON.stringify(results));
  `,
      ],
      { encoding: 'utf8' },
    );
    expect(JSON.parse(output)).toEqual(Array.from({ length: 16 }, () => ['ok']));
  } finally {
    rmSync(built, { recursive: true, force: true });
  }
}, 120_000);

it.each(
  ['google', 'bedrock'].flatMap((provider) =>
    [false, true].map((throws) => ({ provider, throws })),
  ),
)(
  'D27 $provider content callback ends owner before allocation without losing outcome; throws=$throws',
  async ({ provider, throws }) => {
    const a = setup({ emitSpans: true, captureContent: true });
    await aiInteraction({ userId: 'alice' }, async (interaction) => {
      if (provider === 'google') {
        const client = wrapGoogleGenAI({
          chats: {
            create: (_p: unknown) => ({
              getHistory: (_curated: boolean) => {
                interaction.end();
                if (throws) throw new Error('content callback');
                return [];
              },
              sendMessage: async (_p: unknown) => ({
                usageMetadata: { promptTokenCount: 1 },
                candidates: [],
              }),
            }),
          },
        });
        await client.chats.create({ model: 'm' }).sendMessage({ message: 'hello' });
      } else {
        const command = new ConverseCommand({ modelId: 'm' });
        Object.defineProperty(command.input, 'messages', {
          get: () => {
            interaction.end();
            if (throws) throw new Error('content callback');
            return [];
          },
        });
        await wrapBedrock({ send: async (_p: unknown) => ({ usage: { inputTokens: 1 } }) }).send(
          command,
        );
      }
    });
    await flush();
    const event = a.one('ai_otel_span');
    expect(event.userId).toBe('alice');
    expect(event.properties.status_code).toBe('ok');
  },
);

it.each(['anthropic', 'google', 'bedrock', 'responses'] as const)(
  'D29 %s keeps terminal usage when upstream raises AbortError',
  async (provider) => {
    const a = setup({ emitSpans: true });
    await aiInteraction({ userId: 'u' }, async () => {
      const raw = (async function* () {
        if (provider === 'anthropic') {
          yield {
            type: 'message_start',
            message: { model: 'm', usage: { input_tokens: 1, output_tokens: 2 } },
          };
          yield { type: 'message_stop' };
        } else if (provider === 'google') {
          yield {
            usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 2 },
            candidates: [{ finishReason: 'STOP' }],
          };
        } else if (provider === 'bedrock') {
          yield {
            messageStop: { stopReason: 'end_turn' },
            metadata: { usage: { inputTokens: 1, outputTokens: 2 } },
          };
        } else
          yield {
            type: 'response.completed',
            response: {
              model: 'm',
              status: 'completed',
              output: [],
              usage: { input_tokens: 1, output_tokens: 2 },
            },
          };
        throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      })();
      let stream: AsyncIterable<unknown>;
      if (provider === 'anthropic') {
        const { wrapAnthropic } = await import('../src/anthropic/index.ts');
        stream = await wrapAnthropic({
          messages: { create: async (_p: unknown) => raw },
        }).messages.create({ ...request, stream: true });
      } else if (provider === 'google')
        stream = await wrapGoogleGenAI({
          models: { generateContentStream: async (_p: unknown) => raw },
        }).models.generateContentStream({ model: 'm' });
      else if (provider === 'bedrock') {
        const { ConverseStreamCommand } = await import('@aws-sdk/client-bedrock-runtime');
        stream = (
          await wrapBedrock({ send: async (_p: unknown) => ({ stream: raw }) }).send(
            new ConverseStreamCommand({ modelId: 'm' }),
          )
        ).stream;
      } else
        stream = await wrapOpenAI({
          responses: { create: async (_p: unknown) => raw },
        }).responses.create({ model: 'm', stream: true });
      await expect(
        (async () => {
          for await (const _ of stream);
        })(),
      ).rejects.toMatchObject({ name: 'AbortError' });
      const event = a.one('ai_otel_span');
      expect(event.properties.status_code).toBe('ok');
      expect(event.properties.gen_ai).toMatchObject({ input_tokens: 1, output_tokens: 2 });
    });
  },
);
