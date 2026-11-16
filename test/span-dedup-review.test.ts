/* eslint-disable @typescript-eslint/no-explicit-any */
// Reproductions from the executing review of #130: span replacement under load, shutdown, mixed
// filters, delayed framework callbacks, JSON restore and delayed children.
import { context, SpanStatusCode } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { BasicTracerProvider } from '@opentelemetry/sdk-trace-base';
import { afterAll, expect, it } from 'vitest';
import { aiInteraction, startInteraction } from '../src/index.ts';
import { wrapOpenAI } from '../src/openai/index.ts';
import { createSpanProcessor } from '../src/tracing/setup.ts';
import { setup } from './helpers.ts';
context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
afterAll(() => context.disable());
const model = { 'gen_ai.operation.name': 'chat', 'gen_ai.provider.name': 'openai' };
const request = { model: 'gpt-4o-mini', messages: [] };
const response = {
  id: 'r1',
  model: 'gpt-4o-mini',
  choices: [{ finish_reason: 'stop', message: { content: 'hi' } }],
  usage: { prompt_tokens: 10, completion_tokens: 5 },
};
const plain = () =>
  wrapOpenAI({ chat: { completions: { create: async (_r: unknown) => response } } });
const names = (a: ReturnType<typeof setup>) =>
  a.named('ai_otel_span').map((e) => e.properties.span_name);

it('sends the SDK call independently of a full batch queue', async () => {
  const a = setup({ emitSpans: true });
  const tracked = a.track.bind(a);
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  // The busy span's delivery blocks the batch export, so the one-entry queue fills up.
  // eslint-disable-next-line @typescript-eslint/no-misused-promises -- a client whose delivery blocks
  a.track = (e) => {
    tracked(e);
    if (e.event === 'ai_otel_span' && e.properties?.span_name === 'busy') return blocked;
  };
  const provider = new BasicTracerProvider({
    spanProcessors: [
      createSpanProcessor({
        analytics: a,
        exportAllSpans: true,
        batchConfig: { maxQueueSize: 1, maxExportBatchSize: 1, scheduledDelayMillis: 60000 },
      }),
    ],
  });
  const tracer = provider.getTracer('app');
  try {
    tracer.startSpan('busy').end();
    tracer.startSpan('queued').end();
    await aiInteraction({ userId: 'u' }, () =>
      tracer.startActiveSpan('chat outer', { attributes: model }, async (s) => {
        await plain().chat.completions.create(request);
        s.end();
      }),
    );
  } finally {
    release();
    await provider.forceFlush();
    await provider.shutdown();
  }
  expect(names(a).filter((n) => !['busy', 'queued'].includes(String(n)))).toHaveLength(1);
});

it.each([false, true])(
  'sends one SDK span independently of opposite processor filters (reverse=%s)',
  async (reverse) => {
    const a = setup({ emitSpans: true });
    const processors = [
      createSpanProcessor({
        analytics: a,
        processor: 'simple',
        filter: (s) => s.status.code !== SpanStatusCode.ERROR,
      }),
      createSpanProcessor({
        analytics: a,
        processor: 'simple',
        filter: (s) => s.status.code === SpanStatusCode.ERROR,
      }),
    ];
    if (reverse) processors.reverse();
    const provider = new BasicTracerProvider({ spanProcessors: processors });
    await aiInteraction({ userId: 'u' }, () =>
      provider.getTracer('app').startActiveSpan('chat outer', { attributes: model }, async (s) => {
        await plain().chat.completions.create(request);
        s.setStatus({ code: SpanStatusCode.ERROR });
        s.end();
      }),
    );
    await provider.forceFlush();
    await provider.shutdown();
    expect(names(a)).toHaveLength(1);
  },
);

it.each([false, true])(
  'joins an Agents model with delayed start callback (delay=%s)',
  async (delayed) => {
    const {
      setTraceProcessors,
      setTracingDisabled,
      withTrace,
      withGenerationSpan,
      withFunctionSpan,
    } = await import('@openai/agents');
    const { RudderStackAgentsTraceProcessor } = await import('../src/openai-agents/index.ts');
    const a = setup({ emitSpans: true });
    const provider = new BasicTracerProvider({
      spanProcessors: [createSpanProcessor({ analytics: a, processor: 'simple' })],
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const processor = new RudderStackAgentsTraceProcessor();
    setTracingDisabled(false);
    setTraceProcessors([
      {
        onTraceStart: async () => {},
        onTraceEnd: async () => {},
        onSpanStart: async (s) => {
          if (delayed && s.spanData.type === 'generation') await gate;
        },
        onSpanEnd: async () => {},
        shutdown: async () => {},
        forceFlush: async () => {},
      },
      processor,
    ]);
    try {
      await aiInteraction({ userId: 'u' }, () =>
        provider
          .getTracer('app')
          .startActiveSpan('chat outer', { attributes: model }, async (s) => {
            await withTrace('run', () =>
              withGenerationSpan(
                async () => {
                  if (!delayed) await new Promise((resolve) => setImmediate(resolve));
                  await withFunctionSpan(
                    async () => {
                      await new Promise((resolve) => setImmediate(resolve));
                    },
                    { data: { name: 'lookup' } },
                  );
                  release();
                  await new Promise((resolve) => setImmediate(resolve));
                },
                { data: { model: 'gpt-4o-mini' } },
              ),
            );
            await new Promise((resolve) => setImmediate(resolve));
            s.end();
          }),
      );
      await provider.forceFlush();
      const modelSpans = a
        .named('ai_otel_span')
        .filter((e) => (e.properties.gen_ai as any)?.operation_name === 'chat');
      expect(modelSpans).toHaveLength(delayed ? 2 : 1);
    } finally {
      release();
      setTracingDisabled(true);
      await processor.shutdown();
      await provider.shutdown();
    }
  },
);

it('retains SDK span after tracing provider shutdown', async () => {
  const a = setup({ emitSpans: true });
  const provider = new BasicTracerProvider({
    spanProcessors: [createSpanProcessor({ analytics: a, processor: 'simple' })],
  });
  const tracer = provider.getTracer('app');
  await provider.shutdown();
  await aiInteraction({ userId: 'u' }, () =>
    tracer.startActiveSpan('chat outer', { attributes: model }, async (s) => {
      await plain().chat.completions.create(request);
      s.end();
    }),
  );
  expect(names(a)).toEqual(['chat gpt-4o-mini']);
});

it('never calls an export filter for a replaced span', async () => {
  const errors: unknown[] = [];
  const a = setup({ emitSpans: true, onError: (_e, info) => errors.push(info) });
  const provider = new BasicTracerProvider({
    spanProcessors: [
      createSpanProcessor({
        analytics: a,
        processor: 'simple',
        filter: (s) => {
          if (s.status.code === SpanStatusCode.ERROR) throw new Error('filter failure');
          return true;
        },
      }),
    ],
  });
  await aiInteraction({ userId: 'u' }, () =>
    provider.getTracer('app').startActiveSpan('chat outer', { attributes: model }, async (s) => {
      await plain().chat.completions.create(request);
      s.setStatus({ code: SpanStatusCode.ERROR });
      s.end();
    }),
  );
  await provider.forceFlush();
  expect(errors).toEqual([]);
  expect(names(a)).toEqual(['chat gpt-4o-mini']);
  await provider.shutdown();
});

it.each([false, true])(
  'persists joined wrapper trace through pause restore (JSON=%s)',
  async (restore) => {
    const a = setup({ emitSpans: true, emitLlmCalls: true });
    const provider = new BasicTracerProvider({
      spanProcessors: [createSpanProcessor({ analytics: a, processor: 'simple' })],
    });
    const i = startInteraction({ userId: 'u', conversationId: 'c' });
    let snapshot: any;
    let traceId: string;
    await i.run(() =>
      provider.getTracer('app').startActiveSpan('chat outer', { attributes: model }, async (s) => {
        traceId = s.spanContext().traceId;
        await plain().chat.completions.create(request);
        snapshot = JSON.parse(JSON.stringify(i.pause()));
        s.end();
        if (!restore) {
          i.resume();
          await plain().chat.completions.create({ ...request, tag: 'second' });
          i.end();
        }
      }),
    );
    if (restore)
      await aiInteraction({ resume: snapshot }, () =>
        plain().chat.completions.create({ ...request, tag: 'second' }),
      );
    await provider.forceFlush();
    const exported = a.named('ai_otel_span').map((e) => ({
      name: e.properties.span_name,
      trace: e.properties.trace_id,
      user: e.userId,
      session: e.properties.session_id,
      conversation: e.properties.conversation_id,
    }));
    expect(exported.every((e) => e.trace === traceId!)).toBe(true);
    await provider.shutdown();
  },
);

it.each(['simple', 'batch'] as const)('%s delivery failures', async (mode) => {
  for (const failure of ['throw', 'reject'] as const) {
    const a = setup({ emitSpans: true, limits: { maxMapEntries: 10000 } });
    const analytics = {
      track: () => {
        if (failure === 'throw') throw new Error('transport unavailable');
        return Promise.reject(new Error('transport unavailable'));
      },
      flush: () => {},
    };
    const provider = new BasicTracerProvider({
      spanProcessors: [createSpanProcessor({ analytics, processor: mode })],
    });
    try {
      await aiInteraction({ userId: 'u' }, () =>
        provider
          .getTracer('app')
          .startActiveSpan('chat outer', { attributes: model }, async (s) => {
            await plain().chat.completions.create(request);
            s.end();
          }),
      );
      await provider.forceFlush().catch(() => undefined);
      expect(a.named('ai_otel_span').map((e) => e.properties)).toHaveLength(1);
    } finally {
      await provider.shutdown();
    }
  }
});

it('sends the SDK call while the batch queue drop counter resets', async () => {
  const a = setup({ emitSpans: true, limits: { maxMapEntries: 10000 } });
  let release!: () => void;
  const blocked = new Promise<void>((r) => {
    release = r;
  });
  const track = a.track.bind(a);
  // eslint-disable-next-line @typescript-eslint/no-misused-promises -- delayed delivery client
  a.track = (e) => {
    track(e);
    if (e.event === 'ai_otel_span' && e.properties?.span_name === 'busy') return blocked;
  };
  const provider = new BasicTracerProvider({
    spanProcessors: [
      createSpanProcessor({
        analytics: a,
        exportAllSpans: true,
        batchConfig: { maxQueueSize: 1, maxExportBatchSize: 1, scheduledDelayMillis: 60000 },
      }),
    ],
  });
  const tracer = provider.getTracer('app');
  try {
    tracer.startSpan('busy').end();
    tracer.startSpan('queued').end();
    tracer.startSpan('dropped').end();
    release();
    await provider.forceFlush();
    await new Promise((r) => setImmediate(r));
    await aiInteraction({ userId: 'u' }, () =>
      tracer.startActiveSpan('chat outer', { attributes: model }, async (s) => {
        await plain().chat.completions.create(request);
        s.end();
      }),
    );
    await provider.forceFlush();
    const calls = a
      .named('ai_otel_span')
      .map((e) => e.properties)
      .filter((p) => String(p.span_name).startsWith('chat '));
    expect(new Set(calls.map((p) => p.span_id)).size).toBe(calls.length);
  } finally {
    release();
    await provider.shutdown();
  }
});

it.each(['simple', 'batch'] as const)(
  'sends the SDK span independently of %s mapping size limits',
  async (mode) => {
    const a = setup({ emitSpans: true });
    const provider = new BasicTracerProvider({
      spanProcessors: [createSpanProcessor({ analytics: a, processor: mode, maxEventBytes: 1 })],
    });
    try {
      await aiInteraction({ userId: 'u' }, () =>
        provider
          .getTracer('app')
          .startActiveSpan('chat outer', { attributes: model }, async (s) => {
            await plain().chat.completions.create(request);
            s.end();
          }),
      );
      await provider.forceFlush();
      expect(names(a)).toEqual(['chat gpt-4o-mini']);
    } finally {
      await provider.shutdown();
    }
  },
);

it('never duplicates the SDK span during a client shutdown callback', async () => {
  const a = setup({ emitSpans: true, limits: { maxMapEntries: 10000 } });
  let shutdown: Promise<void> | undefined;
  const processor = createSpanProcessor({ analytics: a, processor: 'simple' });
  const track = a.track.bind(a);
  a.track = (e) => {
    track(e);
    if (e.event === 'ai_otel_span' && e.properties?.span_name === 'chat outer')
      shutdown = processor.shutdown();
  };
  const provider = new BasicTracerProvider({ spanProcessors: [processor] });
  try {
    await aiInteraction({ userId: 'u' }, () =>
      provider.getTracer('app').startActiveSpan('chat outer', { attributes: model }, async (s) => {
        await plain().chat.completions.create(request);
        s.end();
      }),
    );
    await new Promise((resolve) => setImmediate(resolve));
    await shutdown;
    expect(
      new Set(
        a
          .named('ai_otel_span')
          .map((e) => e.properties)
          .map((p) => p.span_id),
      ).size,
    ).toBe(a.named('ai_otel_span').map((e) => e.properties).length);
  } finally {
    await provider.shutdown();
  }
});

it.each(['generation', 'response'])(
  'keeps the parent of an already exported child when Agents %s starts late',
  async (kind) => {
    for (const arrival of ['sent', 'unsent', 'mixed'] as const) {
      const {
        setTraceProcessors,
        setTracingDisabled,
        withTrace,
        withGenerationSpan,
        withResponseSpan,
        withFunctionSpan,
      } = await import('@openai/agents');
      const { RudderStackAgentsTraceProcessor } = await import('../src/openai-agents/index.ts');
      const a = setup({ emitSpans: true, limits: { maxMapEntries: 10000 } });
      const provider = new BasicTracerProvider({
        spanProcessors: [createSpanProcessor({ analytics: a, processor: 'simple' })],
      });
      let release!: () => void;
      const gate = new Promise<void>((r) => {
        release = r;
      });
      const processor = new RudderStackAgentsTraceProcessor();
      setTracingDisabled(false);
      setTraceProcessors([
        {
          onTraceStart: async () => {},
          onTraceEnd: async () => {},
          onSpanStart: async (s) => {
            if (s.spanData.type === kind) await gate;
          },
          onSpanEnd: async () => {},
          shutdown: async () => {},
          forceFlush: async () => {},
        },
        processor,
      ]);
      try {
        await aiInteraction({ userId: 'u' }, () =>
          provider
            .getTracer('app')
            .startActiveSpan('chat outer', { attributes: model }, async (s) => {
              await withTrace('run', () => {
                const fn = async () => {
                  const runChild = async (name: string, releaseInside: boolean) =>
                    withFunctionSpan(
                      async () => {
                        if (releaseInside) release();
                        await new Promise((r) => setImmediate(r));
                      },
                      { data: { name } },
                    );
                  await runChild('lookup', arrival === 'unsent');
                  if (arrival === 'mixed') await runChild('second', true);
                  release();
                  await new Promise((r) => setImmediate(r));
                };
                return kind === 'generation'
                  ? withGenerationSpan(fn, { data: { model: 'gpt-4o-mini' } })
                  : withResponseSpan(fn, { data: {} });
              });
              await new Promise((r) => setImmediate(r));
              s.end();
            }),
        );
        await provider.forceFlush();
        const emitted = a.named('ai_otel_span').map((e) => e.properties);
        const models = emitted.filter((p) => (p.gen_ai as any)?.operation_name === 'chat');
        expect(models).toHaveLength(arrival === 'unsent' ? 1 : 2);
        expect(new Set(emitted.map((p) => p.span_id)).size).toBe(emitted.length);
        for (const tool of emitted.filter((p) =>
          ['lookup', 'second'].includes(String(p.span_name)),
        ))
          expect(emitted.some((p) => p.span_id === tool.parent_span_id)).toBe(true);
      } finally {
        release();
        setTracingDisabled(true);
        await processor.shutdown();
        await provider.shutdown();
      }
    }
  },
);

it.each(['simple', 'batch'] as const)(
  'never forwards a replaced %s span during shutdown',
  async (mode) => {
    const a = setup({ emitSpans: true });
    const processor = createSpanProcessor({ analytics: a, processor: mode });
    const provider = new BasicTracerProvider({ spanProcessors: [processor] });
    try {
      await aiInteraction({ userId: 'u' }, () =>
        provider
          .getTracer('app')
          .startActiveSpan('chat outer', { attributes: model }, async (s) => {
            await plain().chat.completions.create(request);
            const closing = processor.shutdown();
            s.end();
            await closing;
          }),
      );
      expect(names(a)).toEqual(['chat gpt-4o-mini']);
    } finally {
      await provider.shutdown();
    }
  },
);

it('adoption fixes an already allocated SDK trace and parents later calls under the adopted ID', async () => {
  const { span } = await import('../src/index.ts');
  const a = setup({ emitSpans: true });
  const provider = new BasicTracerProvider({
    spanProcessors: [createSpanProcessor({ analytics: a })],
  });
  await aiInteraction({ userId: 'u' }, async (i) => {
    const oldTrace = i.sdkTraceId;
    await provider.getTracer('app').startActiveSpan('outer', { attributes: model }, async (s) => {
      expect(s.spanContext().traceId).not.toBe(oldTrace);
      await plain().chat.completions.create(request);
      expect(i.sdkTraceId).toBe(s.spanContext().traceId);
      await plain().chat.completions.create(request);
      s.end();
      const calls = a.named('ai_otel_span').map((e) => e.properties);
      expect(calls).toHaveLength(2);
      expect(calls[0]!.span_id).toBe(s.spanContext().spanId);
      expect(calls[1]!.parent_span_id).toBe(s.spanContext().spanId);
      expect(calls[1]!.span_id).not.toBe(s.spanContext().spanId);
    });
    span({ name: 'after', operation: 'execute_tool' }, () => {});
  });
  await provider.forceFlush();
  expect(new Set(a.named('ai_otel_span').map((e) => e.properties.trace_id)).size).toBe(1);
  await provider.shutdown();
});

it('stream completion after OTel end sends the adopted SDK span', async () => {
  const a = setup({ emitSpans: true, emitLlmCalls: true });
  const provider = new BasicTracerProvider({
    spanProcessors: [createSpanProcessor({ analytics: a })],
  });
  const client = wrapOpenAI({
    chat: {
      completions: {
        create: async (_request: unknown) =>
          (async function* () {
            yield {
              id: 'r-stream',
              model: 'm',
              choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: null }],
            };
            yield {
              id: 'r-stream',
              model: 'm',
              choices: [],
              usage: { prompt_tokens: 2, completion_tokens: 1 },
            };
          })(),
      },
    },
  });
  await aiInteraction({ userId: 'u' }, () =>
    provider.getTracer('app').startActiveSpan('outer', { attributes: model }, async (s) => {
      const stream = await client.chat.completions.create({
        model: 'm',
        messages: [],
        stream: true,
      });
      s.end();
      expect(a.named('ai_otel_span')).toHaveLength(0);
      for await (const chunk of stream) expect(chunk).toBeDefined();
      expect(a.one('ai_otel_span').properties.span_id).toBe(s.spanContext().spanId);
    }),
  );
  await provider.shutdown();
  expect(a.named('ai_otel_span')).toHaveLength(1);
  expect(a.one('ai_llm_response_received').properties.span_id).toBe(
    a.one('ai_otel_span').properties.span_id,
  );
});

it.each([
  ['simple', 'simple'],
  ['simple', 'batch'],
  ['batch', 'simple'],
  ['batch', 'batch'],
] as const)(
  'two %s/%s processors from separate package loads never duplicate the SDK call',
  async (first, second) => {
    const { vi } = await import('vitest');
    const a = setup({ emitSpans: true });
    const p1 = createSpanProcessor({ analytics: a, processor: first, filter: () => true });
    vi.resetModules();
    const { createSpanProcessor: otherCopy } = await import('../src/tracing/setup.ts');
    const p2 = otherCopy({ analytics: a, processor: second, filter: () => true });
    const provider = new BasicTracerProvider({ spanProcessors: [p1, p2] });
    await aiInteraction({ userId: 'u' }, () =>
      provider.getTracer('app').startActiveSpan('outer', { attributes: model }, async (s) => {
        await plain().chat.completions.create(request);
        expect(a.one('ai_otel_span').properties.span_id).toBe(s.spanContext().spanId);
        s.end();
      }),
    );
    await provider.forceFlush();
    await provider.shutdown();
    expect(names(a)).toEqual(['chat gpt-4o-mini']);
  },
);
