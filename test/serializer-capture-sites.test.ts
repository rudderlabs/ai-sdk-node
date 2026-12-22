import { generateText, wrapLanguageModel } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { rudderstackMiddleware } from '../src/vercel-ai-sdk/index.ts';
import { expect, it } from 'vitest';
import { startInteraction } from '../src/index.ts';
import { wrapOpenAI } from '../src/openai/index.ts';
import { setup } from './helpers.ts';
import { withCallDetails } from '../src/core/interaction.ts';
import { beginWrapperSpan } from '../src/core/span.ts';
import { spanAttributes } from './serializer-capture-driver.ts';

it.each(
  [false, true].flatMap((emitSpans) =>
    ['tool call', 'tool result', 'combined result', 'provider tool history', 'tracing report'].map(
      (report) => ({ emitSpans, report }),
    ),
  ),
)(
  'skips unused serializers for $report with capture off (spans=$emitSpans)',
  async ({ emitSpans, report }) => {
    const a = setup({ captureContent: false, emitLlmCalls: true, emitSpans });
    let calls = 0;
    const value = {
      toJSON() {
        calls++;
        return { public: 'visible' };
      },
    };
    const i = startInteraction({ userId: 'u' });
    if (report === 'tool call') i.recordToolCall(1, [{ id: 't', name: 'lookup', args: value }]);
    if (report === 'tool result') {
      i.recordToolCall(1, [{ id: 't', name: 'lookup' }]);
      i.recordToolResult('t', { result: value, error: false });
    }
    if (report === 'combined result')
      i.recordToolCall(1, [{ id: 't', name: 'lookup', args: value, result: value }]);
    if (report === 'provider tool history') {
      const client = wrapOpenAI({
        chat: {
          completions: {
            create: async (_params: unknown) => ({
              id: 'one',
              model: 'm',
              choices: [
                {
                  message: {
                    role: 'assistant',
                    content: null,
                    tool_calls: [
                      {
                        id: 'provider',
                        type: 'function',
                        function: { name: 'lookup', arguments: value },
                      },
                    ],
                  },
                  finish_reason: 'tool_calls',
                },
              ],
              usage: { prompt_tokens: 2, completion_tokens: 1 },
            }),
          },
        },
      });
      await i.run(() =>
        client.chat.completions.create({
          model: 'm',
          messages: [
            {
              role: 'assistant',
              tool_calls: [
                { id: 'history', type: 'function', function: { name: 'lookup', arguments: value } },
              ],
            },
            { role: 'tool', tool_call_id: 'history', content: value },
          ],
        }),
      );
    }
    if (report === 'tracing report')
      i.recordCall({
        integration: 'tracing',
        provider: 'openai',
        model: 'm',
        inputMessages: [{ role: 'tool', parts: [{ type: 'tool_call_response', response: value }] }],
        outputToolCalls: [{ name: 'lookup', arguments: value }],
      });
    expect(calls).toBe(0);
    i.end();
    expect(calls).toBe(0);
    expect(a.response().tool_call_count).toBe(report === 'tracing report' ? 0 : 1);
  },
);

it.each([false, true])(
  'retains null for failed root arguments in call content and wrapper spans (spans=%s)',
  (emitSpans) => {
    const a = setup({ captureContent: true, emitLlmCalls: true, emitSpans, redact: false });
    const i = startInteraction({ userId: 'u' });
    let calls = 0;
    const value = {
      secret: 'HIDDEN_CANARY',
      toJSON() {
        calls++;
        throw new Error('failed');
      },
    };
    const wrapper = beginWrapperSpan(i, Date.now(), { provider: 'openai', model: 'm' });
    withCallDetails({ wrapperSpan: wrapper }, () =>
      i.recordCall({
        provider: 'openai',
        model: 'm',
        inputMessages: [
          { role: 'assistant', parts: [{ type: 'tool_call', name: 'lookup', arguments: value }] },
        ],
        outputToolCalls: [{ name: 'lookup', arguments: value }],
      }),
    );
    i.end();
    expect(calls).toBe(1);
    const content = a.one('ai_llm_response_received').properties;
    expect(content.output_tool_calls).toEqual([{ name: 'lookup', arguments: null }]);
    expect(content.input_messages).toEqual([
      { role: 'assistant', parts: [{ type: 'tool_call', name: 'lookup', arguments: null }] },
    ]);
    if (emitSpans) {
      const attributes = spanAttributes(a) as Record<string, unknown>;
      expect(attributes['gen_ai.input.messages']).toEqual(content.input_messages);
      expect(attributes['gen_ai.output.messages']).toEqual([
        { role: 'assistant', parts: [{ type: 'tool_call', name: 'lookup', arguments: null }] },
      ]);
    }
    expect(JSON.stringify(a.events)).not.toContain('HIDDEN_CANARY');
  },
);

it('keeps the tool-call ID in output_tool_calls and the wrapper span output', () => {
  const a = setup({ captureContent: true, emitLlmCalls: true, emitSpans: true, redact: false });
  const i = startInteraction({ userId: 'u' });
  const wrapper = beginWrapperSpan(i, Date.now(), { provider: 'openai', model: 'm' });
  withCallDetails({ wrapperSpan: wrapper }, () =>
    i.recordCall({
      provider: 'openai',
      model: 'm',
      outputToolCalls: [{ id: 't1', name: 'lookup', arguments: { order: 7 } }],
    }),
  );
  i.end();
  const call = { id: 't1', name: 'lookup', arguments: { order: 7 } };
  expect(a.one('ai_llm_response_received').properties.output_tool_calls).toEqual([call]);
  expect((spanAttributes(a) as Record<string, unknown>)['gen_ai.output.messages']).toEqual([
    { role: 'assistant', parts: [{ type: 'tool_call', ...call }] },
  ]);
});

it.each(['', 'call_other'])(
  "keeps a streamed tool call's first ID, as tool_call_id, when a later chunk sends %j",
  async (laterId) => {
    const a = setup({ captureContent: true, emitLlmCalls: true, redact: false });
    const delta = (tool: Record<string, unknown>) => ({
      id: 'r',
      model: 'm',
      choices: [{ index: 0, delta: { tool_calls: [{ index: 0, ...tool }] } }],
    });
    const chunks = [
      delta({ id: 'call_9', type: 'function', function: { name: 'lookup', arguments: '{"a"' } }),
      delta({ id: laterId, function: { arguments: ':1}' } }),
      { id: 'r', model: 'm', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
    ];
    const client = {
      chat: {
        completions: {
          create: async (_params: unknown) => ({
            async *[Symbol.asyncIterator]() {
              yield* chunks;
            },
          }),
        },
      },
    };
    const i = startInteraction({ userId: 'u' });
    await i.run(async () => {
      const stream = await wrapOpenAI(client).chat.completions.create({
        model: 'm',
        messages: [],
        stream: true,
      });
      for await (const _chunk of stream);
    });
    i.end();
    expect(a.one('ai_llm_response_received').properties.output_tool_calls).toEqual([
      { id: 'call_9', name: 'lookup', arguments: { a: 1 } },
    ]);
  },
);

it('projects request message serializers at provider handoff, without changing app inputs', async () => {
  const a = setup({ captureContent: true, emitLlmCalls: true, emitSpans: true, redact: false });
  const i = startInteraction({ userId: 'u' });
  let count = 0;
  const input = {
    role: 'user',
    content: 'HIDDEN_CANARY',
    toJSON() {
      count++;
      return { role: 'user', content: 'visible' };
    },
  };
  const request = { model: 'm', messages: [input] };
  const client = wrapOpenAI({
    chat: {
      completions: {
        create: async (params: unknown) => {
          expect(params).toBe(request);
          expect(count).toBe(1);
          return {
            id: 'one',
            model: 'm',
            choices: [{ message: { role: 'assistant', content: 'answer' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 2, completion_tokens: 1 },
          };
        },
      },
    },
  });
  await i.run(() => client.chat.completions.create(request));
  input.content = 'changed';
  i.end();
  expect(JSON.stringify(a.events)).not.toContain('HIDDEN_CANARY');
  expect(count).toBe(1);
  expect(a.one('ai_llm_response_received').properties.input_messages).toEqual([
    { role: 'user', parts: [{ type: 'text', content: 'visible' }] },
  ]);
});
it('tool size and rule-returned properties share the result pass, keeping original rule inputs', () => {
  let calls = 0;
  const result = {
    secret: 'HIDDEN_CANARY',
    toJSON() {
      calls++;
      return { public: `capture-${calls}` };
    },
  };
  const a = setup({
    captureContent: true,
    redact: false,
    eventRules: {
      tools: {
        lookup: {
          event: 'looked_up',
          properties: (_args, value) => {
            expect(value).toBe(result);
            return { value };
          },
        },
      },
    },
  });
  const i = startInteraction({ userId: 'u' });
  i.recordToolCall(1, [{ id: 't', name: 'lookup' }]);
  i.recordToolResult('t', { result, error: false });
  i.end();
  expect(calls).toBe(1);
  expect(a.one('looked_up').properties).toMatchObject({
    value: { public: 'capture-1' },
    result_size_bytes: 22,
  });
});
it('captures a rule-returned object through its own serializer before guarding its properties', () => {
  let calls = 0;
  const a = setup({
    captureContent: true,
    eventRules: {
      tools: {
        lookup: {
          event: 'looked_up',
          properties: () => ({
            secret: 'HIDDEN_CANARY',
            toJSON() {
              calls++;
              return { public: 'visible' };
            },
          }),
        },
      },
    },
  });
  const i = startInteraction({ userId: 'u' });
  i.recordToolCall(1, [{ id: 't', name: 'lookup' }]);
  i.recordToolResult('t', { result: 'done', error: false });
  i.end();
  expect(calls).toBe(1);
  expect(a.one('looked_up').properties.public).toBe('visible');
  expect(JSON.stringify(a.events)).not.toContain('HIDDEN_CANARY');
});

it('Vercel provider-executed tool result keeps class shape for rule callbacks', async () => {
  class ToolResult {
    order = 'order-1';
    getOrder() {
      return this.order;
    }
    toJSON() {
      return { order: this.order };
    }
  }
  const original = new ToolResult();
  let received;
  const a = setup({
    captureContent: true,
    emitLlmCalls: true,
    eventRules: {
      tools: {
        lookup: {
          event: 'lookup_done',
          when: (_args, result) => {
            received = result;
            return result instanceof ToolResult;
          },
          properties: (_args, result) => ({ order: result.getOrder() }),
        },
      },
    },
  });
  const i = startInteraction({ userId: 'u' });
  const model = wrapLanguageModel({
    model: new MockLanguageModelV4({
      doGenerate: async () => ({
        content: [
          {
            type: 'tool-call',
            toolCallId: 't',
            toolName: 'lookup',
            input: '{}',
            providerExecuted: true as const,
          },
          {
            type: 'tool-result',
            toolCallId: 't',
            toolName: 'lookup',
            result: original as never,
            providerExecuted: true as const,
          },
        ],
        finishReason: { unified: 'stop', raw: 'stop' },
        usage: {
          inputTokens: { total: 2, noCache: 2, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 1, text: 1, reasoning: 0 },
        },
        warnings: [],
      }),
    }),
    middleware: rudderstackMiddleware(),
  });
  await i.run(() => generateText({ model, prompt: 'hello' }));
  i.end();
  expect(received).toBe(original);
  expect(a.named('lookup_done')).toHaveLength(1);
});
it('LangChain spans reuse the request capture, and output projection honors the message serializer', async () => {
  const { RudderStackCallbackHandler } = await import('../src/langchain/index.ts');
  const a = setup({ captureContent: true, emitLlmCalls: true, emitSpans: true, redact: false });
  const i = startInteraction({ userId: 'u' });
  let inputCalls = 0;
  let outputCalls = 0;
  const input = {
    type: 'human',
    content: 'HIDDEN_CANARY',
    toJSON() {
      inputCalls++;
      return { type: 'human', content: 'visible' };
    },
  };
  const output = {
    tool_calls: [{ name: 'lookup', args: { secret: 'HIDDEN_CANARY' } }],
    toJSON() {
      outputCalls++;
      return { tool_calls: [{ name: 'lookup', args: { public: 'visible' } }] };
    },
  };
  const handler = new RudderStackCallbackHandler();
  i.run(() => {
    handler.handleChatModelStart(
      { lc: 1, type: 'constructor', id: [], kwargs: {} },
      [[input]],
      'run',
    );
    handler.handleLLMEnd({ generations: [[{ text: 'answer', message: output }]] } as never, 'run');
  });
  i.end();
  expect(inputCalls).toBe(1);
  expect(outputCalls).toBe(1);
  expect(JSON.stringify(a.events)).not.toContain('HIDDEN_CANARY');
});
