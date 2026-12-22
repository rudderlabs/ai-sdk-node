/* eslint-disable @typescript-eslint/no-explicit-any -- hostile serializers and provider wire shapes */
import { expect, it, vi } from 'vitest';
import { startInteraction } from '../src/index.ts';
import { beginWrapperSpan } from '../src/core/span.ts';
import { withCallDetails } from '../src/core/interaction.ts';
import { wrapAnthropic } from '../src/anthropic/index.ts';
import { wrapGoogleGenAI } from '../src/google-genai/index.ts';
import { wrapBedrock } from '../src/bedrock/index.ts';
import { RudderStackAdkPlugin } from '../src/google-adk/index.ts';
import { rudderstackMiddleware } from '../src/vercel-ai-sdk/index.ts';
import { ConverseCommand } from '@aws-sdk/client-bedrock-runtime';
import { setup } from './helpers.ts';
import { spanAttributes } from './serializer-capture-driver.ts';

it.each(
  [false, true].flatMap((emitSpans) =>
    ['inputMessages', 'outputText', 'outputToolCalls'].map((field) => ({ emitSpans, field })),
  ),
)(
  'failed non-nullable call root is omitted and every event validates $field $emitSpans',
  ({ emitSpans, field }) => {
    const a = setup({ captureContent: true, emitLlmCalls: true, emitSpans });
    const i = startInteraction({ userId: 'u' });
    const bad = {
      toJSON() {
        throw Error('bad');
      },
    };
    withCallDetails(
      { wrapperSpan: beginWrapperSpan(i, Date.now(), { provider: 'openai', model: 'm' }) },
      () => i.recordCall({ provider: 'openai', model: 'm', [field]: bad }),
    );
    i.end();
    const key = {
      inputMessages: 'input_messages',
      outputText: 'output_text',
      outputToolCalls: 'output_tool_calls',
    }[field]!;
    expect(a.one('ai_llm_response_received').properties).not.toHaveProperty(key);
    expect(a.invalid()).toEqual([]);
  },
);

it.each(['throw', 'null', 'scalar', 'array', 'getter'])(
  'failed custom Mapping root keeps declared tool event: %s',
  (kind) => {
    const a = setup({
      eventRules: {
        tools: {
          lookup: {
            event: 'lookup_done',
            properties: () => {
              const bag = new Map([['secret', 'HIDDEN_CANARY']]);
              Object.defineProperty(
                bag,
                'toJSON',
                kind === 'getter'
                  ? {
                      get() {
                        throw Error('bad');
                      },
                    }
                  : {
                      value() {
                        if (kind === 'throw') throw Error('bad');
                        return kind === 'null' ? null : kind === 'array' ? [] : 'scalar';
                      },
                    },
              );
              return bag as any;
            },
          },
        },
      },
    });
    const i = startInteraction({ userId: 'u' });
    i.recordToolCall(1, [{ name: 'lookup', result: 'done', error: false }]);
    i.end();
    expect(a.one('lookup_done').properties.tool_status).toBe('success');
    expect(JSON.stringify(a.events)).not.toContain('HIDDEN_CANARY');
  },
);

it.each([false, true])(
  'shared arguments and results keep base sizing but serialize live for each rule (paused=%s)',
  (paused) => {
    let calls = 0;
    const child = {
      toJSON() {
        return { text: `capture-${++calls}` };
      },
    };
    const value = { child };
    const a = setup({
      captureContent: true,
      redact: false,
      eventRules: {
        tools: {
          lookup: {
            event: 'lookup_done',
            properties: (args: any, result: any) => {
              expect(args).toBe(value);
              expect(result).toBe(value);
              return { child: result.child };
            },
          },
        },
      },
    });
    const i = startInteraction({ userId: 'u' });
    if (paused) i.pause();
    i.recordToolCall(2, [
      { id: 'a', name: 'lookup', args: value, result: value },
      { id: 'b', name: 'lookup', args: value, result: value },
    ]);
    i.end();
    expect(calls).toBe(3);
    expect(a.named('lookup_done').map(({ properties }) => properties)).toMatchObject([
      { child: { text: 'capture-2' }, result_size_bytes: 30 },
      { child: { text: 'capture-3' }, result_size_bytes: 30 },
    ]);
  },
);
it('a delayed rule serializes a live descendant instead of its detached capture', () => {
  let calls = 0;
  const child = {
    toJSON() {
      return { text: `capture-${++calls}` };
    },
  };
  const a = setup({
    redact: false,
    eventRules: {
      tools: {
        lookup: { event: 'lookup_done', properties: (args: any) => ({ child: args.child }) },
      },
    },
  });
  const i = startInteraction({ userId: 'u' });
  const args = { child };
  i.recordToolCall(1, [{ id: 'a', name: 'lookup', args }]);
  i.recordToolResult('a', { result: 'done', error: false });
  i.end();
  expect(calls).toBe(2);
  expect(a.one('lookup_done').properties.child).toEqual({ text: 'capture-2' });
});

it.each(
  ['anthropic', 'bedrock', 'google', 'adk', 'vercel'].flatMap((provider) =>
    ['block', 'inner'].map((site) => ({ provider, site })),
  ),
)(
  'serialized tool projection protects call and span $provider $site',
  async ({ provider, site }) => {
    const a = setup({ captureContent: true, emitLlmCalls: true, emitSpans: true, redact: false });
    const i = startInteraction({ userId: 'u' });
    const original: any = { secret: 'HIDDEN_CANARY' };
    let calls = 0;
    const inner: any =
      provider === 'bedrock'
        ? { name: 'lookup', input: original }
        : ['google', 'adk'].includes(provider)
          ? { name: 'lookup', args: original }
          : { secret: 'HIDDEN_CANARY' };
    const block: any =
      provider === 'anthropic'
        ? { type: 'tool_use', id: 't', name: 'lookup', input: original }
        : provider === 'bedrock'
          ? { toolUse: inner }
          : ['google', 'adk'].includes(provider)
            ? { functionCall: inner }
            : { type: 'tool-call', toolCallId: 't', toolName: 'lookup', input: original };
    const publicInner =
      provider === 'bedrock'
        ? { name: 'lookup', input: { public: 'visible' } }
        : ['google', 'adk'].includes(provider)
          ? { name: 'lookup', args: { public: 'visible' } }
          : { public: 'visible' };
    if (site === 'inner') {
      (provider === 'anthropic' || provider === 'vercel' ? original : inner).toJSON = () => {
        calls++;
        return publicInner;
      };
    } else
      block.toJSON = () => {
        calls++;
        return provider === 'anthropic'
          ? { ...block, toJSON: undefined, input: { public: 'visible' } }
          : provider === 'bedrock'
            ? { toolUse: publicInner }
            : ['google', 'adk'].includes(provider)
              ? { functionCall: publicInner }
              : { ...block, toJSON: undefined, input: { public: 'visible' } };
      };
    await i.run(async () => {
      if (provider === 'anthropic')
        await wrapAnthropic({
          messages: {
            create: async (_p: unknown) => ({
              id: 'one',
              model: 'm',
              content: [block],
              usage: { input_tokens: 2, output_tokens: 1 },
            }),
          },
        }).messages.create({ model: 'm', messages: [] });
      else if (provider === 'bedrock')
        await wrapBedrock({
          send: async (_p: unknown) => ({
            output: { message: { content: [block] } },
            usage: { inputTokens: 2, outputTokens: 1 },
          }),
        }).send(new ConverseCommand({ modelId: 'm', messages: [] }));
      else if (provider === 'google')
        await wrapGoogleGenAI({
          models: {
            generateContent: async (_p: unknown) => ({
              candidates: [{ content: { parts: [block] } }],
              usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 1 },
            }),
          },
        }).models.generateContent({ model: 'm', contents: [] });
      else if (provider === 'vercel')
        await rudderstackMiddleware().wrapGenerate!({
          model: { provider: 'openai', modelId: 'm' },
          params: { prompt: [] },
          doGenerate: async () => ({
            content: [block],
            usage: { inputTokens: { total: 2 }, outputTokens: { total: 1 } },
          }),
        } as any);
      else {
        const plugin = new RudderStackAdkPlugin();
        const invocationContext: any = {
          invocationId: 'run',
          userId: 'u',
          session: { id: 's' },
          runConfig: {},
        };
        const callbackContext: any = {
          invocationId: 'run',
          invocationContext,
          eventActions: {},
          agentName: 'agent',
        };
        await plugin.beforeRunCallback({ invocationContext });
        await plugin.beforeModelCallback({
          callbackContext,
          llmRequest: { model: 'm', contents: [] },
        } as any);
        await plugin.afterModelCallback({
          callbackContext,
          llmResponse: {
            content: { role: 'model', parts: [block] },
            usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 1 },
          },
        });
      }
    });
    i.end();
    // Only the Anthropic and Vercel blocks carry a tool-call ID.
    const id = provider === 'anthropic' || provider === 'vercel' ? { id: 't' } : {};
    expect(a.one('ai_llm_response_received').properties.output_tool_calls).toEqual([
      { ...id, name: 'lookup', arguments: { public: 'visible' } },
    ]);
    expect(JSON.stringify(a.events)).not.toContain('HIDDEN_CANARY');
    expect(calls).toBe(1); // Native tool admission has no consumer of its own: one report.
    if (provider !== 'adk') expect(JSON.stringify(spanAttributes(a))).toContain('visible');
  },
);

it.each(
  ['generation', 'response'].flatMap((type) =>
    [false, true].map((emitSpans) => ({ type, emitSpans })),
  ),
)(
  'Agents retains generation content and response prompt $type $emitSpans',
  async ({ type, emitSpans }) => {
    const { Agent, Runner } = await import('@openai/agents');
    const { RudderStackAgentsTraceProcessor, trackedRun } =
      await import('../src/openai-agents/index.ts');
    const processor = new RudderStackAgentsTraceProcessor();
    const runner = new Runner({ modelProvider: { getModel: async () => ({}) as never } });
    const a = setup({ captureContent: true, emitLlmCalls: true, emitSpans, redact: false });
    const i = startInteraction({ userId: 'u' });
    const raw =
      type === 'generation'
        ? {
            choices: [
              {
                message: {
                  content: 'answer',
                  tool_calls: [
                    {
                      type: 'function',
                      id: 't',
                      function: { name: 'lookup', arguments: '{"public":"visible"}' },
                    },
                  ],
                },
              },
            ],
            usage: { input_tokens: 2, output_tokens: 1 },
          }
        : {
            id: 'one',
            output: [
              { type: 'message', content: [{ type: 'output_text', text: 'answer' }] },
              {
                type: 'function_call',
                call_id: 't',
                name: 'lookup',
                arguments: '{"public":"visible"}',
              },
            ],
            usage: { input_tokens: 2, output_tokens: 1 },
          };
    const spy = vi.spyOn(runner, 'run').mockImplementation(async () => {
      const span: any = {
        traceId: 'trace',
        spanId: 'span',
        parentId: null,
        spanData:
          type === 'generation'
            ? {
                type,
                input: [
                  { role: 'system', content: 'SYSTEM' },
                  { role: 'user', content: 'hello' },
                ],
                output: [raw],
                model: 'm',
                usage: raw.usage,
              }
            : { type, _input: [{ role: 'user', content: 'hello' }], _response: raw },
        startedAt: new Date().toISOString(),
        endedAt: new Date().toISOString(),
      };
      await processor.onSpanStart(span);
      await processor.onSpanEnd(span);
      return { rawResponses: [], newItems: [], finalOutput: 'answer' } as never;
    });
    try {
      await i.run(() =>
        trackedRun(
          runner,
          new Agent({ name: 'agent', model: 'm', instructions: 'SYSTEM' }),
          'hello',
          {},
          { userId: 'u' },
        ),
      );
      i.end();
      expect(a.one('ai_llm_response_received').properties).toMatchObject({
        output_text: 'answer',
        output_tool_calls: [{ name: 'lookup', arguments: { public: 'visible' } }],
        input_messages: [
          { role: 'system', parts: [{ type: 'text', content: 'SYSTEM' }] },
          { role: 'user', parts: [{ type: 'text', content: 'hello' }] },
        ],
      });
    } finally {
      spy.mockRestore();
      await processor.shutdown();
    }
  },
);

import { wrapOpenAI } from '../src/openai/index.ts';
import { ConverseStreamCommand } from '@aws-sdk/client-bedrock-runtime';
it.each(
  ['openai', 'anthropic', 'bedrock', 'google', 'vercel'].flatMap((provider) =>
    [false, true].map((failed) => ({ provider, failed })),
  ),
)(
  'streamed tool serializers protect content on completion and error $provider $failed',
  async ({ provider, failed }) => {
    const a = setup({ captureContent: true, emitLlmCalls: true, emitSpans: true, redact: false });
    const i = startInteraction({ userId: 'u' });
    let n = 0;
    const hidden = '{"secret":"HIDDEN_CANARY"}',
      visible = '{"public":"visible"}';
    const block: any =
      provider === 'openai'
        ? {
            tool_calls: [
              {
                index: 0,
                id: 't',
                type: 'function',
                function: { name: 'lookup', arguments: hidden },
              },
            ],
          }
        : provider === 'anthropic'
          ? { type: 'tool_use', id: 't', name: 'lookup', input: { secret: 'HIDDEN_CANARY' } }
          : provider === 'bedrock'
            ? { toolUse: { input: hidden } }
            : provider === 'google'
              ? { functionCall: { id: 't', name: 'lookup', args: { secret: 'HIDDEN_CANARY' } } }
              : {
                  type: 'tool-call',
                  toolCallId: 't',
                  toolName: 'lookup',
                  input: { secret: 'HIDDEN_CANARY' },
                };
    block.toJSON = () => {
      n++;
      return provider === 'openai'
        ? {
            tool_calls: [
              {
                index: 0,
                id: 't',
                type: 'function',
                function: { name: 'lookup', arguments: visible },
              },
            ],
          }
        : provider === 'anthropic'
          ? { type: 'tool_use', id: 't', name: 'lookup', input: { public: 'visible' } }
          : provider === 'bedrock'
            ? { toolUse: { input: visible } }
            : provider === 'google'
              ? { functionCall: { id: 't', name: 'lookup', args: { public: 'visible' } } }
              : {
                  type: 'tool-call',
                  toolCallId: 't',
                  toolName: 'lookup',
                  input: { public: 'visible' },
                };
    };
    const parts: any[] =
      provider === 'openai'
        ? [
            { id: 'one', model: 'm', choices: [{ delta: block }] },
            {
              choices: [{ delta: {}, finish_reason: 'stop' }],
              usage: { prompt_tokens: 2, completion_tokens: 1 },
            },
          ]
        : provider === 'anthropic'
          ? [
              { type: 'content_block_start', index: 0, content_block: block },
              { type: 'message_stop' },
            ]
          : provider === 'bedrock'
            ? [
                {
                  contentBlockStart: {
                    contentBlockIndex: 0,
                    start: { toolUse: { toolUseId: 't', name: 'lookup' } },
                  },
                },
                { contentBlockDelta: { contentBlockIndex: 0, delta: block } },
                { messageStop: { stopReason: 'tool_use' } },
              ]
            : provider === 'google'
              ? [
                  { candidates: [{ content: { parts: [block] } }] },
                  { candidates: [{ content: { parts: [] }, finishReason: 'STOP' }] },
                ]
              : [
                  block,
                  {
                    type: 'finish',
                    finishReason: { unified: 'tool-calls' },
                    usage: { inputTokens: { total: 2 }, outputTokens: { total: 1 } },
                  },
                ];
    const error = Error('provider failed');
    async function* stream() {
      yield* failed ? parts.slice(0, -1) : parts;
      if (failed) throw error;
    }
    await i.run(async () => {
      let result: any;
      if (provider === 'openai')
        result = await wrapOpenAI({
          chat: { completions: { create: async (_p: unknown) => stream() } },
        }).chat.completions.create({ model: 'm', messages: [], stream: true });
      else if (provider === 'anthropic')
        result = await wrapAnthropic({
          messages: { create: async (_p: unknown) => stream() },
        }).messages.create({ model: 'm', messages: [], stream: true });
      else if (provider === 'bedrock')
        result = (
          await wrapBedrock({ send: async (_p: unknown) => ({ stream: stream() }) }).send(
            new ConverseStreamCommand({ modelId: 'm', messages: [] }),
          )
        ).stream;
      else if (provider === 'google')
        result = await wrapGoogleGenAI({
          models: { generateContentStream: async (_p: unknown) => stream() },
        }).models.generateContentStream({ model: 'm', contents: [] });
      else
        result = (
          await rudderstackMiddleware().wrapStream!({
            model: { provider: 'openai', modelId: 'm' },
            params: { prompt: [] },
            doStream: async () => ({
              stream: new ReadableStream({
                start(c) {
                  for (const p of failed ? parts.slice(0, -1) : parts) c.enqueue(p);
                  if (failed) c.enqueue({ type: 'error', error });
                  c.close();
                },
              }),
            }),
          } as any)
        ).stream;
      const received: any[] = [];
      try {
        for await (const p of result) received.push(p);
      } catch (err) {
        expect(err).toBe(error);
      }
      expect(received[0]).toBe(parts[0]);
    });
    i.end();
    expect(n).toBe(1);
    expect(a.one('ai_llm_response_received').properties.output_tool_calls).toEqual([
      { id: 't', name: 'lookup', arguments: { public: 'visible' } },
    ]);
    expect(JSON.stringify(a.events)).not.toContain('HIDDEN_CANARY');
  },
);
