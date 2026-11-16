/* eslint-disable @typescript-eslint/no-explicit-any */
// Reproductions from the executing review of #130: span ownership under load, shutdown, mixed
// filters, delayed framework callbacks, JSON restore and memory caps.
import { context, SpanStatusCode } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { BasicTracerProvider } from '@opentelemetry/sdk-trace-base';
import { afterAll, expect, it } from 'vitest';
import { aiInteraction, startInteraction } from '../src/index.ts';
import { wrapOpenAI } from '../src/openai/index.ts';
import { state } from '../src/core/state.ts';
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

it('keeps a wrapper span when the owner is dropped from a full batch queue', async () => {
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
  'does not send fallback while another processor exports the owner (reverse=%s)',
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

it('classifies throwing filter as user callback', async () => {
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
  expect(errors).toEqual(
    expect.arrayContaining([expect.objectContaining({ kind: 'user_callback' })]),
  );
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

it('bounds owner retention by maxMapEntries', async () => {
  const errors: unknown[] = [];
  state.clients.clear();
  const a = setup({
    emitSpans: true,
    limits: { maxMapEntries: 1 },
    onError: (_e, info) => errors.push(info),
  });
  const provider = new BasicTracerProvider({
    spanProcessors: [
      createSpanProcessor({
        analytics: a,
        processor: 'simple',
        filter: (s) => s.status.code !== SpanStatusCode.ERROR,
      }),
    ],
  });
  const tracer = provider.getTracer('app');
  const owners: any[] = [];
  await aiInteraction({ userId: 'u' }, async () => {
    for (let n = 0; n < 3; n++)
      await tracer.startActiveSpan(`chat owner ${n}`, { attributes: model }, async (s) => {
        owners.push(s);
        await plain().chat.completions.create(request);
      });
  });
  const registered = owners.map((s) => (state as any).otelCallSpans?.get(s));
  expect(registered.filter((owner) => owner && !owner.blocked).length).toBeLessThanOrEqual(1);
  for (const s of owners) {
    s.setStatus({ code: SpanStatusCode.ERROR });
    s.end();
  }
  await provider.shutdown();
});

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

it('does not mistake a reset batch drop counter for dropping an admitted owner', async () => {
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
  'settles size-dropped %s owners as not sent',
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

it('exports a batch owner just after it ends before forceFlush', async () => {
  const a = setup({ emitSpans: true });
  const provider = new BasicTracerProvider({
    spanProcessors: [
      createSpanProcessor({ analytics: a, batchConfig: { scheduledDelayMillis: 60000 } }),
    ],
  });
  try {
    await aiInteraction({ userId: 'u' }, () =>
      provider.getTracer('app').startActiveSpan('chat outer', { attributes: model }, async (s) => {
        await plain().chat.completions.create(request);
        s.end();
        expect(names(a)).toEqual([]);
        await new Promise((resolve) => setImmediate(resolve));
        expect(names(a)).toEqual(['chat outer']);
      }),
    );
  } finally {
    await provider.shutdown();
  }
});

it.each([false, true])(
  'settles a processor whose owner registry was full (reverse=%s)',
  async (reverse) => {
    const errors: unknown[] = [];
    state.clients.clear();
    const a = setup({
      emitSpans: true,
      limits: { maxMapEntries: 1 },
      onError: (_e, info) => errors.push(info),
    });
    const first = createSpanProcessor({
      analytics: a,
      processor: 'simple',
      filter: (s) => s.status.code !== SpanStatusCode.ERROR,
    });
    const full = createSpanProcessor({ analytics: a, processor: 'simple' });
    const fillerProvider = new BasicTracerProvider({ spanProcessors: [full] });
    const processors = reverse ? [full, first] : [first, full];
    const provider = new BasicTracerProvider({ spanProcessors: processors });
    let filler: any;
    try {
      await aiInteraction({ userId: 'u' }, async () => {
        filler = fillerProvider.getTracer('filler').startSpan('chat filler', { attributes: model });
        await provider
          .getTracer('app')
          .startActiveSpan('chat outer', { attributes: model }, async (s) => {
            await plain().chat.completions.create(request);
            s.setStatus({ code: SpanStatusCode.ERROR });
            s.end();
          });
      });
      await provider.forceFlush();
      const calls = a
        .named('ai_otel_span')
        .map((e) => e.properties)
        .filter((p) => String(p.span_name).startsWith('chat '));
      expect(new Set(calls.map((p) => p.span_id)).size).toBe(calls.length);
      expect(calls.map((p) => p.span_name)).toEqual(['chat gpt-4o-mini', 'chat outer']);
      expect(
        errors.filter((e: any) => e.kind === 'limit_reached' && e.where === 'span.owner'),
      ).toHaveLength(1);
    } finally {
      filler?.end();
      await provider.shutdown();
    }
  },
);

it.each(['simple', 'batch'] as const)(
  'does not register an owner after its start filter shuts down the %s processor',
  async (mode) => {
    const a = setup({ emitSpans: true, limits: { maxMapEntries: 10000 } });
    let shutdown: Promise<void> | undefined;
    const processor = createSpanProcessor({
      analytics: a,
      processor: mode,
      filter: (s) => {
        if (!(s as any).ended && !shutdown) shutdown = processor.shutdown();
        return true;
      },
    });
    const provider = new BasicTracerProvider({ spanProcessors: [processor] });
    try {
      await aiInteraction({ userId: 'u' }, () =>
        provider
          .getTracer('app')
          .startActiveSpan('chat outer', { attributes: model }, async (_s) => {
            await plain().chat.completions.create(request); // Owner deliberately stays open; shutdown must settle it.
          }),
      );
      await shutdown;
      expect(a.named('ai_otel_span').map((e) => e.properties)).toHaveLength(1);
    } finally {
      await provider.shutdown();
    }
  },
);

it('does not release a duplicate fallback during a client shutdown callback', async () => {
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

it.each(['simple', 'batch'] as const)(
  'waits for in-flight %s delivery during shutdown',
  async (mode) => {
    for (const succeeds of [true, false]) {
      const a = setup({ emitSpans: true });
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let closing: Promise<void> | undefined;
      const analytics = {
        track: (message: Parameters<typeof a.track>[0]) => {
          closing = processor.shutdown();
          return gate.then(() => {
            if (!succeeds) throw new Error('delivery failed');
            a.track(message);
          });
        },
        flush: () => {},
      };
      const processor = createSpanProcessor({ analytics, processor: mode });
      const provider = new BasicTracerProvider({ spanProcessors: [processor] });
      try {
        await aiInteraction({ userId: 'u' }, () =>
          provider
            .getTracer('app')
            .startActiveSpan('chat outer', { attributes: model }, async (s) => {
              await plain().chat.completions.create(request);
              s.end();
            }),
        );
        await new Promise((resolve) => setImmediate(resolve));
        expect(names(a)).toEqual([]);
        release();
        await closing;
        expect(names(a)).toEqual([succeeds ? 'chat outer' : 'chat gpt-4o-mini']);
      } finally {
        release();
        await provider.shutdown();
      }
    }
  },
);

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
  'never forwards a settled %s owner during shutdown',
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
