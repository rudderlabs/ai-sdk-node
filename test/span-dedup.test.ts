import { context, SpanStatusCode, trace, type Span } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import { afterAll, describe, expect, it } from 'vitest';
import { aiInteraction, span } from '../src/index.ts';
import { wrapOpenAI } from '../src/openai/index.ts';
import { createSpanProcessor } from '../src/tracing/setup.ts';
import { setup, type FakeAnalytics } from './helpers.ts';

// Apps register a context manager (NodeTracerProvider.register(), NodeSDK); nesting needs one.
const manager = new AsyncLocalStorageContextManager().enable();
context.setGlobalContextManager(manager);
afterAll(() => {
  context.disable();
});

const response = {
  id: 'r1',
  model: 'gpt-4o-mini',
  choices: [{ finish_reason: 'stop', message: { content: 'hi' } }],
  usage: { prompt_tokens: 10, completion_tokens: 5 },
};
const request = { model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'hello' }] };
const model = { 'gen_ai.operation.name': 'chat', 'gen_ai.provider.name': 'openai' };

/** A provider with RudderStack's processor and another vendor's (the APM) beside it. */
function tracing(analytics: FakeAnalytics) {
  const apm = new InMemorySpanExporter();
  const provider = new BasicTracerProvider({
    spanProcessors: [
      createSpanProcessor({ analytics, processor: 'simple' }),
      new SimpleSpanProcessor(apm),
    ],
  });
  const tracer = provider.getTracer('app');
  /** Runs `fn` inside an active span, ended after it settles. */
  const active = async <T>(
    name: string,
    attributes: Record<string, string>,
    fn: (span: Span) => Promise<T>,
  ): Promise<T> =>
    tracer.startActiveSpan(name, { attributes }, async (s) => {
      try {
        return await fn(s);
      } finally {
        s.end();
      }
    });
  return { apm, provider, active };
}

/** A wrapped client whose create() is instrumented like OpenLLMetry or OpenInference. */
function instrumented(active: ReturnType<typeof tracing>['active']) {
  return wrapOpenAI({
    chat: {
      completions: {
        create: async (_request: unknown) =>
          active('openai.chat', { ...model, 'gen_ai.request.model': 'gpt-4o-mini' }, async () => {
            await Promise.resolve();
            return response;
          }),
      },
    },
  });
}
const plain = () =>
  wrapOpenAI({ chat: { completions: { create: async (_request: unknown) => response } } });

const spans = (a: FakeAnalytics) => a.named('ai_otel_span').map((e) => e.properties);
const source = (p: Record<string, unknown>) =>
  (
    p.otlp as { resourceSpans: { scopeSpans: { spans: { attributes: { key: string }[] }[] }[] }[] }
  ).resourceSpans[0]!.scopeSpans[0]!.spans[0]!.attributes.find(
    (a) => a.key === 'rudderstack.span_source',
  );

describe('one span per call with emitSpans and the span processor', () => {
  it('drops an instrumentation span inside a wrapper call; other processors still get it', async () => {
    const a = setup({ emitSpans: true, emitLlmCalls: true });
    const { apm, provider, active } = tracing(a);
    await aiInteraction({ userId: 'u' }, () =>
      instrumented(active).chat.completions.create(request),
    );
    await provider.forceFlush();
    const [only, ...rest] = spans(a);
    expect(rest).toHaveLength(0);
    expect(source(only!)).toBeDefined();
    expect(only!.span_name).toBe('chat gpt-4o-mini');
    expect(a.one('ai_llm_response_received').properties.span_id).toBe(only!.span_id);
    expect(apm.getFinishedSpans().map((s) => s.name)).toEqual(['openai.chat']);
    // Span-built product events are unchanged: one call.
    expect(a.one('ai_response_received').properties.llm_call_count).toBe(1);
    await provider.shutdown();
  });

  it('joins an enclosing OTel model-call span: its ID, no SDK span, the app span untouched', async () => {
    const a = setup({ emitSpans: true, emitLlmCalls: true, captureContent: true });
    const { apm, provider, active } = tracing(a);
    await aiInteraction({ userId: 'u' }, () =>
      active('chat gpt-4o-mini', model, () => plain().chat.completions.create(request)),
    );
    await provider.forceFlush();
    const [only, ...rest] = spans(a);
    expect(rest).toHaveLength(0);
    expect(source(only!)).toBeUndefined();
    expect(only!.span_name).toBe('chat gpt-4o-mini');
    expect(a.one('ai_llm_response_received').properties.span_id).toBe(only!.span_id);
    const [app] = apm.getFinishedSpans();
    expect(Object.keys(app!.attributes).filter((k) => k.startsWith('gen_ai.input'))).toEqual([]);
    expect(app!.attributes).not.toHaveProperty('gen_ai.usage.input_tokens');
    await provider.shutdown();
  });

  it('keeps the outer OTel span when an instrumentation span is nested in the joined call', async () => {
    const a = setup({ emitSpans: true });
    const { provider, active } = tracing(a);
    await aiInteraction({ userId: 'u' }, () =>
      active('generate_content', model, () =>
        instrumented(active).chat.completions.create(request),
      ),
    );
    await provider.forceFlush();
    expect(spans(a).map((p) => p.span_name)).toEqual(['generate_content']);
    await provider.shutdown();
  });

  it('keeps the wrapper span under a manual span started inside the OTel span', async () => {
    const a = setup({ emitSpans: true });
    const { provider, active } = tracing(a);
    await aiInteraction({ userId: 'u' }, () =>
      active('chat outer', model, () =>
        span({ name: 'tool', operation: 'execute_tool' }, () =>
          plain().chat.completions.create(request),
        ),
      ),
    );
    await provider.forceFlush();
    const byName = Object.fromEntries(spans(a).map((p) => [p.span_name, p]));
    expect(Object.keys(byName).sort()).toEqual(['chat gpt-4o-mini', 'chat outer', 'tool']);
    expect(byName['chat gpt-4o-mini']!.parent_span_id).toBe(byName.tool!.span_id);
    await provider.shutdown();
  });

  it('never joins a non-model span, an ended span or another interaction', async () => {
    const a = setup({ emitSpans: true });
    const { provider, active } = tracing(a);
    await aiInteraction({ userId: 'u' }, async () => {
      await active('agent', { 'gen_ai.operation.name': 'invoke_agent' }, () =>
        plain().chat.completions.create(request),
      );
      await active('chat other', model, () =>
        aiInteraction({ userId: 'v' }, () => plain().chat.completions.create(request)),
      );
      let ended: Span | undefined;
      await active('chat ended', model, async (s) => {
        ended = s;
      });
      await context.with(trace.setSpan(context.active(), ended!), () =>
        plain().chat.completions.create(request),
      );
    });
    await provider.forceFlush();
    const names = spans(a).map((p) => p.span_name);
    expect(names.filter((n) => n === 'chat gpt-4o-mini')).toHaveLength(3);
    expect(names).toEqual(expect.arrayContaining(['agent', 'chat other', 'chat ended']));
    await provider.shutdown();
  });

  it('with emitSpans off, exports the instrumentation span as before', async () => {
    const a = setup({ emitLlmCalls: true });
    const { provider, active } = tracing(a);
    await aiInteraction({ userId: 'u' }, () =>
      instrumented(active).chat.completions.create(request),
    );
    await provider.forceFlush();
    expect(spans(a).map((p) => p.span_name)).toEqual(['openai.chat']);
    expect(a.one('ai_llm_response_received').properties).not.toHaveProperty('span_id');
    await provider.shutdown();
  });

  it('a Vercel model step inside the AI SDK telemetry span joins it', async () => {
    const { generateText, wrapLanguageModel } = await import('ai');
    const { MockLanguageModelV4 } = await import('ai/test');
    const { OpenTelemetry } = await import('@ai-sdk/otel');
    const { rudderstackMiddleware } = await import('../src/vercel-ai-sdk/index.ts');
    const { createVercelAISDKSpanProcessor } =
      await import('../src/tracing/vercel-ai-sdk/index.ts');
    const a = setup({ emitSpans: true, emitLlmCalls: true });
    const provider = new BasicTracerProvider({
      spanProcessors: [createVercelAISDKSpanProcessor({ analytics: a, processor: 'simple' })],
    });
    const mock = new MockLanguageModelV4({
      provider: 'openai',
      modelId: 'gpt-4o-mini',
      doGenerate: async () => ({
        content: [{ type: 'text', text: 'hi' }],
        usage: {
          inputTokens: { total: 2, noCache: 2, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 1, text: 1, reasoning: 0 },
        },
        finishReason: { unified: 'stop', raw: 'stop' },
        warnings: [],
      }),
    });
    await aiInteraction({ userId: 'u' }, () =>
      generateText({
        model: wrapLanguageModel({ model: mock, middleware: rudderstackMiddleware() }),
        prompt: 'hello',
        telemetry: { integrations: [new OpenTelemetry({ tracer: provider.getTracer('ai') })] },
      }),
    );
    await provider.forceFlush();
    const chat = spans(a).filter(
      (p) => (p.gen_ai as { operation_name?: string } | undefined)?.operation_name === 'chat',
    );
    // The AI SDK's own doGenerate span; the middleware's step span joined it.
    expect(chat).toHaveLength(1);
    expect(source(chat[0]!)).toBeUndefined();
    expect(a.named('ai_llm_response_received')).toHaveLength(1);
    await provider.shutdown();
  });
});

describe('ownership edge cases', () => {
  it('never lets a span this processor will not export own a call', async () => {
    const { SamplingDecision } = await import('@opentelemetry/sdk-trace-base');
    for (const options of [
      { filter: () => false },
      { sampler: { shouldSample: () => ({ decision: SamplingDecision.RECORD }) } },
    ]) {
      const a = setup({ emitSpans: true, emitLlmCalls: true });
      const provider = new BasicTracerProvider({
        ...('sampler' in options ? { sampler: options.sampler } : {}),
        spanProcessors: [
          createSpanProcessor({
            analytics: a,
            processor: 'simple',
            ...('filter' in options ? { filter: options.filter } : {}),
          }),
        ],
      });
      await aiInteraction({ userId: 'u' }, () =>
        provider
          .getTracer('app')
          .startActiveSpan('chat outer', { attributes: model }, async (s) => {
            await plain().chat.completions.create(request);
            s.end();
          }),
      );
      await provider.forceFlush();
      const [wrapper] = spans(a);
      expect(spans(a)).toHaveLength(1);
      expect(source(wrapper!)).toBeDefined();
      expect(a.one('ai_llm_response_received').properties.span_id).toBe(wrapper!.span_id);
      await provider.shutdown();
    }
  });

  it.each(['after', 'before'])(
    'sends the joined span in its place when the filter rejects the owner at end (owner ends %s the call)',
    async (order) => {
      const a = setup({ emitSpans: true, emitLlmCalls: true });
      // Accepts the span at start, rejects it once it ends with ERROR.
      const provider = new BasicTracerProvider({
        spanProcessors: [
          createSpanProcessor({
            analytics: a,
            processor: 'simple',
            filter: (s) => s.status.code !== SpanStatusCode.ERROR,
          }),
        ],
      });
      let outer: Span | undefined;
      const client = wrapOpenAI({
        chat: {
          completions: {
            create: async (_request: unknown) => {
              if (order === 'before') {
                outer!.setStatus({ code: SpanStatusCode.ERROR });
                outer!.end();
              }
              return response;
            },
          },
        },
      });
      await aiInteraction({ userId: 'u' }, () =>
        provider
          .getTracer('app')
          .startActiveSpan('chat outer', { attributes: model }, async (s) => {
            outer = s;
            await client.chat.completions.create(request);
            if (order === 'after') {
              s.setStatus({ code: SpanStatusCode.ERROR });
              s.end();
            }
          }),
      );
      await provider.forceFlush();
      const [only, ...rest] = spans(a);
      expect(rest).toHaveLength(0);
      expect(source(only!)).toBeDefined();
      const ids = outer!.spanContext();
      expect(only).toMatchObject({ trace_id: ids.traceId, span_id: ids.spanId });
      expect(a.one('ai_llm_response_received').properties.span_id).toBe(ids.spanId);
      await provider.shutdown();
    },
  );

  it('never joins a model span that starts after its interaction ended', async () => {
    const { beginIntegrationSpan } = await import('../src/core/span.ts');
    const a = setup({ emitSpans: true });
    const { provider, active } = tracing(a);
    await aiInteraction({ userId: 'u' }, (i) =>
      active('chat outer', model, async () => {
        i.end();
        beginIntegrationSpan(i, 'late', 'chat', undefined, {}, Date.now(), true)!.end();
      }),
    );
    await provider.forceFlush();
    expect(
      spans(a)
        .map((p) => p.span_name)
        .sort(),
    ).toEqual(['chat outer', 'late']);
    await provider.shutdown();
  });

  it('a wrapper call inside an OpenAI Agents function tool owns the instrumentation span', async () => {
    const { setTraceProcessors, setTracingDisabled, withFunctionSpan, withTrace } =
      await import('@openai/agents');
    const { registerOpenAIAgentsTracing } = await import('../src/openai-agents/index.ts');
    const a = setup({ emitSpans: true, emitLlmCalls: true });
    const { provider, active } = tracing(a);
    setTracingDisabled(false);
    setTraceProcessors([registerOpenAIAgentsTracing()]);
    try {
      await aiInteraction({ userId: 'u' }, () =>
        withTrace('run', () =>
          withFunctionSpan(() => instrumented(active).chat.completions.create(request), {
            data: { name: 'lookup' },
          }),
        ),
      );
    } finally {
      setTracingDisabled(true);
    }
    await provider.forceFlush();
    const tool = spans(a).find((p) => p.span_name === 'lookup')!;
    const chat = spans(a).filter(
      (p) => (p.gen_ai as { operation_name?: string } | undefined)?.operation_name === 'chat',
    );
    expect(chat.map((p) => p.span_name)).toEqual(['chat gpt-4o-mini']);
    expect(chat[0]!.parent_span_id).toBe(tool.span_id);
    expect(a.one('ai_llm_response_received').properties.span_id).toBe(chat[0]!.span_id);
    await provider.shutdown();
  });

  it('an OpenAI Agents model span joined to an OTel span reserves that span ID', async () => {
    const { RudderStackAgentsTraceProcessor } = await import('../src/openai-agents/index.ts');
    const a = setup({ emitSpans: true });
    const { provider, active } = tracing(a);
    const processor = new RudderStackAgentsTraceProcessor();
    const sdk = (spanId: string, parentId: string | null, type: string) =>
      ({
        spanId,
        parentId,
        traceId: 'sdk-trace',
        startedAt: new Date().toISOString(),
        endedAt: null,
        error: null,
        spanData: { type, name: spanId, model: 'gpt-4o-mini' },
      }) as unknown as Parameters<typeof processor.onSpanStart>[0];
    await aiInteraction({ userId: 'u' }, () =>
      active('chat outer', model, async () => {
        await processor.onSpanStart(sdk('gen', null, 'generation'));
        await processor.onSpanStart(sdk('tool', 'gen', 'function'));
        await processor.onSpanEnd(sdk('tool', 'gen', 'function'));
        await processor.onSpanEnd(sdk('gen', null, 'generation'));
        await processor.onTraceEnd({ traceId: 'sdk-trace' });
      }),
    );
    await provider.forceFlush();
    const names = spans(a).map((p) => p.span_name);
    expect(names.sort()).toEqual(['chat outer', 'tool']);
    const outer = spans(a).find((p) => p.span_name === 'chat outer')!;
    expect(spans(a).find((p) => p.span_name === 'tool')!.parent_span_id).toBe(outer.span_id);
    await provider.shutdown();
  });
});

describe('class fixes: ownership, flush and settlement', () => {
  const rejectErrors = (a: FakeAnalytics) =>
    createSpanProcessor({
      analytics: a,
      processor: 'simple',
      filter: (s) => s.status.code !== SpanStatusCode.ERROR,
    });
  const failAndEnd = (s: Span) => {
    s.setStatus({ code: SpanStatusCode.ERROR });
    s.end();
  };

  it.each(['flush', 'shutdown'] as const)(
    'D1 %s finishes an unread joined stream and sends it in a rejected owner’s place',
    async (method) => {
      const { flush, shutdown } = await import('../src/index.ts');
      const a = setup({ emitSpans: true });
      const provider = new BasicTracerProvider({ spanProcessors: [rejectErrors(a)] });
      const streaming = wrapOpenAI({
        chat: {
          completions: {
            create: async (_p: unknown) =>
              (async function* () {
                yield response;
              })(),
          },
        },
      });
      let outer: Span | undefined;
      await aiInteraction({ userId: 'u' }, () =>
        provider
          .getTracer('app')
          .startActiveSpan('chat outer', { attributes: model }, async (s) => {
            outer = s;
            await streaming.chat.completions.create({ ...request, stream: true });
            failAndEnd(s);
          }),
      );
      expect(await (method === 'flush' ? flush() : shutdown())).toBe(true);
      await provider.forceFlush();
      const [only, ...rest] = spans(a);
      expect(rest).toHaveLength(0);
      expect(only).toMatchObject({ span_id: outer!.spanContext().spanId, status_code: 'error' });
      await provider.shutdown();
    },
  );

  it('D2 a manual span inside an integration model span gives the wrapper its own span', async () => {
    const { beginIntegrationSpan, withWrapperSpan } = await import('../src/core/span.ts');
    const { currentInteraction } = await import('../src/core/context.ts');
    const a = setup({ emitSpans: true, emitLlmCalls: true });
    await aiInteraction({ userId: 'u' }, async () => {
      const chat = beginIntegrationSpan(currentInteraction()!, 'model', 'chat')!;
      await withWrapperSpan(chat.ctx, () =>
        span({ name: 'tool', operation: 'execute_tool' }, () =>
          plain().chat.completions.create(request),
        ),
      );
      chat.end();
    });
    const byName = Object.fromEntries(spans(a).map((p) => [p.span_name, p]));
    expect(byName['chat gpt-4o-mini']!.parent_span_id).toBe(byName.tool!.span_id);
    expect(a.one('ai_llm_response_received').properties.span_id).toBe(
      byName['chat gpt-4o-mini']!.span_id,
    );
  });

  it('D2 a manual span inside an OpenAI Agents function tool parents the wrapper', async () => {
    const { setTraceProcessors, setTracingDisabled, withFunctionSpan, withTrace } =
      await import('@openai/agents');
    const { registerOpenAIAgentsTracing } = await import('../src/openai-agents/index.ts');
    const a = setup({ emitSpans: true });
    setTracingDisabled(false);
    setTraceProcessors([registerOpenAIAgentsTracing()]);
    try {
      await aiInteraction({ userId: 'u' }, () =>
        withTrace('run', () =>
          withFunctionSpan(
            () =>
              span({ name: 'manual', operation: 'retrieval' }, () =>
                plain().chat.completions.create(request),
              ),
            { data: { name: 'lookup' } },
          ),
        ),
      );
    } finally {
      setTracingDisabled(true);
    }
    const byName = Object.fromEntries(spans(a).map((p) => [p.span_name, p]));
    expect(byName.manual!.parent_span_id).toBe(byName.lookup!.span_id);
    expect(byName['chat gpt-4o-mini']!.parent_span_id).toBe(byName.manual!.span_id);
  });

  it('D3 a joined Agents model span keeps the OTel owner’s parent for its fallback', async () => {
    const { RudderStackAgentsTraceProcessor } = await import('../src/openai-agents/index.ts');
    const a = setup({ emitSpans: true });
    const provider = new BasicTracerProvider({ spanProcessors: [rejectErrors(a)] });
    const tracer = provider.getTracer('app');
    const processor = new RudderStackAgentsTraceProcessor();
    const sdk = (spanId: string, parentId: string | null, type: string) =>
      ({
        spanId,
        parentId,
        traceId: 'sdk-trace',
        startedAt: new Date().toISOString(),
        endedAt: null,
        error: null,
        spanData: { type, name: spanId, model: 'gpt-4o-mini' },
      }) as unknown as Parameters<typeof processor.onSpanStart>[0];
    let root: Span | undefined;
    let outer: Span | undefined;
    await aiInteraction({ userId: 'u' }, () =>
      tracer.startActiveSpan('root', async (r) => {
        root = r;
        await processor.onSpanStart(sdk('agent', null, 'agent'));
        await tracer.startActiveSpan('chat outer', { attributes: model }, async (s) => {
          outer = s;
          await processor.onSpanStart(sdk('gen', 'agent', 'generation'));
          await processor.onSpanEnd(sdk('gen', 'agent', 'generation'));
          failAndEnd(s);
        });
        await processor.onSpanEnd(sdk('agent', null, 'agent'));
        await processor.onTraceEnd({ traceId: 'sdk-trace' });
        r.end();
      }),
    );
    await provider.forceFlush();
    const gen = spans(a).find((p) => p.span_name === 'gen')!;
    expect(gen.span_id).toBe(outer!.spanContext().spanId);
    expect(gen.parent_span_id).toBe(root!.spanContext().spanId);
    await provider.shutdown();
  });

  it.each([
    [
      'one exports, one rejects',
      [() => true, (s: { status: { code: number } }) => s.status.code !== 2],
      1,
      'otel',
    ],
    [
      'both reject',
      [
        (s: { status: { code: number } }) => s.status.code !== 2,
        (s: { status: { code: number } }) => s.status.code !== 2,
      ],
      1,
      'fallback',
    ],
    ['both export', [() => true, () => true], 2, 'otel'],
    [
      'one throws, one rejects',
      [
        () => {
          throw new Error('filter');
        },
        (s: { status: { code: number } }) => s.status.code !== 2,
      ],
      1,
      'fallback',
    ],
  ] as const)('D4/D5 two processors: %s', async (_, filters, count, kind) => {
    const a = setup({ emitSpans: true });
    let calls = 0;
    const provider = new BasicTracerProvider({
      spanProcessors: filters.map((filter) =>
        createSpanProcessor({
          analytics: a,
          processor: 'simple',
          // Accept at start; decide only on the finished span (calls beyond the start check).
          filter: (s) =>
            ++calls <= filters.length ? true : (filter as (x: typeof s) => boolean)(s),
        }),
      ),
    });
    let outer: Span | undefined;
    await aiInteraction({ userId: 'u' }, () =>
      provider.getTracer('app').startActiveSpan('chat outer', { attributes: model }, async (s) => {
        outer = s;
        await plain().chat.completions.create(request);
        failAndEnd(s);
      }),
    );
    await provider.forceFlush();
    const sent = spans(a);
    expect(sent).toHaveLength(count);
    for (const p of sent) expect(p.span_id).toBe(outer!.spanContext().spanId);
    expect(sent.some((p) => source(p) !== undefined)).toBe(kind === 'fallback');
    await provider.shutdown();
  });

  it('D4 the exporter reuses the end-of-span decision instead of asking the filter again', async () => {
    const a = setup({ emitSpans: true });
    const answers = [true, false, true]; // start, settlement, export
    const provider = new BasicTracerProvider({
      spanProcessors: [
        createSpanProcessor({
          analytics: a,
          processor: 'simple',
          filter: () => answers.shift() ?? true,
        }),
      ],
    });
    await aiInteraction({ userId: 'u' }, () =>
      provider.getTracer('app').startActiveSpan('chat outer', { attributes: model }, async (s) => {
        await plain().chat.completions.create(request);
        s.end();
      }),
    );
    await provider.forceFlush();
    // Rejected at settlement: only the SDK span goes out, never both.
    expect(spans(a)).toHaveLength(1);
    expect(source(spans(a)[0]!)).toBeDefined();
    await provider.shutdown();
  });

  it('D5 processor shutdown sends the joined span of an owner that never ended', async () => {
    const a = setup({ emitSpans: true });
    const { provider } = tracing(a);
    let outer: Span | undefined;
    await aiInteraction({ userId: 'u' }, () =>
      provider.getTracer('app').startActiveSpan('chat outer', { attributes: model }, async (s) => {
        outer = s;
        await plain().chat.completions.create(request);
      }),
    );
    await provider.shutdown();
    const [only, ...rest] = spans(a);
    expect(rest).toHaveLength(0);
    expect(only!.span_id).toBe(outer!.spanContext().spanId);
    expect(source(only!)).toBeDefined();
  });
});
