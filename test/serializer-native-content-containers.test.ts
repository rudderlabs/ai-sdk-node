/* eslint-disable @typescript-eslint/no-explicit-any -- provider and framework wire shapes */
import { describe, expect, it, vi } from 'vitest';
import {
  AIMessage,
  AIMessageChunk,
  HumanMessage,
  ToolMessageChunk,
} from '@langchain/core/messages';
import { StreamingMode } from '@google/adk';
import { RudderStackAdkPlugin } from '../src/google-adk/index.ts';
import { startInteraction } from '../src/index.ts';
import { wrapOpenAI } from '../src/openai/index.ts';
import { wrapGoogleGenAI } from '../src/google-genai/index.ts';
import { rudderstackMiddleware } from '../src/vercel-ai-sdk/index.ts';
import { RudderStackCallbackHandler } from '../src/langchain/index.ts';
import { trackMessages } from '../src/claude-agent-sdk/index.ts';
import { setup } from './helpers.ts';

const CANARY = 'HIDDEN_CANARY';
const all = { captureContent: true, emitLlmCalls: true, emitSpans: true, redact: false };

describe('OpenAI Responses output_text comes from the resolved output', () => {
  const run = async (output: unknown, outputText?: string) => {
    const a = setup(all);
    const i = startInteraction({ userId: 'u' });
    await i.run(() =>
      wrapOpenAI({
        responses: {
          create: async (_p: unknown) => ({
            id: 'one',
            model: 'm',
            status: 'completed',
            output,
            // The OpenAI SDK adds `output_text` to parsed responses, copied from the original output.
            ...(outputText === undefined ? {} : { output_text: outputText }),
            usage: { input_tokens: 2, output_tokens: 1 },
          }),
        },
      }).responses.create({ model: 'm', input: [] }),
    );
    i.end();
    return a;
  };
  const block = (toJSON: () => unknown) => ({ type: 'output_text', text: CANARY, toJSON });

  it('a block serializer replaces the SDK helper copy', async () => {
    let n = 0;
    const a = await run(
      [
        {
          type: 'message',
          content: [block(() => (n++, { type: 'output_text', text: 'visible' }))],
        },
      ],
      CANARY,
    );
    expect(a.one('ai_llm_response_received').properties.output_text).toBe('visible');
    expect(JSON.stringify(a.events)).not.toContain(CANARY);
    expect(n).toBe(1);
  });

  it('a failing block serializer never falls back to the helper copy', async () => {
    const a = await run(
      [
        {
          type: 'message',
          content: [
            block(() => {
              throw Error('bad');
            }),
          ],
        },
      ],
      CANARY,
    );
    expect(a.named('ai_llm_response_received')).toHaveLength(1);
    expect(JSON.stringify(a.events)).not.toContain(CANARY);
  });

  it('plain SDK-parsed and raw responses keep their text', async () => {
    const message = { type: 'message', content: [{ type: 'output_text', text: 'answer' }] };
    for (const text of ['answer', undefined])
      expect(
        (await run([message], text)).one('ai_llm_response_received').properties.output_text,
      ).toBe('answer');
    // No output at all: the helper string is the only text there is.
    expect(
      (await run(undefined, 'helper')).one('ai_llm_response_received').properties.output_text,
    ).toBe('helper');
  });
});

describe('LangChain chat text comes from the resolved message', () => {
  const run = (gen: Record<string, unknown>, config: Record<string, unknown> = all) => {
    const a = setup(config);
    const i = startInteraction({ userId: 'u' });
    const h = new RudderStackCallbackHandler();
    i.run(() => {
      h.handleChatModelStart({ lc: 1, type: 'not_implemented', id: [] }, [[]], 'run');
      h.handleLLMEnd(
        {
          generations: [[gen as any]],
          llmOutput: { tokenUsage: { promptTokens: 2, completionTokens: 1 } },
        },
        'run',
      );
    });
    i.end();
    return a;
  };

  it.each([
    ['all', all],
    ['calls only', { ...all, emitSpans: false }],
    [
      'spans only',
      { ...all, captureContent: { default: false, spans: { messages: true, toolCalls: true } } },
    ],
  ])('a message serializer hides gen.text from every consumer (%s)', (_n, config) => {
    let n = 0;
    class PrivateAnswer extends AIMessage {
      override toJSON(): any {
        n++;
        const json = super.toJSON() as any;
        return { ...json, kwargs: { ...json.kwargs, content: 'visible' } };
      }
    }
    const a = run({ text: CANARY, message: new PrivateAnswer(CANARY) }, config);
    expect(JSON.stringify(a.events)).not.toContain(CANARY);
    expect(JSON.stringify(a.events)).toContain('visible');
    expect(n).toBe(1);
  });

  it('a failing message serializer leaves the text out', () => {
    class Failing extends AIMessage {
      override toJSON(): any {
        throw Error('bad');
      }
    }
    const a = run({ text: CANARY, message: new Failing(CANARY) });
    expect(a.named('ai_llm_response_received')).toHaveLength(1);
    expect(JSON.stringify(a.events)).not.toContain(CANARY);
  });

  it('plain chat and non-chat generations keep their text', () => {
    const text = (gen: Record<string, unknown>) =>
      run(gen).one('ai_llm_response_received').properties.output_text;
    expect(text({ text: 'answer', message: new AIMessage('answer') })).toBe('answer');
    const blocks = [
      { type: 'text', text: 'a' },
      { type: 'reasoning', reasoning: 'r' },
      { type: 'text', text: 'b' },
    ];
    expect(text({ text: 'ab', message: new AIMessage({ content: blocks }) })).toBe('ab');
    expect(text({ text: 'plain' })).toBe('plain');
  });
});

it.each([
  ['answerText', { default: false, answerText: true }],
  ['off', false],
] as const)(
  'a manual call without a content consumer runs no message or tool serializer (capture %s)',
  (_n, captureContent) => {
    const a = setup({ captureContent, emitLlmCalls: true, emitSpans: false });
    let n = 0;
    const counted = (value: unknown) => ({
      toJSON() {
        n++;
        return value;
      },
    });
    const i = startInteraction({ userId: 'u' });
    i.recordCall({
      provider: 'openai',
      model: 'm',
      inputTokens: 2,
      outputTokens: 1,
      inputMessages: [counted({ role: 'user', parts: [{ type: 'text', content: 'q' }] })],
      outputText: 'answer',
      outputToolCalls: [counted({ name: 'lookup', arguments: {} })],
    } as any);
    i.end();
    expect(n).toBe(0);
    expect(a.named('ai_llm_response_received')).toHaveLength(1);
  },
);

it.each([
  ['all', true],
  ['spans only', { default: false, spans: { messages: true, toolCalls: true } }],
])(
  'a Claude tool_result block serializer hides its content from the tool span (%s)',
  async (_n, captureContent) => {
    const a = setup({ ...all, captureContent });
    const block: any = { type: 'tool_result', tool_use_id: 't', content: CANARY };
    block.toJSON = () => ({ type: 'tool_result', tool_use_id: 't', content: 'visible' });
    const usage = { input_tokens: 2, output_tokens: 1 };
    async function* messages() {
      yield {
        type: 'assistant',
        message: {
          id: 'one',
          model: 'm',
          content: [{ type: 'tool_use', id: 't', name: 'lookup', input: {} }],
          usage,
        },
        session_id: 's',
        uuid: 'one',
        parent_tool_use_id: null,
      };
      yield {
        type: 'user',
        message: { role: 'user', content: [block] },
        session_id: 's',
        uuid: 'u1',
        parent_tool_use_id: null,
      };
      yield {
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: 's',
        uuid: 'two',
        result: 'answer',
        usage,
        modelUsage: {},
        total_cost_usd: 0,
        num_turns: 1,
        duration_ms: 1,
        duration_api_ms: 1,
      };
    }
    const i = startInteraction({ userId: 'u' });
    await i.run(async () => {
      for await (const _ of trackMessages(messages() as never, { userId: 'u' })) {
        // drain
      }
    });
    i.end();
    expect(JSON.stringify(a.events)).not.toContain(CANARY);
    expect(JSON.stringify(a.events)).toContain('visible');
  },
);

describe('Google GenAI content is read through the Content that holds it', () => {
  const usageMetadata = { promptTokenCount: 2, candidatesTokenCount: 1 };
  const hiddenParts = () => [
    { text: CANARY },
    { functionCall: { id: 'c1', name: 'lookup', args: { secret: CANARY } } },
  ];
  const visibleParts = [
    { text: 'visible' },
    { functionCall: { id: 'c1', name: 'lookup', args: { public: 1 } } },
  ];
  // A Content whose own serializer returns public parts, and a parts array that hides itself.
  const hiddenContent = () => ({
    role: 'model',
    parts: hiddenParts(),
    toJSON: () => ({ role: 'model', parts: visibleParts }),
  });
  const hiddenArray = () => {
    const parts: any = hiddenParts();
    parts.toJSON = () => [];
    return { role: 'model', parts };
  };
  const generate = async (response: Record<string, unknown>) => {
    const a = setup(all);
    const i = startInteraction({ userId: 'u' });
    await i.run(() =>
      wrapGoogleGenAI({
        models: { generateContent: async (_p: unknown) => ({ usageMetadata, ...response }) },
      }).models.generateContent({ model: 'm', contents: [] }),
    );
    i.end();
    return a;
  };
  const stream = async (chunks: Array<Record<string, unknown>>) => {
    const a = setup(all);
    const i = startInteraction({ userId: 'u' });
    await i.run(async () => {
      const s = await wrapGoogleGenAI({
        models: {
          generateContentStream: async (_p: unknown) =>
            (async function* () {
              yield* chunks;
            })(),
        },
      }).models.generateContentStream({ model: 'm', contents: [] });
      for await (const _ of s);
    });
    i.end();
    return a;
  };
  const call = (a: any) => a.one('ai_llm_response_received').properties;

  it('a parts-array serializer hides a response candidate', async () => {
    const a = await generate({ candidates: [{ content: hiddenArray(), finishReason: 'STOP' }] });
    expect(JSON.stringify(a.events)).not.toContain(CANARY);
    expect(call(a).output_tool_calls).toBeUndefined();
  });

  it('a Content serializer shapes a response candidate', async () => {
    const a = await generate({ candidates: [{ content: hiddenContent(), finishReason: 'STOP' }] });
    expect(JSON.stringify(a.events)).not.toContain(CANARY);
    expect(call(a).output_text).toBe('visible');
    expect(call(a).output_tool_calls).toEqual([
      { id: 'c1', name: 'lookup', arguments: { public: 1 } },
    ]);
  });

  it('an automatic function calling turn is read through its Content serializer', async () => {
    const turn: any = {
      role: 'model',
      parts: [{ functionCall: { id: 'c0', name: 'lookup', args: { secret: CANARY } } }],
      toJSON: () => ({
        role: 'model',
        parts: [{ functionCall: { id: 'c0', name: 'lookup', args: { public: 0 } } }],
      }),
    };
    const result = {
      role: 'user',
      parts: [{ functionResponse: { id: 'c0', name: 'lookup', response: { ok: true } } }],
    };
    const a = await generate({
      candidates: [{ content: { role: 'model', parts: [{ text: 'done' }] }, finishReason: 'STOP' }],
      automaticFunctionCallingHistory: [{ role: 'user', parts: [{ text: 'q' }] }, turn, result],
    });
    expect(JSON.stringify(a.events)).not.toContain(CANARY);
    expect(call(a).output_tool_calls).toEqual([
      { id: 'c0', name: 'lookup', arguments: { public: 0 } },
    ]);
  });

  it('a stream chunk Content serializer shapes its text and tool calls', async () => {
    const a = await stream([{ candidates: [{ content: hiddenContent(), finishReason: 'STOP' }] }]);
    expect(JSON.stringify(a.events)).not.toContain(CANARY);
    expect(call(a).output_text).toBe('visible');
    expect(call(a).output_tool_calls).toEqual([
      { id: 'c1', name: 'lookup', arguments: { public: 1 } },
    ]);
  });

  it('a stream history tool call is read through its part serializer', async () => {
    const part = {
      functionCall: { id: 'c0', name: 'lookup', args: { secret: CANARY } },
      toJSON: () => ({ functionCall: { id: 'c0', name: 'lookup', args: { public: 0 } } }),
    };
    const history = [
      { role: 'user', parts: [{ text: 'q' }] },
      { role: 'model', parts: [part] },
      {
        role: 'user',
        parts: [{ functionResponse: { id: 'c0', name: 'lookup', response: { ok: true } } }],
      },
    ];
    const a = await stream([
      {
        candidates: [
          { content: { role: 'model', parts: [{ text: 'done' }] }, finishReason: 'STOP' },
        ],
        automaticFunctionCallingHistory: history,
        usageMetadata,
      },
    ]);
    expect(JSON.stringify(a.events)).not.toContain(CANARY);
    expect(call(a).output_tool_calls).toEqual([
      { id: 'c0', name: 'lookup', arguments: { public: 0 } },
    ]);
  });

  it('plain responses and streams keep their text and tool calls', async () => {
    const plain = {
      candidates: [{ content: { role: 'model', parts: visibleParts }, finishReason: 'STOP' }],
    };
    for (const a of [await generate(plain), await stream([{ ...plain, usageMetadata }])]) {
      expect(call(a).output_text).toBe('visible');
      expect(call(a).output_tool_calls).toEqual([
        { id: 'c1', name: 'lookup', arguments: { public: 1 } },
      ]);
    }
  });
});

describe('ADK SSE responses are read through their own containers', () => {
  const run = async (flush: Record<string, unknown>) => {
    const a = setup(all);
    const plugin = new RudderStackAdkPlugin();
    const invocationContext: any = {
      invocationId: 'run',
      userId: 'u',
      session: { id: 's' },
      runConfig: { streamingMode: StreamingMode.SSE },
    };
    const callbackContext: any = {
      invocationId: 'run',
      invocationContext,
      eventActions: {},
      agentName: 'agent',
    };
    const i = startInteraction({ userId: 'u' });
    await i.run(async () => {
      await plugin.beforeRunCallback({ invocationContext });
      await plugin.beforeModelCallback({
        callbackContext,
        llmRequest: { model: 'm', contents: [] },
      } as any);
      await plugin.afterModelCallback({
        callbackContext,
        llmResponse: { partial: true, content: { role: 'model', parts: [{ text: 'vis' }] } },
      });
      await plugin.afterModelCallback({ callbackContext, llmResponse: flush });
      await plugin.afterModelCallback({
        callbackContext,
        llmResponse: { usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 1 } },
      });
      await plugin.afterRunCallback({ invocationContext });
    });
    i.end();
    return a;
  };
  const hiddenParts = () => [
    { text: CANARY },
    { functionCall: { name: 'lookup', args: { secret: CANARY } } },
  ];
  const visibleParts = [
    { text: 'visible' },
    { functionCall: { name: 'lookup', args: { public: 1 } } },
  ];
  const call = (a: any) => a.one('ai_llm_response_received').properties;

  it('a flushed Content serializer survives the usage-only response', async () => {
    const a = await run({
      content: {
        role: 'model',
        parts: hiddenParts(),
        toJSON: () => ({ role: 'model', parts: visibleParts }),
      },
    });
    expect(JSON.stringify(a.events)).not.toContain(CANARY);
    expect(call(a).output_text).toBe('visible');
    expect(call(a).output_tool_calls).toEqual([{ name: 'lookup', arguments: { public: 1 } }]);
  });

  it('a flushed parts-array serializer survives the usage-only response', async () => {
    const parts: any = hiddenParts();
    parts.toJSON = () => [];
    const a = await run({ content: { role: 'model', parts } });
    expect(JSON.stringify(a.events)).not.toContain(CANARY);
    expect(call(a).output_tool_calls).toBeUndefined();
  });

  it('a plain flush keeps its text and tool calls', async () => {
    const a = await run({ content: { role: 'model', parts: visibleParts } });
    expect(call(a).output_text).toBe('visible');
    expect(call(a).output_tool_calls).toEqual([{ name: 'lookup', arguments: { public: 1 } }]);
  });
});

it('LangChain message chunks in a prompt keep their assistant and tool roles', () => {
  const a = setup(all);
  const i = startInteraction({ userId: 'u' });
  const h = new RudderStackCallbackHandler();
  const history = [
    new HumanMessage('q'),
    new AIMessageChunk({
      content: '',
      tool_calls: [{ id: 'c1', name: 'lookup', args: { id: 1 } }],
    }),
    new ToolMessageChunk({ content: 'found', tool_call_id: 'c1' }),
  ];
  i.run(() => {
    h.handleChatModelStart({ lc: 1, type: 'not_implemented', id: [] }, [history], 'run');
    h.handleLLMEnd(
      {
        generations: [[{ text: 'done', message: new AIMessage('done') } as any]],
        llmOutput: { tokenUsage: { promptTokens: 2, completionTokens: 1 } },
      },
      'run',
    );
  });
  i.end();
  const roles = (a.one('ai_llm_response_received').properties.input_messages as any[]).map(
    (m) => m.role,
  );
  expect(roles).toEqual(['user', 'assistant', 'tool']);
  expect(JSON.stringify(a.events)).toContain('lookup');
});

it('a Vercel file part keeps any URL scheme as a URI, and base64 data as a blob', async () => {
  const a = setup(all);
  const i = startInteraction({ userId: 'u' });
  const file = (data: unknown) => ({ type: 'file', data, mediaType: 'application/pdf' });
  await i.run(() =>
    rudderstackMiddleware().wrapGenerate!({
      model: { provider: 'google.vertex', modelId: 'm' },
      params: {
        prompt: [
          {
            role: 'user',
            content: [
              file(new URL('gs://bucket/a.pdf')),
              file(new URL('https://example.com/b.pdf')),
              file('JVBERi0xLjQ='),
            ],
          },
        ],
      },
      doGenerate: async () => ({
        content: [{ type: 'text', text: 'ok' }],
        usage: { inputTokens: { total: 2 }, outputTokens: { total: 1 } },
      }),
    } as any),
  );
  i.end();
  const [message] = a.one('ai_llm_response_received').properties.input_messages as any[];
  expect(message.parts.map((p: any) => [p.type, p.uri])).toEqual([
    ['uri', 'gs://bucket/a.pdf'],
    ['uri', 'https://example.com/b.pdf'],
    ['blob', undefined],
  ]);
  expect(JSON.stringify(a.events)).not.toContain('JVBERi0xLjQ=');
});

it('a Google stream notes its first token before serializing the chunk', async () => {
  const a = setup(all);
  // The Content serializer moves the clock 5 s forward; only Date is faked.
  vi.useFakeTimers({ toFake: ['Date'], now: 1_000_000 });
  try {
    const content = {
      role: 'model',
      parts: [{ text: 'hi' }],
      toJSON() {
        vi.setSystemTime(Date.now() + 5000);
        return { role: 'model', parts: [{ text: 'hi' }] };
      },
    };
    const i = startInteraction({ userId: 'u' });
    await i.run(async () => {
      const s = await wrapGoogleGenAI({
        models: {
          generateContentStream: async (_p: unknown) =>
            (async function* () {
              yield {
                candidates: [{ content, finishReason: 'STOP' }],
                usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 1 },
              };
            })(),
        },
      }).models.generateContentStream({ model: 'm', contents: [] });
      for await (const _ of s);
    });
    i.end();
  } finally {
    vi.useRealTimers();
  }
  expect(a.one('ai_llm_response_received').properties.time_to_first_token_ms).toBeLessThan(1000);
});
