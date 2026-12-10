/* eslint-disable @typescript-eslint/no-explicit-any, no-empty -- mutating app objects and untyped framework events */
import { Agent, Runner } from '@openai/agents';
import { ToolMessage } from '@langchain/core/messages';
import { SpanType, TracingEventType } from '@mastra/core/observability';
import { expect, it, vi } from 'vitest';
import { startInteraction } from '../src/index.ts';
import { trackMessages } from '../src/claude-agent-sdk/index.ts';
import { RudderStackCallbackHandler } from '../src/langchain/index.ts';
import { RudderStackExporter } from '../src/mastra/index.ts';
import { wrapOpenAI } from '../src/openai/index.ts';
import { RudderStackAgentsTraceProcessor, trackedRun } from '../src/openai-agents/index.ts';
import { rudderstackMiddleware } from '../src/vercel-ai-sdk/index.ts';
import { setup } from './helpers.ts';

const spanJson = (a: ReturnType<typeof setup>) =>
  JSON.stringify(a.named('ai_otel_span').map((e: any) => e.properties.otlp));
const CANARY = 'HIDDEN_CANARY';

// Failed Responses stream: a function_call item's serializer still hides its arguments.
it.each(['error', 'cancel'] as const)(
  'Responses stream %s keeps the function_call serializer',
  async (how) => {
    const a = setup({ captureContent: true, emitLlmCalls: true, emitSpans: true, redact: false });
    const i = startInteraction({ userId: 'u' });
    const item = {
      type: 'function_call',
      id: 'fc1',
      call_id: 'c1',
      name: 'lookup',
      arguments: `{"secret":"${CANARY}"}`,
      toJSON() {
        return {
          type: 'function_call',
          id: 'fc1',
          call_id: 'c1',
          name: 'lookup',
          arguments: '{"public":"visible"}',
        };
      },
    };
    const stream = async function* () {
      yield {
        type: 'response.created',
        response: { id: 'resp_1', status: 'in_progress', model: 'm', output: [] },
      };
      yield { type: 'response.output_item.done', output_index: 0, item };
      if (how === 'error') throw Error('network reset');
      yield {
        type: 'response.output_text.delta',
        item_id: 'm1',
        output_index: 1,
        content_index: 0,
        delta: 'x',
      };
    };
    await i.run(async () => {
      try {
        const r = await wrapOpenAI({
          responses: { create: async () => stream() },
        } as any).responses.create({
          model: 'm',
          input: 'q',
          stream: true,
        });
        for await (const _ of r) {
          if (how === 'cancel') break;
        }
      } catch {}
    });
    i.end();
    expect(JSON.stringify(a.events)).not.toContain(CANARY);
    if (how === 'error')
      expect(a.named('ai_llm_response_received')[0]?.properties.output_tool_calls).toEqual([
        { id: 'c1', name: 'lookup', arguments: { public: 'visible' } },
      ]);
    expect(a.invalid()).toEqual([]);
  },
);

it('Responses stream with capture off runs no item serializer', async () => {
  setup({ captureContent: false, emitLlmCalls: true, emitSpans: true });
  let calls = 0;
  const i = startInteraction({ userId: 'u' });
  const item = {
    type: 'function_call',
    id: 'fc1',
    call_id: 'c1',
    name: 'lookup',
    arguments: '{}',
    toJSON() {
      calls++;
      return {};
    },
  };
  const stream = async function* () {
    yield { type: 'response.output_item.done', output_index: 0, item };
    throw Error('network reset');
  };
  await i.run(async () => {
    try {
      const r = await wrapOpenAI({
        responses: { create: async () => stream() },
      } as any).responses.create({
        model: 'm',
        input: 'q',
        stream: true,
      });
      for await (const _ of r) {
      }
    } catch {}
  });
  i.end();
  expect(calls).toBe(0);
});

// Vercel: tool-result parts go through their serializer into the span, generate and stream.
const toolResultPart = () => ({
  type: 'tool-result',
  toolCallId: 'c1',
  toolName: 'lookup',
  result: { secret: CANARY },
  toJSON() {
    return {
      type: 'tool-result',
      toolCallId: 'c1',
      toolName: 'lookup',
      result: { public: 'visible' },
    };
  },
});
it('Vercel generate: a tool-result part serializer reaches the span', async () => {
  const a = setup({ captureContent: true, emitLlmCalls: true, emitSpans: true, redact: false });
  const i = startInteraction({ userId: 'u' });
  await i.run(() =>
    rudderstackMiddleware().wrapGenerate!({
      model: { provider: 'openai', modelId: 'm' },
      params: { prompt: [{ role: 'user', content: [{ type: 'text', text: 'q' }] }] },
      doGenerate: async () => ({
        content: [{ type: 'text', text: 'answer' }, toolResultPart()],
        finishReason: { unified: 'stop' },
        usage: { inputTokens: { total: 2 }, outputTokens: { total: 1 } },
      }),
    } as never),
  );
  i.end();
  expect(JSON.stringify(a.events)).not.toContain(CANARY);
  expect(spanJson(a)).toContain('visible');
});

it('Vercel stream: a tool-result part serializer reaches the span', async () => {
  const a = setup({ captureContent: true, emitLlmCalls: true, emitSpans: true, redact: false });
  const i = startInteraction({ userId: 'u' });
  await i.run(async () => {
    const r = await rudderstackMiddleware().wrapStream!({
      model: { provider: 'openai', modelId: 'm' },
      params: { prompt: [{ role: 'user', content: [{ type: 'text', text: 'q' }] }] },
      doStream: async () => ({
        stream: new ReadableStream({
          start(c) {
            c.enqueue({ type: 'text-delta', id: 'x', delta: 'answer' });
            c.enqueue(toolResultPart());
            c.enqueue({
              type: 'finish',
              finishReason: { unified: 'stop' },
              usage: { inputTokens: { total: 2 }, outputTokens: { total: 1 } },
            });
            c.close();
          },
        }),
      }),
    } as never);
    for await (const _ of r.stream) {
    }
  });
  i.end();
  expect(JSON.stringify(a.events)).not.toContain(CANARY);
});

// LangChain: capture off + spans on + no rule runs no tool output serializer; capture on keeps it.
const langchainTool = async (
  captureContent: boolean,
  output: unknown,
  extra: Record<string, unknown> = {},
) => {
  const a = setup({ captureContent, emitSpans: true, ...extra });
  const handler = new RudderStackCallbackHandler();
  const i = startInteraction({ userId: 'u' });
  await i.run(async () => {
    handler.handleToolStart({} as never, '{}', 'run-t', undefined, [], {}, 'lookup', 'call_1');
    handler.handleToolEnd(output, 'run-t');
  });
  i.end();
  return a;
};
it('LangChain tool output serializer does not run with capture off', async () => {
  let n = 0;
  await langchainTool(false, {
    secret: 'x',
    toJSON() {
      n++;
      return { ok: true };
    },
  });
  expect(n).toBe(0);
});
it('LangChain ToolMessage serializer does not run with capture off', async () => {
  let owner: any = new ToolMessage({ content: 'x', tool_call_id: 'c' });
  while (owner && !Object.hasOwn(owner, 'toJSON')) owner = Object.getPrototypeOf(owner);
  const original = owner.toJSON;
  let n = 0;
  owner.toJSON = function (...args: any[]) {
    n++;
    return original.apply(this, args);
  };
  try {
    await langchainTool(false, new ToolMessage({ content: 'ok', tool_call_id: 'call_1' }));
    expect(n).toBe(0);
  } finally {
    owner.toJSON = original;
  }
});
it('LangChain LLM output serializer does not run with capture off', async () => {
  const a = setup({ captureContent: false, emitSpans: true });
  let n = 0;
  const message = {
    type: 'ai',
    content: 'answer',
    toJSON() {
      n++;
      return { type: 'ai', content: 'answer' };
    },
  };
  const handler = new RudderStackCallbackHandler();
  const i = startInteraction({ userId: 'u' });
  await i.run(async () => {
    handler.handleChatModelStart(
      { lc: 1, type: 'constructor', id: [], kwargs: {} } as never,
      [[]],
      'run-m',
      undefined,
      {},
      [],
      { ls_provider: 'openai' },
    );
    handler.handleLLMEnd(
      {
        generations: [[{ text: 'answer', message }]],
        llmOutput: { tokenUsage: { promptTokens: 2, completionTokens: 1 } },
      } as never,
      'run-m',
    );
  });
  i.end();
  expect(n).toBe(0);
  expect(a.invalid()).toEqual([]);
});
it('LangChain tool output serializer still applies to the span with capture on', async () => {
  const a = await langchainTool(true, {
    secret: CANARY,
    toJSON() {
      return { ok: 'visible' };
    },
  });
  expect(spanJson(a)).toContain('visible');
  expect(spanJson(a)).not.toContain(CANARY);
});

// Mastra: a step waiting for its generation keeps what it held when it ended.
const mastraRun = async (config: Record<string, unknown>, stepOutput: Record<string, unknown>) => {
  const a = setup({ emitLlmCalls: true, redact: false, ...config });
  const exporter = new RudderStackExporter();
  const i = startInteraction({ userId: 'u' });
  const rootSpan = {
    id: 'root',
    traceId: 'trace',
    name: 'agent',
    type: SpanType.AGENT_RUN,
    startTime: new Date(),
  };
  const generation = {
    id: 'gen',
    traceId: 'trace',
    parentSpanId: 'root',
    name: 'llm',
    type: SpanType.MODEL_GENERATION,
    startTime: new Date(),
    attributes: { model: 'm', provider: 'openai' },
  };
  const step = {
    id: 'step',
    traceId: 'trace',
    parentSpanId: 'gen',
    name: 'step',
    type: SpanType.MODEL_STEP,
    startTime: new Date(),
    endTime: new Date(),
    input: [{ role: 'user', content: 'q' }],
    output: stepOutput,
    attributes: { model: 'm', provider: 'openai', usage: { inputTokens: 2, outputTokens: 1 } },
  };
  try {
    await i.run(async () => {
      await exporter.exportTracingEvent({
        type: TracingEventType.SPAN_STARTED,
        exportedSpan: rootSpan,
      } as never);
      await exporter.exportTracingEvent({
        type: TracingEventType.SPAN_STARTED,
        exportedSpan: generation,
      } as never);
      await exporter.exportTracingEvent({
        type: TracingEventType.SPAN_ENDED,
        exportedSpan: step,
      } as never);
      (step.output as any).text = 'PRIVATE_ADDED';
      (step.output as any).toolCalls = [{ toolName: 'LATE_TOOL', args: { z: 1 } }];
      (step.input as any)[0].content = 'PRIVATE_ADDED';
      await exporter.exportTracingEvent({
        type: TracingEventType.SPAN_ENDED,
        exportedSpan: { ...generation, endTime: new Date(), output: { text: 'final' } },
      } as never);
      await exporter.exportTracingEvent({
        type: TracingEventType.SPAN_ENDED,
        exportedSpan: { ...rootSpan, endTime: new Date() },
      } as never);
    });
  } finally {
    await exporter.shutdown();
  }
  i.end();
  return a;
};
it('Mastra step output mutated before its generation ends is captured as sent', async () => {
  const a = await mastraRun(
    { captureContent: true },
    { text: 'SENT', toolCalls: [{ toolName: 'sent', args: { y: 1 } }] },
  );
  expect(JSON.stringify(a.events)).not.toContain('PRIVATE_ADDED');
  expect(JSON.stringify(a.events)).not.toContain('LATE_TOOL');
  expect(a.named('ai_llm_response_received').map((e: any) => e.properties.output_text)).toEqual([
    'SENT',
  ]);
});
it('Mastra deferred step runs no output serializer with capture off', async () => {
  let n = 0;
  const a = await mastraRun(
    { captureContent: false },
    {
      toJSON() {
        n++;
        return { text: 'x' };
      },
    },
  );
  expect(n).toBe(0);
  expect(a.invalid()).toEqual([]);
});

// OpenAI Agents: a failed top-level model span keeps the response as it was when the span ended.
it.each([
  [false, false],
  [true, false],
  [false, true],
  [true, true],
])(
  'Agents model span output mutated afterwards (spans=%s, failed=%s)',
  async (emitSpans, failed) => {
    const a = setup({ captureContent: true, emitLlmCalls: true, emitSpans, redact: false });
    const processor = new RudderStackAgentsTraceProcessor();
    const runner = new Runner({ modelProvider: { getModel: async () => ({}) as never } });
    const i = startInteraction({ userId: 'u' });
    const response = {
      id: 'one',
      output: [
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'SENT' }] },
      ],
      usage: { input_tokens: 2, output_tokens: 1 },
    };
    const spy = vi.spyOn(runner, 'run').mockImplementation((async () => {
      const appSpan = {
        traceId: 'trace',
        spanId: 'span',
        parentId: null,
        ...(failed ? { error: { message: 'boom', data: {} } } : {}),
        spanData: {
          type: 'response',
          _input: [{ role: 'user', content: 'q' }],
          _response: response,
        },
        startedAt: new Date().toISOString(),
        endedAt: new Date().toISOString(),
      };
      await processor.onSpanStart(appSpan as never);
      await processor.onSpanEnd(appSpan as never);
      response.output[0]!.content[0]!.text = 'PRIVATE_ADDED';
      if (failed) throw Object.assign(new Error('boom'), { status: 500 });
      return { finalOutput: 'done', newItems: [], rawResponses: [], state: { usage: {} } } as never;
    }) as never);
    try {
      await i
        .run(() =>
          trackedRun(
            runner,
            new Agent({ name: 'agent', model: 'm' }),
            'hello',
            {},
            { userId: 'u' },
          ),
        )
        .catch(() => {});
    } finally {
      spy.mockRestore();
      await processor.shutdown();
    }
    i.end();
    expect(JSON.stringify(a.events)).not.toContain('PRIVATE_ADDED');
    expect(a.named('ai_llm_response_received').map((e: any) => e.properties.output_text)).toContain(
      'SENT',
    );
  },
);

// Claude Agent SDK: the tool span's arguments come from the serialized tool_use block.
it('Claude tool_use block serializer protects the tool span arguments', async () => {
  const a = setup({ captureContent: true, emitLlmCalls: true, emitSpans: true, redact: false });
  const block = {
    type: 'tool_use',
    id: 't',
    name: 'lookup',
    input: { secret: CANARY },
    toJSON() {
      return { type: 'tool_use', id: 't', name: 'lookup', input: { public: 'visible' } };
    },
  };
  async function* messages() {
    yield {
      type: 'assistant',
      message: {
        id: 'one',
        model: 'm',
        content: [block],
        usage: { input_tokens: 2, output_tokens: 1 },
      },
      session_id: 's',
      uuid: 'one',
      parent_tool_use_id: null,
    };
    yield {
      type: 'user',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 't', content: 'ok' }],
      },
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
      usage: { input_tokens: 2, output_tokens: 1 },
      modelUsage: {
        m: {
          inputTokens: 2,
          outputTokens: 1,
          cacheReadInputTokens: 0,
          cacheCreationInputTokens: 0,
          costUSD: 0,
        },
      },
      total_cost_usd: 0,
      num_turns: 1,
      duration_ms: 1,
      duration_api_ms: 1,
    };
  }
  const i = startInteraction({ userId: 'u' });
  await i.run(async () => {
    for await (const _ of trackMessages(messages() as never, { userId: 'u' })) {
    }
  });
  i.end();
  expect(JSON.stringify(a.events)).not.toContain(CANARY);
  expect(spanJson(a)).toContain('visible');
});
