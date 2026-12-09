/* eslint-disable @typescript-eslint/no-explicit-any -- provider and legacy SDK wire shapes */
import { expect, it } from 'vitest';
import { ConverseStreamCommand, ConverseCommand } from '@aws-sdk/client-bedrock-runtime';
import { startInteraction } from '../src/index.ts';
import { wrapOpenAI } from '../src/openai/index.ts';
import { wrapAnthropic } from '../src/anthropic/index.ts';
import { wrapGoogleGenAI } from '../src/google-genai/index.ts';
import { wrapBedrock } from '../src/bedrock/index.ts';
import { rudderstackMiddleware } from '../src/vercel-ai-sdk/index.ts';
import { RudderStackCallbackHandler } from '../src/langchain/index.ts';
import { MAX_MASKED_CODE_POINTS } from '../src/core/redact.ts';
import { setup } from './helpers.ts';
import { spanAttributes } from './serializer-capture-driver.ts';

const providers = ['openai', 'responses', 'anthropic', 'google', 'bedrock', 'vercel'] as const;
type Provider = (typeof providers)[number];
function chunks(provider: Provider, value: any): any[] {
  switch (provider) {
    case 'openai':
      return [
        { id: 'one', model: 'm', choices: [{ delta: value }] },
        {
          choices: [{ delta: {}, finish_reason: 'stop' }],
          usage: { prompt_tokens: 2, completion_tokens: 1 },
        },
      ];
    case 'responses':
      return [
        { type: 'response.output_text.delta', delta: value.text, toJSON: value.toJSON },
        {
          type: 'response.completed',
          response: {
            id: 'one',
            model: 'm',
            status: 'completed',
            output: [],
            usage: { input_tokens: 2, output_tokens: 1 },
          },
        },
      ];
    case 'anthropic':
      return [{ type: 'content_block_delta', index: 0, delta: value }, { type: 'message_stop' }];
    case 'google':
      return [
        { responseId: 'one', modelVersion: 'm', candidates: [{ content: { parts: [value] } }] },
        {
          candidates: [{ content: { parts: [] }, finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 1 },
        },
      ];
    case 'bedrock':
      return [
        { contentBlockDelta: { contentBlockIndex: 0, delta: value } },
        { messageStop: { stopReason: 'end_turn' } },
      ];
    case 'vercel':
      return [
        value,
        {
          type: 'finish',
          finishReason: { unified: 'stop' },
          usage: { inputTokens: { total: 2 }, outputTokens: { total: 1 } },
        },
      ];
  }
}
async function consume(provider: Provider, parts: any[]): Promise<any[]> {
  async function* stream() {
    yield* parts;
  }
  let result: any;
  switch (provider) {
    case 'openai':
      result = await wrapOpenAI({
        chat: { completions: { create: async (_p: unknown) => stream() } },
      }).chat.completions.create({ model: 'm', messages: [], stream: true });
      break;
    case 'responses':
      result = await wrapOpenAI({
        responses: { create: async (_p: unknown) => stream() },
      }).responses.create({ model: 'm', input: [], stream: true });
      break;
    case 'anthropic':
      result = await wrapAnthropic({
        messages: { create: async (_p: unknown) => stream() },
      }).messages.create({ model: 'm', messages: [], stream: true });
      break;
    case 'google':
      result = await wrapGoogleGenAI({
        models: { generateContentStream: async (_p: unknown) => stream() },
      }).models.generateContentStream({ model: 'm', contents: [] });
      break;
    case 'bedrock':
      result = (
        await wrapBedrock({ send: async (_p: unknown) => ({ stream: stream() }) }).send(
          new ConverseStreamCommand({ modelId: 'm', messages: [] }),
        )
      ).stream;
      break;
    case 'vercel':
      result = (
        await rudderstackMiddleware().wrapStream!({
          model: { provider: 'openai', modelId: 'm' },
          params: { prompt: [] },
          doStream: async () => ({
            stream: new ReadableStream({
              start(c) {
                for (const part of parts) c.enqueue(part);
                c.close();
              },
            }),
          }),
        } as any)
      ).stream;
      break;
  }
  const delivered = [];
  for await (const part of result) delivered.push(part);
  return delivered;
}
const policies = [
  {
    name: 'text disabled in tool spans',
    captureContent: { default: false, spans: { toolCalls: true } },
    emitSpans: true,
  },
  { name: 'answer only', captureContent: { default: false, answerText: true }, emitSpans: false },
  { name: 'disabled', captureContent: false, emitSpans: false },
  {
    name: 'per-feature disabled',
    captureContent: { default: true, answerText: false, llmCalls: false, spans: false },
    emitSpans: true,
  },
  { name: 'calls only', captureContent: { default: false, llmCalls: true }, emitSpans: false },
  {
    name: 'spans only',
    captureContent: { default: false, spans: { messages: true } },
    emitSpans: true,
  },
] as const;
it.each(providers.flatMap((provider) => policies.map((policy) => ({ provider, policy }))))(
  'stream consumers $provider $policy.name',
  async ({ provider, policy }) => {
    const a = setup({ ...policy, emitLlmCalls: true, redact: false });
    const i = startInteraction({ userId: 'u' });
    let calls = 0;
    const value = {
      type: provider === 'anthropic' ? 'text_delta' : 'text-delta',
      content: 'HIDDEN_CANARY',
      text: 'HIDDEN_CANARY',
      delta: 'HIDDEN_CANARY',
      toJSON() {
        calls++;
        return {
          type:
            provider === 'anthropic'
              ? 'text_delta'
              : provider === 'responses'
                ? 'response.output_text.delta'
                : 'text-delta',
          text: 'visible',
          content: 'visible',
          delta: 'visible',
        };
      },
    };
    const parts = chunks(provider, value);
    const delivered = await i.run(() => consume(provider, parts));
    i.end();
    expect(delivered[0]).toBe(parts[0]);
    expect(calls).toBe(policy.name.includes('disabled') ? 0 : 1);
    if (!policy.name.includes('disabled'))
      expect(JSON.stringify(a.events)).not.toContain('HIDDEN_CANARY');
    if (policy.name === 'calls only')
      expect(a.one('ai_llm_response_received').properties.output_text).toBe('visible');
    if (policy.name === 'spans only')
      expect(JSON.stringify(spanAttributes(a)['gen_ai.output.messages'])).toContain('visible');
    expect(a.response().llm_call_count).toBe(1);
  },
);
it.each(providers)('stream serializers stop at capture cap: %s', async (provider) => {
  setup({ captureContent: true, emitLlmCalls: true, emitSpans: true });
  const i = startInteraction({ userId: 'u' });
  let calls = 0;
  const value = {
    type: provider === 'anthropic' ? 'text_delta' : 'text-delta',
    text: 'a',
    content: 'a',
    delta: 'a',
    toJSON() {
      calls++;
      return {
        type:
          provider === 'anthropic'
            ? 'text_delta'
            : provider === 'responses'
              ? 'response.output_text.delta'
              : 'text-delta',
        text: 'x'.repeat(MAX_MASKED_CODE_POINTS),
        content: 'x'.repeat(MAX_MASKED_CODE_POINTS),
        delta: 'x'.repeat(MAX_MASKED_CODE_POINTS),
      };
    },
  };
  const parts = chunks(provider, value);
  const later = chunks(provider, { ...value });
  await i.run(() => consume(provider, [parts[0], later[0], parts[1]]));
  i.end();
  expect(calls).toBe(1);
});
it('Responses request is captured at handoff', async () => {
  const a = setup({ captureContent: true, emitSpans: true, emitLlmCalls: true, redact: false });
  const i = startInteraction({ userId: 'u' });
  const input = [{ role: 'user', content: 'SENT' }];
  let release!: (v: any) => void;
  const client = wrapOpenAI({
    responses: {
      create: (_p: unknown) =>
        new Promise((resolve) => {
          release = resolve;
        }),
    },
  });
  const pending = i.run(() => client.responses.create({ model: 'm', input }));
  input[0]!.content = 'PRIVATE_ADDED';
  release({
    id: 'one',
    model: 'm',
    status: 'completed',
    output: [],
    usage: { input_tokens: 2, output_tokens: 1 },
  });
  await pending;
  i.end();
  expect(JSON.stringify(a.events)).toContain('SENT');
  expect(JSON.stringify(a.events)).not.toContain('PRIVATE_ADDED');
});
it('Google chat history is captured at handoff', async () => {
  const a = setup({ captureContent: true, emitSpans: true, emitLlmCalls: true, redact: false });
  const i = startInteraction({ userId: 'u' });
  const history = [{ role: 'user', parts: [{ text: 'SENT' }] }];
  let release!: (v: any) => void;
  const chat = {
    getHistory: () => history,
    sendMessage: (_p: unknown) =>
      new Promise((resolve) => {
        release = resolve;
      }),
  };
  const client = wrapGoogleGenAI({ chats: { create: () => chat } });
  const wrapped = client.chats.create();
  const pending = i.run(() => wrapped.sendMessage({ message: 'next' }));
  history[0]!.parts[0]!.text = 'PRIVATE_ADDED';
  release({
    responseId: 'one',
    modelVersion: 'm',
    candidates: [{ content: { parts: [] }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 1 },
  });
  await pending;
  i.end();
  expect(JSON.stringify(a.events)).toContain('SENT');
  expect(JSON.stringify(a.events)).not.toContain('PRIVATE_ADDED');
});
it('LangChain model-start input is captured at handoff', () => {
  const a = setup({ captureContent: true, emitSpans: true, emitLlmCalls: true, redact: false });
  const i = startInteraction({ userId: 'u' });
  const h = new RudderStackCallbackHandler();
  const input = { type: 'human', content: 'SENT' };
  i.run(() => {
    h.handleChatModelStart({ lc: 1, type: 'not_implemented', id: [] }, [[input]], 'run');
    input.content = 'PRIVATE_ADDED';
    h.handleLLMEnd(
      {
        generations: [[{ text: 'answer' }]],
        llmOutput: { tokenUsage: { promptTokens: 2, completionTokens: 1 } },
      },
      'run',
    );
  });
  i.end();
  expect(JSON.stringify(a.events)).toContain('SENT');
  expect(JSON.stringify(a.events)).not.toContain('PRIVATE_ADDED');
});
it.each(['anthropic', 'google', 'bedrock', 'vercel', 'responses'] as const)(
  'a failed response block preserves healthy sibling text: %s',
  async (provider) => {
    const a = setup({ captureContent: true, emitSpans: true, emitLlmCalls: true, redact: false });
    const i = startInteraction({ userId: 'u' });
    let calls = 0;
    const bad = {
      type: provider === 'responses' ? 'output_text' : 'text',
      text: 'HIDDEN_CANARY',
      toJSON() {
        calls++;
        throw Error('bad');
      },
    };
    const good = { type: provider === 'responses' ? 'output_text' : 'text', text: 'healthy' };
    const content = [bad, good];
    let result: any;
    await i.run(async () => {
      if (provider === 'anthropic')
        result = await wrapAnthropic({
          messages: {
            create: async (_p: unknown) => ({
              id: 'one',
              model: 'm',
              content,
              usage: { input_tokens: 2, output_tokens: 1 },
            }),
          },
        }).messages.create({ model: 'm', messages: [] });
      else if (provider === 'google')
        result = await wrapGoogleGenAI({
          models: {
            generateContent: async (_p: unknown) => ({
              responseId: 'one',
              modelVersion: 'm',
              candidates: [{ content: { parts: content } }],
              usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 1 },
            }),
          },
        }).models.generateContent({ model: 'm', contents: [] });
      else if (provider === 'bedrock')
        result = await wrapBedrock({
          send: async (_p: unknown) => ({
            output: { message: { content } },
            usage: { inputTokens: 2, outputTokens: 1 },
          }),
        }).send(new ConverseCommand({ modelId: 'm', messages: [] }));
      else if (provider === 'responses')
        result = await wrapOpenAI({
          responses: {
            create: async (_p: unknown) => ({
              id: 'one',
              model: 'm',
              status: 'completed',
              output: [{ type: 'message', content }],
              usage: { input_tokens: 2, output_tokens: 1 },
            }),
          },
        }).responses.create({ model: 'm', input: [] });
      else
        result = await rudderstackMiddleware().wrapGenerate!({
          model: { provider: 'openai', modelId: 'm' },
          params: { prompt: [] },
          doGenerate: async () => ({
            content,
            usage: { inputTokens: { total: 2 }, outputTokens: { total: 1 } },
          }),
        } as any);
    });
    i.end();
    expect(result).toBeDefined();
    expect(calls).toBe(1);
    expect(a.one('ai_llm_response_received').properties.output_text).toBe('healthy');
    expect(a.response().total_tokens).toBe(3);
    expect(JSON.stringify(a.events)).not.toContain('HIDDEN_CANARY');
  },
);
it('OpenAI Chat failed choice projection preserves healthy tool siblings', async () => {
  const a = setup({ captureContent: true, emitSpans: true, emitLlmCalls: true, redact: false });
  const i = startInteraction({ userId: 'u' });
  let calls = 0;
  const bad = {
    message: { content: 'HIDDEN_CANARY' },
    toJSON() {
      calls++;
      throw Error('bad');
    },
  };
  await i.run(() =>
    wrapOpenAI({
      chat: {
        completions: {
          create: async (_p: unknown) => ({
            id: 'one',
            model: 'm',
            choices: [
              bad,
              {
                message: {
                  tool_calls: [
                    { type: 'function', id: 't', function: { name: 'lookup', arguments: '{}' } },
                  ],
                },
              },
            ],
            usage: { prompt_tokens: 2, completion_tokens: 1 },
          }),
        },
      },
    }).chat.completions.create({ model: 'm', messages: [] }),
  );
  i.end();
  expect(calls).toBe(1);
  expect(a.one('ai_llm_response_received').properties.output_tool_calls).toEqual([
    { id: 't', name: 'lookup', arguments: {} },
  ]);
  expect(a.response().total_tokens).toBe(3);
});

it.each([5, 6, 7].flatMap((major) => [false, true].map((stream) => ({ major, stream }))))(
  'Vercel legacy span and report share output capture $major $stream',
  async ({ major, stream }) => {
    const sdk: any =
      major === 5
        ? await import('ai-v5')
        : major === 6
          ? await import('ai-v6')
          : await import('ai');
    const a = setup({ captureContent: true, emitSpans: true, emitLlmCalls: true, redact: false });
    const i = startInteraction({ userId: 'u' });
    let calls = 0;
    const value = {
      type: 'text',
      text: 'HIDDEN_CANARY',
      toJSON() {
        calls++;
        return { type: 'text', text: `capture-${calls}` };
      },
    };
    const usage =
      major === 5
        ? { inputTokens: 2, outputTokens: 1 }
        : { inputTokens: { total: 2 }, outputTokens: { total: 1 } };
    const stop = major === 5 ? 'stop' : { unified: 'stop' };
    const model = sdk.wrapLanguageModel({
      model: {
        specificationVersion: `v${major === 5 ? 2 : major === 6 ? 3 : 4}`,
        provider: 'openai',
        modelId: 'm',
        supportedUrls: {},
        doGenerate: async () => ({ content: [value], usage, finishReason: stop, warnings: [] }),
        doStream: async () => ({
          stream: new ReadableStream({
            start(c) {
              c.enqueue({
                type: 'text-delta',
                id: 't',
                textDelta: 'HIDDEN_CANARY',
                delta: 'HIDDEN_CANARY',
                toJSON() {
                  calls++;
                  return {
                    type: 'text-delta',
                    delta: `capture-${calls}`,
                    textDelta: `capture-${calls}`,
                  };
                },
              });
              c.enqueue({ type: 'finish', usage, finishReason: stop });
              c.close();
            },
          }),
        }),
      },
      middleware: rudderstackMiddleware(),
    });
    await i.run(async () => {
      if (stream) {
        for await (const _ of (await model.doStream({ prompt: [] })).stream) {
          // Consume the provider's original chunks.
        }
      } else await model.doGenerate({ prompt: [] });
    });
    i.end();
    expect(calls).toBe(1);
    expect(a.one('ai_llm_response_received').properties.output_text).toBe('capture-1');
    expect(JSON.stringify(spanAttributes(a)['gen_ai.output.messages'])).toContain('capture-1');
    expect(JSON.stringify(a.events)).not.toContain('HIDDEN_CANARY');
  },
);

import { RudderStackAdkPlugin } from '../src/google-adk/index.ts';
it('ADK before-model input is captured at handoff', async () => {
  const a = setup({ captureContent: true, emitLlmCalls: true, redact: false });
  const i = startInteraction({ userId: 'u' });
  const plugin = new RudderStackAdkPlugin();
  const request = { model: 'm', contents: [{ role: 'user', parts: [{ text: 'SENT' }] }] };
  const invocationContext = {
    invocationId: 'run',
    userId: 'u',
    session: { id: 'session' },
    runConfig: {},
  };
  const callbackContext = {
    invocationId: 'run',
    invocationContext,
    eventActions: {},
    agentName: 'agent',
  };
  await i.run(async () => {
    await plugin.beforeRunCallback({ invocationContext } as any);
    await plugin.beforeModelCallback({ callbackContext, llmRequest: request } as any);
    request.contents[0]!.parts[0]!.text = 'PRIVATE_ADDED';
    await plugin.afterModelCallback({
      callbackContext,
      llmResponse: {
        content: { role: 'model', parts: [{ text: 'answer' }] },
        usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 1 },
      },
    } as any);
  });
  i.end();
  expect(JSON.stringify(a.events)).toContain('SENT');
  expect(JSON.stringify(a.events)).not.toContain('PRIVATE_ADDED');
});
it.each(['openai', 'vercel'] as const)(
  'request and response aliases serialize once: %s',
  async (provider) => {
    const a = setup({ captureContent: true, emitSpans: true, emitLlmCalls: true, redact: false });
    const i = startInteraction({ userId: 'u' });
    let calls = 0;
    const value = {
      role: 'user',
      type: 'text',
      content: 'private',
      text: 'private',
      toJSON() {
        calls++;
        return { role: 'user', type: 'text', content: 'visible', text: 'visible' };
      },
    };
    await i.run(async () => {
      if (provider === 'openai')
        await wrapOpenAI({
          chat: {
            completions: {
              create: async (_p: unknown) => ({
                id: 'one',
                model: 'm',
                choices: [{ message: value }],
                usage: { prompt_tokens: 2, completion_tokens: 1 },
              }),
            },
          },
        }).chat.completions.create({ model: 'm', messages: [value] });
      else
        await rudderstackMiddleware().wrapGenerate!({
          model: { provider: 'openai', modelId: 'm' },
          params: { prompt: [{ role: 'user', content: [value] }] },
          doGenerate: async () => ({
            content: [value],
            usage: { inputTokens: { total: 2 }, outputTokens: { total: 1 } },
          }),
        } as any);
    });
    i.end();
    expect(calls).toBe(1);
    expect(a.one('ai_llm_response_received').properties.output_text).toBe('visible');
  },
);

it('ADK failed response part preserves healthy text and accounting', async () => {
  const a = setup({ captureContent: true, emitLlmCalls: true, redact: false });
  const i = startInteraction({ userId: 'u' });
  const plugin = new RudderStackAdkPlugin();
  let calls = 0;
  const invocationContext = {
    invocationId: 'run',
    userId: 'u',
    session: { id: 'session' },
    runConfig: {},
  };
  const callbackContext = {
    invocationId: 'run',
    invocationContext,
    eventActions: {},
    agentName: 'agent',
  };
  await i.run(async () => {
    await plugin.beforeRunCallback({ invocationContext } as any);
    await plugin.beforeModelCallback({
      callbackContext,
      llmRequest: { model: 'm', contents: [] },
    } as any);
    await plugin.afterModelCallback({
      callbackContext,
      llmResponse: {
        content: {
          role: 'model',
          parts: [
            {
              text: 'HIDDEN_CANARY',
              toJSON() {
                calls++;
                throw Error('bad');
              },
            },
            { text: 'healthy' },
          ],
        },
        usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 1 },
      },
    } as any);
  });
  i.end();
  expect(calls).toBe(1);
  expect(a.one('ai_llm_response_received').properties.output_text).toBe('healthy');
  expect(a.response().total_tokens).toBe(3);
});

import { frameworkFixture } from './serializer-capture-framework-driver.ts';
it.each(['langchain', 'mastra', 'openai_agents', 'claude_agent'])(
  'framework projection isolates failed argument: %s',
  async (framework) => {
    const a = setup({ captureContent: true, emitLlmCalls: true, redact: false });
    const i = startInteraction({ userId: 'u' });
    const value = {
      bad: {
        toJSON() {
          throw Error('bad');
        },
      },
      good: 'healthy',
    };
    await frameworkFixture({ setup: { framework } } as any, value, i);
    i.end();
    const call = a.one('ai_llm_response_received').properties;
    expect((call.output_tool_calls as any)[0].arguments).toEqual({ bad: null, good: 'healthy' });
    expect(a.response().llm_call_count).toBe(1);
    if (framework !== 'langchain') expect(a.response().total_tokens).toBe(3);
  },
);
