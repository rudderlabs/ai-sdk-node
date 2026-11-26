/* eslint-disable @typescript-eslint/no-explicit-any */
// Reproductions from the executing review of #143: framework runs started inside a join.
import { afterEach, expect, it, vi } from 'vitest';
import * as sdk from '../src/index.ts';
import { setup } from './helpers.ts';
import { RudderStackCallbackHandler } from '../src/langchain/index.ts';
import { RudderStackAgentsTraceProcessor } from '../src/openai-agents/index.ts';
import { wrapOpenAI } from '../src/openai/index.ts';
import { FakeListChatModel } from '@langchain/core/utils/testing';
import { RunnableLambda } from '@langchain/core/runnables';

const join = <T>(i: { id: string }, fn: () => T, extra = {}): T =>
  sdk.joinInteraction({ interactionId: i.id, ...extra }, fn);
const counts = (a: any): any[] =>
  a.named('ai_response_received').map((e: any) => ({
    user: e.userId,
    calls: e.properties.llm_call_count,
    status: e.properties.response_status,
    input: e.properties.total_input_tokens,
    output: e.properties.total_output_tokens,
  }));
afterEach(() => vi.restoreAllMocks());

it.each([false, true])('R1 real LangChain stream early break, emitSpans=%s', async (emitSpans) => {
  const a = setup({ emitSpans, emitLlmCalls: true });
  const target = sdk.startInteraction({ userId: 'joined' });
  const handler = new RudderStackCallbackHandler();
  const model = new FakeListChatModel({ responses: ['hello world'] });
  const chain = RunnableLambda.from(async (_input, config) => {
    await join(target, async () => {
      for await (const _chunk of await model.stream('hi', config)) break;
    });
    target.end();
    return 'done';
  });
  await sdk.aiInteraction({ userId: 'original' }, () =>
    chain.invoke('hi', { callbacks: [handler] }),
  );
  expect(
    a
      .named('ai_response_received')
      .reduce((n: number, e: any) => n + Number(e.properties.llm_call_count), 0),
  ).toBe(1);
});

it('R2 handler analytics is adopted by a joined foreign child', async () => {
  const a = setup({ global: false, emitSpans: true });
  const target = sdk.startInteraction({ userId: 'joined' });
  const handler = new RudderStackCallbackHandler({ analytics: a });
  const model = new FakeListChatModel({ responses: ['hello'] });
  const chain = RunnableLambda.from(async (_input, config) => {
    await join(target, () => model.invoke('hi', config));
    target.end();
    return 'done';
  });
  await sdk.aiInteraction({ userId: 'original' }, () =>
    chain.invoke('hi', { callbacks: [handler] }),
  );
  expect(
    a
      .named('ai_response_received')
      .reduce((n: number, e: any) => n + Number(e.properties.llm_call_count), 0),
  ).toBe(1);
});

it('R3 a joined LangChain child with a finished parent still reports', async () => {
  const a = setup({ emitSpans: true });
  const target = sdk.startInteraction({ userId: 'joined' });
  const handler = new RudderStackCallbackHandler();
  const model = new FakeListChatModel({ responses: ['hello'] });
  let config: any;
  const chain = RunnableLambda.from(async (_input, c) => {
    config = c;
    return 'queued';
  });
  await sdk.aiInteraction({ userId: 'original' }, () =>
    chain.invoke('hi', { callbacks: [handler] }),
  );
  await join(target, () => model.invoke('hi', config));
  target.end();
  expect(
    a
      .named('ai_response_received')
      .reduce((n: number, e: any) => n + Number(e.properties.llm_call_count), 0),
  ).toBe(1);
});

it.each(['parent-first', 'child-first'])('R4 Agents delayed parent callback: %s', async (order) => {
  const a = setup({ emitSpans: true });
  const processor = new RudderStackAgentsTraceProcessor();
  const original = sdk.startInteraction({ userId: 'original' });
  const target = sdk.startInteraction({ userId: 'joined' });
  const node = (spanId: string, parentId: string | null, type: string) =>
    ({
      spanId,
      parentId,
      traceId: `trace-${order}`,
      startedAt: new Date().toISOString(),
      endedAt: null,
      error: null,
      spanData: { type, name: spanId },
    }) as any;
  const parent = node('parent', null, 'agent');
  const child = node('child', 'parent', 'function');
  const startParent = () => original.run(() => processor.onSpanStart(parent));
  if (order === 'parent-first') await startParent();
  await original.run(() => join(target, () => processor.onSpanStart(child)));
  if (order === 'child-first') await startParent();
  await processor.onSpanEnd(child);
  await processor.onSpanEnd(parent);
  await processor.onTraceEnd({ traceId: parent.traceId });
  original.end();
  target.end();
  const spans = a.named('ai_otel_span').map((e: any) => ({
    name: e.properties.span_name,
    user: e.userId,
    trace: e.properties.trace_id,
  }));
  expect(spans.find((s: any) => s.name === 'parent')?.user).toBe('original');
  expect(new Set(spans.map((s: any) => s.trace)).size).toBe(1);
});

it.each([false, true])(
  'R6 real Agents joined generation counts only once, emitSpans=%s',
  async (emitSpans) => {
    const { Agent, Runner, Usage, setTraceProcessors, setTracingDisabled, withGenerationSpan } =
      await import('@openai/agents');
    const { assistantMessage } = await import('@openai/agents/testing');
    const { trackedRun, registerOpenAIAgentsTracing } =
      await import('../src/openai-agents/index.ts');
    const a = setup({
      emitSpans,
      emitLlmCalls: true,
      prices: { m: { inputPerMtok: 1, outputPerMtok: 2 } },
    });
    setTracingDisabled(false);
    const processor = registerOpenAIAgentsTracing();
    setTraceProcessors([processor]);
    const target = sdk.startInteraction({ userId: 'joined' });
    const model = {
      getResponse() {
        return join(target, () =>
          withGenerationSpan(
            async (s) => {
              s.spanData.usage = { input_tokens: 2, output_tokens: 1 };
              s.spanData.output = [
                { id: 'joined-response', model: 'm', usage: { input_tokens: 2, output_tokens: 1 } },
              ];
              return {
                usage: new Usage({ requests: 1, inputTokens: 2, outputTokens: 1 }),
                output: [assistantMessage('ok')],
                responseId: 'joined-response',
              };
            },
            { data: { model: 'm' } },
          ),
        );
      },
      async *getStreamedResponse() {
        yield* [];
        throw new Error('unused');
      },
    };
    try {
      await sdk.aiInteraction({ userId: 'original' }, () =>
        trackedRun(new Runner({ model }), new Agent({ name: 'agent', model }), 'hi'),
      );
      await new Promise<void>((r) => setImmediate(r));
      target.end();
      expect(
        a
          .named('ai_response_received')
          .reduce((n, e) => n + (e.properties.llm_call_count as number), 0),
      ).toBe(1);
      // A tracked run's own model call keeps counting for that run.
      expect(counts(a).find((c: any) => c.user === 'original')?.calls).toBe(1);
    } finally {
      setTracingDisabled(true);
      setTraceProcessors([]);
      await processor.shutdown();
    }
  },
);

it.each([false, true])(
  'R4-real Agents delayed parent retains its original identity, delayed=%s',
  async (delayed) => {
    const { setTraceProcessors, setTracingDisabled, withFunctionSpan, withTrace } =
      await import('@openai/agents');
    const a = setup({ emitSpans: true });
    const processor = new RudderStackAgentsTraceProcessor();
    const original = sdk.startInteraction({ userId: 'original', captureContent: false });
    const target = sdk.startInteraction({ userId: 'joined', captureContent: true });
    let release!: () => void;
    const held = new Promise<void>((r) => {
      release = r;
    });
    setTracingDisabled(false);
    setTraceProcessors(
      delayed
        ? [
            {
              async onTraceStart() {},
              async onTraceEnd() {},
              async onSpanStart(s) {
                if (s.spanData.name === 'parent') await held;
              },
              async onSpanEnd() {},
              async shutdown() {},
              async forceFlush() {},
            },
            processor,
          ]
        : [processor],
    );
    try {
      await original.run(() =>
        withTrace('arrival', () =>
          withFunctionSpan(
            async () => {
              await join(target, () =>
                withFunctionSpan(
                  async () => {
                    await new Promise<void>((r) => setImmediate(r));
                  },
                  { data: { name: 'child' } },
                ),
              );
              release();
              await new Promise<void>((r) => setImmediate(r));
            },
            { data: { name: 'parent', input: 'original-private-content' } },
          ),
        ),
      );
      await new Promise<void>((r) => setImmediate(r));
      original.end();
      target.end();
      const spans = a.named('ai_otel_span').map((e) => ({
        name: e.properties.span_name,
        user: e.userId,
        leaked: JSON.stringify(e).includes('original-private-content'),
      }));
      expect(spans.find((s) => s.name === 'parent')?.user).toBe('original');
      expect(spans.some((s) => s.leaked)).toBe(false);
    } finally {
      release();
      setTracingDisabled(true);
      setTraceProcessors([]);
      await processor.shutdown();
    }
  },
);

it.each([false, true])(
  'R5 explicit parent wins over an older Agents span, delayed=%s',
  async (delayed) => {
    const { setTraceProcessors, setTracingDisabled, withFunctionSpan, withTrace } =
      await import('@openai/agents');
    const { registerOpenAIAgentsTracing } = await import('../src/openai-agents/index.ts');
    const a = setup({ emitSpans: true });
    setTracingDisabled(false);
    const processor = registerOpenAIAgentsTracing();
    let release!: () => void;
    const held = new Promise<void>((r) => {
      release = r;
    });
    setTraceProcessors(
      delayed
        ? [
            {
              async onTraceStart() {},
              async onTraceEnd() {},
              async onSpanStart() {
                await held;
              },
              async onSpanEnd() {},
              async shutdown() {},
              async forceFlush() {},
            },
            processor,
          ]
        : [processor],
    );
    const call = () =>
      wrapOpenAI({
        chat: {
          completions: {
            create: async (_request: unknown) => ({
              id: 'repro-response',
              model: 'm',
              choices: [{ finish_reason: 'stop', message: { content: 'ok' } }],
              usage: { prompt_tokens: 2, completion_tokens: 1 },
            }),
          },
        },
      }).chat.completions.create({ model: 'm', messages: [] });
    try {
      await sdk.aiInteraction({ userId: 'joined' }, async (i) => {
        let parentSpanId = '';
        sdk.span({ name: 'explicit', operation: 'retrieval' }, (h) => {
          parentSpanId = h.spanId;
        });
        await withTrace('run', () =>
          withFunctionSpan(() => join(i, call, { parentSpanId }), {
            data: { name: 'older-framework' },
          }),
        );
        release();
        await new Promise<void>((r) => setImmediate(r));
      });
      const spans = a.named('ai_otel_span').map((e) => e.properties);
      const byId = new Map(spans.map((p) => [p.span_id, p.span_name]));
      expect(byId.get(spans.find((p) => p.span_name === 'chat m')?.parent_span_id)).toBe(
        'explicit',
      );
    } finally {
      release();
      setTracingDisabled(true);
      setTraceProcessors([]);
      await processor.shutdown();
    }
  },
);
