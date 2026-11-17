import { context } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { BasicTracerProvider } from '@opentelemetry/sdk-trace-base';
import { afterAll, expect, it } from 'vitest';
import {
  createFunctionSpan,
  createAgentSpan,
  createCustomSpan,
  createGenerationSpan,
  createResponseSpan,
  setTraceProcessors,
  setTracingDisabled,
  withTrace,
  withFunctionSpan,
  withGenerationSpan,
  withResponseSpan,
} from '@openai/agents';
import * as sdk from '../src/index.ts';
import { integrationParent } from '../src/core/span.ts';
import { RudderStackAgentsTraceProcessor } from '../src/openai-agents/index.ts';
import { createSpanProcessor } from '../src/tracing/setup.ts';
import { setup } from './helpers.ts';
import type { GenAiSummary, SpanTrackMessage } from '../src/tracing/types.ts';
context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
afterAll(() => context.disable());
const tick = () => new Promise<void>((r) => setImmediate(r));
const cases = (['generation', 'response'] as const).flatMap((type) =>
  [false, true].flatMap((fallback) =>
    (['simple', 'batch'] as const).flatMap((mode) =>
      [false, true].map((failed) => ({ type, fallback, mode, failed })),
    ),
  ),
);
it.each(cases)(
  'joined delayed Agents parent preserves adopted IDs type=$type fallback=$fallback mode=$mode failed=$failed',
  async ({ type, fallback, mode, failed }) => {
    const a = setup({ emitSpans: true });
    const target = sdk.startInteraction({ userId: 'target' });
    const processor = new RudderStackAgentsTraceProcessor();
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    setTracingDisabled(false);
    setTraceProcessors([
      {
        async onTraceStart() {},
        async onTraceEnd() {},
        async onSpanStart(s) {
          if (s.spanData.type === 'function') await held;
        },
        async onSpanEnd() {},
        async shutdown() {},
        async forceFlush() {},
      },
      processor,
    ]);
    const provider = new BasicTracerProvider({
      spanProcessors: [createSpanProcessor({ analytics: a, processor: mode })],
    });
    let expectedTrace = '';
    let expectedSpan = '';
    let childId = '';
    try {
      await sdk.aiInteraction({ userId: 'original' }, () => {
        return withTrace('delayed-join', () =>
          withFunctionSpan(
            async () => {
              const work = () =>
                provider.getTracer('joined-adoption').startActiveSpan(
                  'otel-model',
                  {
                    attributes: {
                      'gen_ai.operation.name': 'chat',
                      'gen_ai.provider.name': 'openai',
                    },
                  },
                  async (outer) => {
                    expectedTrace = outer.spanContext().traceId;
                    expectedSpan = outer.spanContext().spanId;
                    const body = async () => {
                      await tick();
                      const ctx = integrationParent(target);
                      expect(ctx?.otelReplaced).toBe(true);
                      const child = provider.getTracer('joined-adoption').startSpan('model tool', {
                        attributes: { 'gen_ai.operation.name': 'execute_tool' },
                      });
                      childId = child.spanContext().spanId;
                      child.end();
                      provider
                        .getTracer('joined-adoption')
                        .startSpan('otel-tool', {
                          attributes: {
                            'gen_ai.operation.name': 'execute_tool',
                            'gen_ai.tool.name': 'lookup',
                          },
                        })
                        .end();
                      if (fallback)
                        ctx!.integrationSpan!.setAttributes({
                          'gen_ai.provider.name': 'provider'.repeat(10_000),
                        });
                    };
                    if (type === 'generation')
                      await withGenerationSpan(
                        async (s) => {
                          await body();
                          if (failed) s.setError({ message: 'model failed' });
                        },
                        { data: { model: 'm' } },
                      );
                    else
                      await withResponseSpan(async (s) => {
                        await body();
                        if (failed) s.setError({ message: 'model failed' });
                      }, {});
                    await tick();
                    outer.end();
                  },
                );
              await sdk.joinInteraction({ interactionId: target.id }, work);
              release();
              await tick();
            },
            { data: { name: 'late-parent' } },
          ),
        );
      });
      await tick();
      target.end();
      await provider.forceFlush();
      const chat = a
        .named('ai_otel_span')
        .filter(
          (e) => (e.properties.gen_ai as GenAiSummary | undefined)?.operation_name === 'chat',
        );
      expect(chat).toHaveLength(1);
      const message = chat[0]! as unknown as SpanTrackMessage;
      const tool = a.named('ai_otel_span').find((e) => e.properties.span_name === 'otel-tool')!;
      expect(tool.properties.parent_span_id).toBe(message.properties.span_id);
      expect(tool.properties.trace_id).toBe(message.properties.trace_id);
      expect(message.properties.status_code).toBe(failed ? 'error' : 'ok');
      expect(message.properties.trace_id).toBe(expectedTrace);
      expect(message.properties.span_id).toBe(expectedSpan);
      expect(message.messageId).toBe(`${expectedTrace}-${expectedSpan}`);
      const child = a.named('ai_otel_span').find((event) => event.properties.span_id === childId)!;
      expect(child.properties).toMatchObject({
        trace_id: expectedTrace,
        parent_span_id: expectedSpan,
      });
    } finally {
      release();
      setTracingDisabled(true);
      setTraceProcessors([]);
      target.end();
      await processor.shutdown();
      await provider.shutdown();
    }
  },
);

const manualSpans = {
  function: () =>
    createFunctionSpan({ data: { name: 'joined-manual', input: 'joined-private-content' } }),
  agent: () => createAgentSpan({ data: { name: 'joined-manual' } }),
  custom: () =>
    createCustomSpan({
      data: { name: 'joined-manual', data: { secret: 'joined-private-content' } },
    }),
  generation: () =>
    createGenerationSpan({ data: { model: 'm', input: [{ content: 'joined-private-content' }] } }),
  response: () => createResponseSpan({ data: { _input: 'joined-private-content' } }),
};
it.each(
  Object.entries(manualSpans).flatMap(([type, create]) =>
    [false, true].map((delayed) => ({ type, create, delayed })),
  ),
)(
  'manual Agents start owns identity and capture through end-before-start: $type delayed=$delayed',
  async ({ create, delayed }) => {
    const a = setup({ emitSpans: true });
    const original = sdk.startInteraction({ userId: 'original', captureContent: true });
    const target = sdk.startInteraction({ userId: 'joined', captureContent: false });
    const processor = new RudderStackAgentsTraceProcessor();
    let release!: () => void;
    const held = new Promise<void>((r) => {
      release = r;
    });
    setTracingDisabled(false);
    setTraceProcessors([
      {
        async onTraceStart() {},
        async onTraceEnd() {},
        async onSpanStart() {
          if (delayed) await held;
        },
        async onSpanEnd() {},
        async shutdown() {},
        async forceFlush() {},
      },
      processor,
    ]);
    try {
      await original.run(() =>
        withTrace('manual-joined', async () => {
          const s = sdk.joinInteraction({ interactionId: target.id }, () => {
            const s = create();
            s.start();
            return s;
          });
          await tick();
          s.end();
          await tick();
          if (delayed) expect(a.named('ai_otel_span')).toHaveLength(0);
          release();
          await tick();
        }),
      );
      await tick();
      original.end();
      target.end();
      const p = a.one('ai_otel_span');
      expect(p.userId).toBe('joined');
      expect(p.properties.interaction_id).toBe(target.id);
      expect(JSON.stringify(a.events)).not.toContain('joined-private-content');
    } finally {
      release();
      setTracingDisabled(true);
      setTraceProcessors([]);
      original.end();
      target.end();
      await processor.shutdown();
    }
  },
);

it('unattributed Agents ends are bounded and cleared on trace end and shutdown', async () => {
  const a = setup({ emitSpans: true, limits: { maxMapEntries: 2 } });
  const processor = new RudderStackAgentsTraceProcessor();
  setTracingDisabled(false);
  setTraceProcessors([]);
  try {
    await sdk.aiInteraction({ userId: 'caller', captureContent: true }, () =>
      withTrace('unattributed', async (trace) => {
        for (let i = 0; i < 3; i++) {
          const s = createFunctionSpan({ data: { name: 'unknown', input: 'private' } });
          s.start();
          s.end();
          await processor.onSpanEnd(s);
        }
        expect(processor.pendingEndCount).toBe(2);
        expect(a.named('ai_otel_span')).toHaveLength(0);
        await processor.onTraceEnd(trace);
        expect(processor.pendingEndCount).toBe(0);
        const s = createFunctionSpan({ data: { name: 'unknown' } });
        s.start();
        s.end();
        await processor.onSpanEnd(s);
        expect(processor.pendingEndCount).toBe(0);
      }),
    );
    await withTrace('shutdown', async () => {
      const s = createFunctionSpan({ data: { name: 'unknown' } });
      s.start();
      s.end();
      await processor.onSpanEnd(s);
      expect(processor.pendingEndCount).toBe(1);
      await processor.shutdown();
      expect(processor.pendingEndCount).toBe(0);
    });
  } finally {
    setTracingDisabled(true);
    setTraceProcessors([]);
    await processor.shutdown();
    sdk.configure({ limits: null });
  }
});
