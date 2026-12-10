import { generateText, streamText, wrapLanguageModel, type LanguageModel } from 'ai';
import { convertArrayToReadableStream, MockLanguageModelV4 } from 'ai/test';
import { AIMessage, HumanMessage, SystemMessage, ToolMessage } from '@langchain/core/messages';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import type { BaseMessage } from '@langchain/core/messages';
import type { ChatResult } from '@langchain/core/outputs';
import { describe, expect, it, vi } from 'vitest';
import { aiInteraction } from '../src/index.ts';
import { RudderStackCallbackHandler } from '../src/langchain/index.ts';
import { rudderstackMiddleware } from '../src/vercel-ai-sdk/index.ts';
import { setup } from './helpers.ts';

const CONTENT = { captureContent: true, emitLlmCalls: true } as const;
const FIELDS = ['input_messages', 'input_truncated', 'output_text', 'output_tool_calls'];
const usage = (input: number, output: number) => ({
  inputTokens: { total: input, noCache: input, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: output, text: output, reasoning: 0 },
});
const stop = { unified: 'stop' as const, raw: 'stop' };
const toolCalls = { unified: 'tool-calls' as const, raw: 'tool_calls' };

describe('vercel-ai-sdk per-call content', () => {
  const tracked = (model: MockLanguageModelV4) =>
    wrapLanguageModel({
      model: model,
      middleware: rudderstackMiddleware(),
    }) as LanguageModel;
  const generating = (content: unknown[], finishReason = stop) =>
    new MockLanguageModelV4({
      doGenerate: async () => ({
        content: content as never,
        finishReason,
        usage: usage(10, 5),
        warnings: [],
      }),
    });
  const calls = (a: ReturnType<typeof setup>) => a.named('ai_llm_response_received');

  it('sends the system prompt, history, tool results, output text and tool calls', async () => {
    const analytics = setup(CONTENT);
    const model = generating([
      { type: 'text', text: 'Looking it up.' },
      { type: 'reasoning', text: 'hidden thoughts' },
      { type: 'tool-call', toolCallId: 'c2', toolName: 'refund', input: '{"orderId":"1"}' },
    ]);
    const prompt = [
      { role: 'system' as const, content: 'You are a support bot.' },
      { role: 'user' as const, content: [{ type: 'text' as const, text: 'Where is order 1?' }] },
      {
        role: 'assistant' as const,
        content: [
          { type: 'reasoning' as const, text: 'think' },
          { type: 'text' as const, text: 'Checking.' },
          {
            type: 'tool-call' as const,
            toolCallId: 'c1',
            toolName: 'lookup',
            input: { orderId: '1' },
          },
        ],
      },
      {
        role: 'tool' as const,
        content: [
          {
            type: 'tool-result' as const,
            toolCallId: 'c1',
            toolName: 'lookup',
            output: { type: 'json' as const, value: { status: 'shipped' } },
          },
        ],
      },
      {
        role: 'user' as const,
        content: [
          { type: 'file' as const, mediaType: 'image/png', data: new URL('https://x.test/a.png') },
          { type: 'file' as const, mediaType: 'application/pdf', data: 'QUJD' },
        ],
      },
    ];
    const before = JSON.stringify(prompt);
    await aiInteraction({ userId: 'u' }, async () => {
      // the provider-level prompt, as the AI SDK hands it to the model (system message included)
      await (tracked(model) as unknown as { doGenerate(o: unknown): Promise<unknown> }).doGenerate({
        prompt,
      });
    });
    expect(JSON.stringify(prompt)).toBe(before);
    const [call] = calls(analytics);
    expect(call!.properties).toMatchObject({
      call_index: 1,
      output_text: 'Looking it up.',
      output_tool_calls: [{ id: 'c2', name: 'refund', arguments: { orderId: '1' } }],
      input_messages: [
        { role: 'system', parts: [{ type: 'text', content: 'You are a support bot.' }] },
        { role: 'user', parts: [{ type: 'text', content: 'Where is order 1?' }] },
        {
          role: 'assistant',
          parts: [
            { type: 'reasoning', content: 'think' },
            { type: 'text', content: 'Checking.' },
            { type: 'tool_call', id: 'c1', name: 'lookup', arguments: { orderId: '1' } },
          ],
        },
        {
          role: 'tool',
          parts: [{ type: 'tool_call_response', id: 'c1', response: { status: 'shipped' } }],
        },
        {
          role: 'user',
          parts: [
            { type: 'uri', modality: 'image', uri: 'https://x.test/a.png', mime_type: 'image/png' },
            { type: 'blob', modality: 'document', mime_type: 'application/pdf' },
          ],
        },
      ],
    });
    expect(JSON.stringify(call!.properties)).not.toContain('QUJD');
  });

  it('numbers the calls of one interaction and sends each call its own input', async () => {
    const analytics = setup(CONTENT);
    let n = 0;
    const model = new MockLanguageModelV4({
      doGenerate: async () => ({
        content: [{ type: 'text' as const, text: `answer ${++n}` }],
        finishReason: stop,
        usage: usage(10, 5),
        warnings: [],
      }),
    });
    await aiInteraction({ userId: 'u' }, async () => {
      await generateText({ model: tracked(model), prompt: 'first' });
      await generateText({ model: tracked(model), prompt: 'second' });
    });
    expect(calls(analytics).map((e) => e.properties.call_index)).toEqual([1, 2]);
    expect(calls(analytics).map((e) => e.properties.output_text)).toEqual(['answer 1', 'answer 2']);
    expect(calls(analytics)[1]!.properties.input_messages).toEqual([
      { role: 'user', parts: [{ type: 'text', content: 'second' }] },
    ]);
  });

  it('masks an email in the prompt', async () => {
    const analytics = setup(CONTENT);
    await aiInteraction({ userId: 'u' }, async () => {
      await generateText({
        model: tracked(generating([{ type: 'text', text: 'ok' }])),
        prompt: 'mail jane@example.com',
      });
    });
    expect(JSON.stringify(calls(analytics)[0]!.properties.input_messages)).not.toContain(
      'jane@example.com',
    );
  });

  it('sends only call_index when content capture is off, and nothing without emitLlmCalls', async () => {
    const off = setup({ captureContent: false, emitLlmCalls: true });
    await aiInteraction({ userId: 'u' }, async () => {
      await generateText({
        model: tracked(generating([{ type: 'text', text: 'ok' }])),
        prompt: 'hi',
      });
    });
    expect(calls(off)[0]!.properties.call_index).toBe(1);
    for (const f of FIELDS) expect(calls(off)[0]!.properties).not.toHaveProperty(f);
    const none = setup({ captureContent: true, emitLlmCalls: false });
    await aiInteraction({ userId: 'u' }, async () => {
      await generateText({
        model: tracked(generating([{ type: 'text', text: 'ok' }])),
        prompt: 'hi',
      });
    });
    expect(calls(none)).toEqual([]);
  });

  it('keeps the input of a failed call', async () => {
    const analytics = setup(CONTENT);
    const model = new MockLanguageModelV4({
      doGenerate: async () => {
        throw new Error('provider down');
      },
    });
    await aiInteraction({ userId: 'u' }, async () => {
      await generateText({ model: tracked(model), prompt: 'hello', maxRetries: 0 }).catch(() => {});
    });
    expect(calls(analytics)[0]!.properties).toMatchObject({
      input_messages: [{ role: 'user', parts: [{ type: 'text', content: 'hello' }] }],
    });
    expect(calls(analytics)[0]!.properties).not.toHaveProperty('output_text');
  });

  it('streams text and tool calls into the event', async () => {
    const analytics = setup(CONTENT);
    const model = new MockLanguageModelV4({
      doStream: async () => ({
        stream: convertArrayToReadableStream([
          { type: 'stream-start', warnings: [] },
          { type: 'text-start', id: 't' },
          { type: 'text-delta', id: 't', delta: 'Hel' },
          { type: 'text-delta', id: 't', delta: 'lo' },
          { type: 'text-end', id: 't' },
          { type: 'tool-call', toolCallId: 'c', toolName: 'lookup', input: '{"a":1}' },
          { type: 'finish', finishReason: toolCalls, usage: usage(10, 5) },
        ] as never),
      }),
    });
    await aiInteraction({ userId: 'u' }, async () => {
      const result = streamText({ model: tracked(model), prompt: 'hi' });
      await result.consumeStream();
    });
    expect(calls(analytics)[0]!.properties).toMatchObject({
      output_text: 'Hello',
      output_tool_calls: [{ id: 'c', name: 'lookup', arguments: { a: 1 } }],
      input_messages: [{ role: 'user', parts: [{ type: 'text', content: 'hi' }] }],
    });
  });

  it('keeps what arrived when a stream errors or is cut off', async () => {
    const analytics = setup(CONTENT);
    const errored = new MockLanguageModelV4({
      doStream: async () => ({
        stream: convertArrayToReadableStream([
          { type: 'stream-start', warnings: [] },
          { type: 'text-start', id: 't' },
          { type: 'text-delta', id: 't', delta: 'partial' },
          { type: 'error', error: new Error('boom') },
        ] as never),
      }),
    });
    await aiInteraction({ userId: 'u' }, async () => {
      await streamText({
        model: tracked(errored),
        prompt: 'hi',
        onError: () => {},
      }).consumeStream();
    });
    const cut = new MockLanguageModelV4({
      doStream: async () => ({
        stream: new ReadableStream({
          start(c) {
            c.enqueue({ type: 'stream-start', warnings: [] });
            c.enqueue({ type: 'text-start', id: 't' });
            c.enqueue({ type: 'text-delta', id: 't', delta: 'cut' });
          },
        }),
      }),
    });
    await aiInteraction({ userId: 'u' }, async () => {
      const wrapped = tracked(cut) as unknown as {
        doStream(o: unknown): Promise<{ stream: ReadableStream }>;
      };
      const reader = (
        await wrapped.doStream({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'q' }] }],
        })
      ).stream.getReader();
      await reader.read();
      await reader.read();
      await reader.read();
      await reader.cancel();
    });
    const [a, b] = calls(analytics);
    expect(a!.properties).toMatchObject({ output_text: 'partial', error_type: expect.any(String) });
    expect(a!.properties.input_messages).toBeDefined();
    expect(b!.properties).toMatchObject({ output_text: 'cut', error_type: 'cancelled' });
  });
});

/** Replies with queued messages in order and records the messages it was sent. */
class ScriptedChatModel extends BaseChatModel {
  constructor(private readonly replies: Array<AIMessage | Error>) {
    super({});
  }
  _llmType(): string {
    return 'scripted';
  }
  override bindTools(): this {
    return this;
  }
  async _generate(_messages: BaseMessage[]): Promise<ChatResult> {
    const reply = this.replies.shift()!;
    if (reply instanceof Error) throw reply;
    return { generations: [{ text: String(reply.content), message: reply }] };
  }
}

describe('langchain per-call content', () => {
  const calls = (a: ReturnType<typeof setup>) => a.named('ai_llm_response_received');

  it('sends messages, output text and tool calls, numbering the calls', async () => {
    const analytics = setup(CONTENT);
    const handler = new RudderStackCallbackHandler();
    const model = new ScriptedChatModel([
      new AIMessage({
        content: '',
        tool_calls: [{ id: 'c1', name: 'lookup', args: { orderId: '1' }, type: 'tool_call' }],
      }),
      new AIMessage('It shipped.'),
    ]);
    const history = [
      new SystemMessage('You are a support bot.'),
      new HumanMessage({
        content: [
          { type: 'text', text: 'Where is order 1? jane@example.com' },
          { type: 'image_url', image_url: { url: 'https://x.test/a.png' } },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,QUJD' } },
        ],
      }),
    ];
    await aiInteraction({ userId: 'u' }, async () => {
      const first = await model.invoke(history, { callbacks: [handler] });
      await model.invoke(
        [
          ...history,
          first,
          new ToolMessage({ tool_call_id: 'c1', content: '{"status":"shipped"}' }),
        ],
        { callbacks: [handler] },
      );
    });
    const [one, two] = calls(analytics);
    expect(one!.properties).toMatchObject({
      call_index: 1,
      output_tool_calls: [{ id: 'c1', name: 'lookup', arguments: { orderId: '1' } }],
    });
    expect(one!.properties).not.toHaveProperty('output_text');
    const input = one!.properties.input_messages as Array<{ role: string; parts: unknown[] }>;
    expect(input.map((m) => m.role)).toEqual(['system', 'user']);
    expect(input[1]!.parts).toEqual([
      { type: 'text', content: expect.not.stringContaining('jane@example.com') },
      { type: 'uri', modality: 'image', uri: 'https://x.test/a.png' },
      { type: 'blob', modality: 'image', mime_type: 'image/png' },
    ]);
    expect(two!.properties).toMatchObject({ call_index: 2, output_text: 'It shipped.' });
    expect(two!.properties.input_messages).toMatchObject([
      { role: 'system' },
      { role: 'user' },
      {
        role: 'assistant',
        parts: [{ type: 'tool_call', id: 'c1', name: 'lookup', arguments: { orderId: '1' } }],
      },
      {
        role: 'tool',
        parts: [{ type: 'tool_call_response', id: 'c1', response: '{"status":"shipped"}' }],
      },
    ]);
    expect(history).toHaveLength(2);
  });

  it('sends only call_index when content capture is off, and nothing without emitLlmCalls', async () => {
    const off = setup({ captureContent: false, emitLlmCalls: true });
    const handler = new RudderStackCallbackHandler();
    await aiInteraction({ userId: 'u' }, () =>
      new ScriptedChatModel([new AIMessage('ok')]).invoke('hi', { callbacks: [handler] }),
    );
    expect(calls(off)[0]!.properties.call_index).toBe(1);
    for (const f of FIELDS) expect(calls(off)[0]!.properties).not.toHaveProperty(f);
    const none = setup({ captureContent: true, emitLlmCalls: false });
    await aiInteraction({ userId: 'u' }, () =>
      new ScriptedChatModel([new AIMessage('ok')]).invoke('hi', { callbacks: [handler] }),
    );
    expect(calls(none)).toEqual([]);
  });

  it('keeps the input of a failed call', async () => {
    const analytics = setup(CONTENT);
    const handler = new RudderStackCallbackHandler();
    await aiInteraction({ userId: 'u' }, async () => {
      await new ScriptedChatModel([new Error('provider down')])
        .invoke('hello', { callbacks: [handler] })
        .catch(() => {});
    });
    expect(calls(analytics)[0]!.properties).toMatchObject({
      input_messages: [{ role: 'user', parts: [{ type: 'text', content: 'hello' }] }],
    });
  });

  it('sends a text-completion prompt as a user message', async () => {
    const analytics = setup(CONTENT);
    const handler = new RudderStackCallbackHandler();
    const runId = 'run-llm-1';
    await aiInteraction({ userId: 'u' }, async () => {
      handler.handleLLMStart({} as never, ['complete this'], runId);
      handler.handleLLMEnd({ generations: [[{ text: 'done', generationInfo: {} }]] }, runId);
    });
    expect(calls(analytics)[0]!.properties).toMatchObject({
      input_messages: [{ role: 'user', parts: [{ type: 'text', content: 'complete this' }] }],
      output_text: 'done',
    });
  });

  it('keeps streamed text and tool-call chunks of a run that errors', async () => {
    const analytics = setup(CONTENT);
    const handler = new RudderStackCallbackHandler();
    const runId = 'run-stream-1';
    await aiInteraction({ userId: 'u' }, async () => {
      handler.handleChatModelStart({} as never, [[new HumanMessage('hi')]], runId);
      handler.handleLLMNewToken('par', 0, runId);
      handler.handleLLMNewToken('tial', 0, runId);
      handler.handleLLMNewToken('', 0, runId, undefined, undefined, {
        chunk: {
          message: { tool_call_chunks: [{ index: 0, id: 'lc_9', name: 'lookup', args: '{"a":' }] },
        },
      });
      handler.handleLLMNewToken('', 0, runId, undefined, undefined, {
        chunk: { message: { tool_call_chunks: [{ index: 0, args: '1}' }] } },
      });
      handler.handleLLMError(new Error('boom'), runId);
    });
    expect(calls(analytics)[0]!.properties).toMatchObject({
      input_messages: [{ role: 'user', parts: [{ type: 'text', content: 'hi' }] }],
      output_text: 'partial',
      output_tool_calls: [{ id: 'lc_9', name: 'lookup', arguments: { a: 1 } }],
    });
  });

  it.each([
    ['fails', 'boom', undefined],
    ['is cancelled', 'Aborted', undefined],
    ['fails', 'boom', 'raw_9'],
    ['is cancelled', 'Aborted', 'raw_9'],
  ])(
    'takes the streamed tool-call ID from the app serializer when the run %s (%s, raw ID %s)',
    async (_end, error, rawId) => {
      const analytics = setup(CONTENT);
      const handler = new RudderStackCallbackHandler();
      const runId = `run-stream-view-${error}-${rawId}`;
      const chunk = { index: 0, name: 'lookup', args: '{"a":1}' };
      const message = {
        tool_call_chunks: [{ ...chunk, ...(rawId ? { id: rawId } : {}) }],
        toJSON: () => ({ tool_call_chunks: [{ ...chunk, id: 'app_9' }] }),
      };
      await aiInteraction({ userId: 'u' }, async () => {
        handler.handleChatModelStart({} as never, [[new HumanMessage('hi')]], runId);
        handler.handleLLMNewToken('', 0, runId, undefined, undefined, { chunk: { message } });
        handler.handleLLMError(new Error(error), runId);
      });
      const properties = calls(analytics)[0]!.properties;
      expect(properties.output_tool_calls).toEqual([
        { id: 'app_9', name: 'lookup', arguments: { a: 1 } },
      ]);
      expect(JSON.stringify(properties)).not.toContain('raw_9');
    },
  );

  it.each([
    ['fails', 'boom'],
    ['is cancelled', 'Aborted'],
  ])(
    'keeps each parallel tool call its ID when the serializer omits the index and the run %s',
    async (_end, error) => {
      const analytics = setup(CONTENT);
      const handler = new RudderStackCallbackHandler();
      const runId = `run-stream-parallel-${error}`;
      const message = (index: number, id: string, name: string) => ({
        tool_call_chunks: [{ index, id, name, args: '{}' }],
        toJSON: () => ({ tool_call_chunks: [{ id, name, args: '{}' }] }),
      });
      await aiInteraction({ userId: 'u' }, async () => {
        handler.handleChatModelStart({} as never, [[new HumanMessage('hi')]], runId);
        for (const m of [message(0, 'call_a', 'lookup'), message(1, 'call_b', 'search')])
          handler.handleLLMNewToken('', 0, runId, undefined, undefined, { chunk: { message: m } });
        handler.handleLLMError(new Error(error), runId);
      });
      expect(calls(analytics)[0]!.properties.output_tool_calls).toEqual([
        { id: 'call_a', name: 'lookup', arguments: {} },
        { id: 'call_b', name: 'search', arguments: {} },
      ]);
    },
  );

  it.each([
    ['drops a fragment', 'fails', 'boom'],
    ['drops a fragment', 'is cancelled', 'Aborted'],
    ['reorders the fragments', 'fails', 'boom'],
    ['reorders the fragments', 'is cancelled', 'Aborted'],
  ])(
    'leaves out tool-call IDs it cannot match when the serializer %s and the run %s',
    async (view, _end, error) => {
      const analytics = setup(CONTENT);
      const handler = new RudderStackCallbackHandler();
      const runId = `run-stream-unmatched-${view}-${error}`;
      const native = [
        { index: 0, id: 'call_a', name: 'lookup', args: '{}' },
        { index: 1, id: 'call_b', name: 'search', args: '{}' },
        { index: 2, id: 'call_c', name: 'weather', args: '{}' },
      ];
      const shown = native.map((c) => ({ id: c.id, name: c.name, args: c.args }));
      const message = {
        tool_call_chunks: native,
        toJSON: () => ({
          tool_call_chunks:
            view === 'drops a fragment' ? [shown[0], shown[2]] : [...shown].reverse(),
        }),
      };
      await aiInteraction({ userId: 'u' }, async () => {
        handler.handleChatModelStart({} as never, [[new HumanMessage('hi')]], runId);
        handler.handleLLMNewToken('', 0, runId, undefined, undefined, { chunk: { message } });
        handler.handleLLMError(new Error(error), runId);
      });
      const toolCalls = calls(analytics)[0]!.properties.output_tool_calls as Record<
        string,
        unknown
      >[];
      expect(toolCalls.map((c) => c.name)).toEqual(['lookup', 'search', 'weather']);
      expect(toolCalls.map((c) => c.id)).toEqual([undefined, undefined, undefined]);
    },
  );

  it('marks a streamed tool-call chunk as the first token before reading its content', async () => {
    let now = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    vi.spyOn(performance, 'now').mockImplementation(() => now - 999_000);
    try {
      const analytics = setup(CONTENT);
      const handler = new RudderStackCallbackHandler();
      const runId = 'run-stream-first-token';
      const message = {
        tool_call_chunks: [{ index: 0, id: 'lc_9', name: 'lookup', args: '{}' }],
        toJSON: () => {
          now += 40; // a slow app serializer
          return { tool_call_chunks: [{ index: 0, id: 'lc_9', name: 'lookup', args: '{}' }] };
        },
      };
      await aiInteraction({ userId: 'u' }, async () => {
        handler.handleChatModelStart({} as never, [[new HumanMessage('hi')]], runId);
        now += 100;
        handler.handleLLMNewToken('', 0, runId, undefined, undefined, { chunk: { message } });
        handler.handleLLMError(new Error('Aborted'), runId);
      });
      expect(calls(analytics)[0]!.properties.time_to_first_token_ms).toBe(100);
      expect(analytics.one('ai_response_received').properties.time_to_first_token_ms).toBe(100);
    } finally {
      vi.restoreAllMocks();
    }
  });
});
